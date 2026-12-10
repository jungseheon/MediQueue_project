import { describe, it, expect, beforeEach, afterAll } from "vitest";
import request from "supertest";
import app from "../../src/app";
import { prisma } from "../../src/prisma";
import { truncateAll, createDoctor, createPatient, createAppointment, createQueueEntry } from "../helpers";

beforeEach(async () => {
  await truncateAll();
});

afterAll(async () => {
  await prisma.$disconnect();
});

const MIN = 60_000;

describe("엣지 케이스", () => {
  it("없는 의사로 예약 생성/변경은 400", async () => {
    const doctor = await createDoctor();
    const patient = await createPatient("A");
    const at = new Date(Date.now() + 48 * 60 * MIN).toISOString();
    const r1 = await request(app).post("/api/appointments").send({ doctorId: "999999", patientId: String(patient.id), scheduledAt: at });
    expect(r1.status).toBe(400);
    const appt = await createAppointment(doctor.id, patient.id, new Date(Date.now() + 48 * 60 * MIN));
    const r2 = await request(app).patch(`/api/appointments/${appt.id}`).send({ doctorId: "999999" });
    expect(r2.status).toBe(400);
  });

  it("동시 체크인 5건은 순번 1~5가 겹치지 않음", async () => {
    const doctor = await createDoctor();
    const appts = [];
    for (let i = 0; i < 5; i++) appts.push(await createAppointment(doctor.id, (await createPatient("P" + i)).id, new Date(Date.now() - MIN)));
    const rs = await Promise.all(appts.map(a => request(app).post(`/api/appointments/${a.id}/check-in`)));
    expect(rs.map(r => r.status)).toEqual([200, 200, 200, 200, 200]);
    const pos = rs.map(r => r.body.data.queueEntry.queuePosition).sort();
    expect(pos).toEqual([1, 2, 3, 4, 5]);
  });

  it("진료 중 환자 접수 취소는 409", async () => {
    const doctor = await createDoctor();
    const appt = await createAppointment(doctor.id, (await createPatient("A")).id);
    const e = await createQueueEntry(appt.id, 1, "IN_PROGRESS");
    expect((await request(app).post(`/api/queue-entries/${e.id}/cancel`)).status).toBe(409);
  });

  it("노쇼된 예약을 오늘 뒤 시간으로 바꾸면 다시 체크인 가능", async () => {
    const doctor = await createDoctor();
    const appt = await createAppointment(doctor.id, (await createPatient("A")).id, new Date(Date.now() - 10 * MIN));
    // 주기 작업이나 조회가 먼저 노쇼를 확정하지 않은 경우도 원본을 보존한다.
    expect((await request(app).delete(`/api/appointments/${appt.id}`)).status).toBe(409);
    const p = await request(app).patch(`/api/appointments/${appt.id}`).send({ scheduledAt: new Date(Date.now() + 2 * MIN).toISOString() });
    expect(p.status).toBe(200);
    expect(p.body.data.id).not.toBe(String(appt.id));
    expect(p.body.data.rebookedFromId).toBe(String(appt.id));
    expect((await prisma.queueEntry.findUniqueOrThrow({ where: { appointmentId: appt.id } })).status).toBe("NO_SHOW");
    const retry = await request(app).patch(`/api/appointments/${appt.id}`).send({ scheduledAt: new Date(Date.now() + 2 * MIN).toISOString() });
    expect(retry.status).toBe(409);
    const c = await request(app).post(`/api/appointments/${p.body.data.id}/check-in`);
    expect(c.status).toBe(200);
  });

  it("delayPositions가 소수면 400", async () => {
    const doctor = await createDoctor();
    const appt = await createAppointment(doctor.id, (await createPatient("A")).id);
    const e = await createQueueEntry(appt.id, 1, "CHECKED_IN", { calledAt: new Date() });
    const r = await request(app).post(`/api/queue-entries/${e.id}/disappear`).send({ delayPositions: 1.5 });
    expect(r.status).toBe(400);
  });

  it("완료 직후 같은 환자 재진 판정: 오늘 첫 진료 완료 후 두 번째 예약은 재진", async () => {
    const doctor = await createDoctor();
    const patient = await createPatient("A");
    const a1 = await createAppointment(doctor.id, patient.id);
    const e1 = await createQueueEntry(a1.id, 1, "CHECKED_IN");
    await request(app).patch(`/api/queue-entries/${e1.id}/status`).send({ status: "in_progress" });
    await request(app).patch(`/api/queue-entries/${e1.id}/status`).send({ status: "completed" });
    const a2 = await createAppointment(doctor.id, patient.id, new Date(Date.now() - 30_000));
    await createQueueEntry(a2.id, 2, "CHECKED_IN");
    const q = (await request(app).get(`/api/doctors/${doctor.id}/queue`)).body.data.queue;
    expect(q[0].isFirstVisit).toBe(false);
  });

  it("배열·깨진 JSON 본문은 400", async () => {
    const r = await request(app).post("/api/appointments").send([1, 2]);
    expect(r.status).toBe(400);
    const r2 = await request(app).post("/api/appointments").set("Content-Type", "application/json").send("{bad");
    expect(r2.status).toBe(400);
  });

});

describe("체크인 가능 시간", () => {
  it("예약 30분 전보다 이르면 409, 30분 전부터는 가능", async () => {
    const doctor = await createDoctor();
    const early = await createAppointment(doctor.id, (await createPatient("A")).id, new Date(Date.now() + 120 * MIN));
    const r1 = await request(app).post(`/api/appointments/${early.id}/check-in`);
    expect(r1.status).toBe(409);
    expect(r1.body.error).toMatch(/30 minutes/);
    const soon = await createAppointment(doctor.id, (await createPatient("B")).id, new Date(Date.now() + 20 * MIN));
    expect((await request(app).post(`/api/appointments/${soon.id}/check-in`)).status).toBe(200);
  });
});

describe("알고리즘 설정 반영", () => {
  it("반영할 최근 진료 수(sampleCount)만큼만 EWMA에 반영", async () => {
    const doctor = await createDoctor();
    await request(app).put(`/api/algorithm-config/${doctor.id}`).send({ sampleCount: 2 });
    // 오늘 끝난 초진 2건: 30분, 10분
    for (const [i, minutes] of [30, 10].entries()) {
      const appt = await createAppointment(doctor.id, (await createPatient("과거" + i)).id);
      const e = await createQueueEntry(appt.id, i + 1, "CHECKED_IN");
      const completedAt = new Date(Date.now() - (2 - i) * 2 * MIN);
      await prisma.queueEntry.update({
        where: { id: e.id },
        data: { status: "COMPLETED", startedAt: new Date(completedAt.getTime() - minutes * MIN), completedAt },
      });
    }
    const appt = await createAppointment(doctor.id, (await createPatient("지금")).id);
    const e = await createQueueEntry(appt.id, 3, "CHECKED_IN");
    await request(app).patch(`/api/queue-entries/${e.id}/status`).send({ status: "in_progress" });
    await prisma.queueEntry.update({ where: { id: e.id }, data: { startedAt: new Date(Date.now() - 10 * MIN) } });
    const r = await request(app).patch(`/api/queue-entries/${e.id}/status`).send({ status: "completed" });
    // 최근 2건(10분, 10분)만: 12 → 11.4 → 11.0  (30분까지 반영하면 13.6)
    expect(r.body.data.updatedEWMA).toBe(11);
  });

  it("대기 조회에 순서 임박·지연 알림 단계가 설정대로 들어간다", async () => {
    const doctor = await createDoctor();
    await request(app).put(`/api/algorithm-config/${doctor.id}`).send({ imminentCount: 0, delayThreshold: 5, reNotifyThreshold: 5 });
    const scheduledAt = new Date(Date.now() - MIN);
    const appts = [];
    for (let i = 0; i < 3; i++) {
      appts.push(await createAppointment(doctor.id, (await createPatient("P" + i)).id, scheduledAt));
      await createQueueEntry(appts[i].id, i + 1, "CHECKED_IN");
    }
    const waits = await Promise.all(appts.map((a) => request(app).get(`/api/appointments/${a.id}/wait`)));
    const w = waits.map((r) => r.body.data.waiting);
    expect(w.map((x) => x.isImminent)).toEqual([true, false, false]);
    // 초진 13분씩 밀림: 지연 약 12분, 25분 → 단계 2, 4
    expect(w[0].alertLevel).toBe(0);
    expect(w[1].alertLevel).toBeGreaterThanOrEqual(2);
    expect(w[2].alertLevel).toBeGreaterThan(w[1].alertLevel);
  });
});
