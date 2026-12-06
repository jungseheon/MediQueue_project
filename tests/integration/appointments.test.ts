import { describe, it, expect, beforeEach, afterAll } from "vitest";
import request from "supertest";
import app from "../../src/app";
import { prisma } from "../../src/prisma";
import {
  truncateAll,
  createDoctor,
  createPatient,
  createAppointment,
  createQueueEntry,
  expectErrorResponse,
} from "../helpers";

beforeEach(async () => {
  await truncateAll();
});

afterAll(async () => {
  await prisma.$disconnect();
});

const HOUR = 60 * 60_000;
const futureIso = (hoursAhead = 48) => new Date(Date.now() + hoursAhead * HOUR).toISOString();

async function setup() {
  const doctor = await createDoctor("김의사", "내과");
  const patient = await createPatient("이환자");
  return { doctor, patient };
}

describe("POST /api/appointments", () => {
  it("booked 상태로 생성하고 의사·환자 정보를 함께 반환", async () => {
    const { doctor, patient } = await setup();
    const scheduledAt = futureIso(48);

    const res = await request(app)
      .post("/api/appointments")
      .send({
        doctorId: doctor.id.toString(),
        patientId: Number(patient.id),
        scheduledAt,
        visitType: "first_visit",
      });

    expect(res.status).toBe(201);
    expect(res.body.data).toMatchObject({
      doctorId: doctor.id.toString(),
      patientId: patient.id.toString(),
      scheduledAt,
      status: "booked",
      visitType: "first_visit",
      doctor: { displayName: "김의사", department: "내과" },
      patient: { displayName: "이환자" },
      queueEntry: null,
    });
  });

  it("필드 누락·잘못된 형식은 400, 없는 의사·환자는 400", async () => {
    const { doctor, patient } = await setup();
    const baseWithoutVisitType = {
      doctorId: doctor.id.toString(),
      patientId: patient.id.toString(),
      scheduledAt: futureIso(48),
    };
    const valid = { ...baseWithoutVisitType, visitType: "first_visit" };

    for (const body of [
      {},
      baseWithoutVisitType, // visitType 누락
      { ...valid, visitType: "invalid" }, // 허용되지 않는 진료 유형
      { ...valid, scheduledAt: "내일" },
      { ...valid, doctorId: "0" },
      { ...valid, doctorId: "999999" },
      { ...valid, patientId: "999999" },
    ]) {
      const res = await request(app).post("/api/appointments").send(body);
      expectErrorResponse(res, 400);
    }
    expect(await prisma.appointment.count()).toBe(0);
  });

  it("과거 시각이나 시간대 없는 날짜, 달력에 없는 날짜는 400", async () => {
    const { doctor, patient } = await setup();
    const base = {
      doctorId: doctor.id.toString(),
      patientId: patient.id.toString(),
      visitType: "first_visit",
    };
    const pastIso = new Date(Date.now() - 10 * 60_000).toISOString();

    for (const scheduledAt of [
      pastIso,
      "2099-12-01T09:30:00", // 시간대 오프셋 누락
      "2099-02-30T09:30:00+09:00", // 존재하지 않는 달력 날짜
    ]) {
      const res = await request(app).post("/api/appointments").send({ ...base, scheduledAt });
      expectErrorResponse(res, 400);
    }
    expect(await prisma.appointment.count()).toBe(0);
  });
});

describe("GET /api/appointments", () => {
  it("의사·환자·상태로 필터하고 예약 시각 순으로 정렬", async () => {
    const { doctor, patient } = await setup();
    const otherDoctor = await createDoctor("박의사", "외과");
    const later = await createAppointment(doctor.id, patient.id, new Date(Date.now() + 2 * HOUR));
    const earlier = await createAppointment(doctor.id, patient.id, new Date(Date.now() + HOUR));
    await createAppointment(otherDoctor.id, patient.id, new Date(Date.now() + HOUR));
    await prisma.appointment.update({ where: { id: later.id }, data: { status: "CANCELLED" } });

    const byDoctor = await request(app).get("/api/appointments").query({ doctorId: doctor.id.toString() });
    expect(byDoctor.body.data.map((a: { id: string }) => a.id)).toEqual([earlier.id.toString(), later.id.toString()]);

    const booked = await request(app).get("/api/appointments").query({ doctorId: doctor.id.toString(), status: "booked" });
    expect(booked.body.data).toHaveLength(1);

    const byPatient = await request(app).get("/api/appointments").query({ patientId: patient.id.toString() });
    expect(byPatient.body.data).toHaveLength(3);

    expectErrorResponse(await request(app).get("/api/appointments").query({ status: "done" }), 400);
    expectErrorResponse(await request(app).get("/api/appointments").query({ doctorId: "abc" }), 400);
  });

  it("상세 조회, 없는 예약은 404", async () => {
    const { doctor, patient } = await setup();
    const appt = await createAppointment(doctor.id, patient.id, new Date(Date.now() + HOUR));

    const res = await request(app).get(`/api/appointments/${appt.id}`);
    expect(res.status).toBe(200);
    expect(res.body.data.id).toBe(appt.id.toString());
    expectErrorResponse(await request(app).get("/api/appointments/999999"), 404);
    expectErrorResponse(await request(app).get("/api/appointments/invalid-id"), 400);
  });
});

describe("PATCH /api/appointments/:id", () => {
  it("보낸 필드만 수정, 수정할 필드가 없으면 400", async () => {
    const { doctor, patient } = await setup();
    const appt = await createAppointment(doctor.id, patient.id, new Date(Date.now() + HOUR));
    const nextScheduledAt = futureIso(72);

    const res = await request(app).patch(`/api/appointments/${appt.id}`).send({ scheduledAt: nextScheduledAt });
    expect(res.status).toBe(200);
    expect(res.body.data.scheduledAt).toBe(nextScheduledAt);
    expect(res.body.data.doctorId).toBe(doctor.id.toString());

    expectErrorResponse(await request(app).patch(`/api/appointments/${appt.id}`).send({}), 400);
    expectErrorResponse(await request(app).patch("/api/appointments/999999").send({ scheduledAt: futureIso(72) }), 404);
  });

  it("취소된 예약은 되살리거나 변경할 수 없음", async () => {
    const { doctor, patient } = await setup();
    const appt = await createAppointment(doctor.id, patient.id, new Date(Date.now() + HOUR));
    await request(app).delete(`/api/appointments/${appt.id}`);

    expectErrorResponse(await request(app).patch(`/api/appointments/${appt.id}`).send({ status: "booked" }), 409);
    expectErrorResponse(await request(app).patch(`/api/appointments/${appt.id}`).send({ scheduledAt: futureIso(72) }), 409);
  });

  it("체크인 이후에는 변경할 수 없음", async () => {
    const { doctor, patient } = await setup();
    const appt = await createAppointment(doctor.id, patient.id, new Date());
    await createQueueEntry(appt.id, 1, "CHECKED_IN");

    const res = await request(app).patch(`/api/appointments/${appt.id}`).send({ scheduledAt: futureIso(72) });
    expectErrorResponse(res, 409);
  });

  it("visitType 수정은 허용된 값만 가능하고 체크인 이후에는 409", async () => {
    const { doctor, patient } = await setup();
    const appt = await createAppointment(doctor.id, patient.id, new Date(Date.now() + HOUR));

    const updated = await request(app)
      .patch(`/api/appointments/${appt.id}`)
      .send({ visitType: "follow_up" });
    expect(updated.status).toBe(200);
    expect(updated.body.data.visitType).toBe("follow_up");

    expectErrorResponse(
      await request(app).patch(`/api/appointments/${appt.id}`).send({ visitType: "wrong" }),
      400,
    );

    await createQueueEntry(appt.id, 1, "CHECKED_IN");
    expectErrorResponse(
      await request(app).patch(`/api/appointments/${appt.id}`).send({ visitType: "first_visit" }),
      409,
    );
  });

});

describe("DELETE /api/appointments/:id", () => {
  it("삭제하지 않고 cancelled로 바꾸며 대기 항목도 취소", async () => {
    const { doctor, patient } = await setup();
    const appt = await createAppointment(doctor.id, patient.id, new Date(Date.now() + HOUR));
    await createQueueEntry(appt.id, 0, "BOOKED");

    const res = await request(app).delete(`/api/appointments/${appt.id}`);
    expect(res.status).toBe(200);
    expect(res.body.data.status).toBe("cancelled");
    expect(res.body.data.queueEntry.status).toBe("cancelled");
    expect(await prisma.appointment.count()).toBe(1);
  });

  it("체크인한 예약은 409, 없는 예약은 404", async () => {
    const { doctor, patient } = await setup();
    const appt = await createAppointment(doctor.id, patient.id, new Date());
    await createQueueEntry(appt.id, 1, "CHECKED_IN");

    expectErrorResponse(await request(app).delete(`/api/appointments/${appt.id}`), 409);
    expectErrorResponse(await request(app).delete("/api/appointments/999999"), 404);
  });
});

describe("POST /api/appointments/:id/check-in", () => {
  it("의사별로 당일 순번을 1번부터 차례로 발급", async () => {
    const { doctor, patient } = await setup();
    const second = await createPatient("최환자");
    const a1 = await createAppointment(doctor.id, patient.id, new Date());
    const a2 = await createAppointment(doctor.id, second.id, new Date());

    const r1 = await request(app).post(`/api/appointments/${a1.id}/check-in`);
    const r2 = await request(app).post(`/api/appointments/${a2.id}/check-in`);

    expect(r1.status).toBe(200);
    expect(r1.body.data.queueEntry).toMatchObject({ queuePosition: 1, status: "checked_in" });
    expect(r1.body.data.queueEntry.checkedInAt).toBeTruthy();
    expect(r2.body.data.queueEntry.queuePosition).toBe(2);
  });

  it("다른 의사의 순번은 따로 매김", async () => {
    const { doctor, patient } = await setup();
    const otherDoctor = await createDoctor("박의사", "외과");
    await request(app).post(`/api/appointments/${(await createAppointment(doctor.id, patient.id, new Date())).id}/check-in`);

    const res = await request(app).post(`/api/appointments/${(await createAppointment(otherDoctor.id, patient.id, new Date())).id}/check-in`);
    expect(res.body.data.queueEntry.queuePosition).toBe(1);
  });

  it("중복·취소·다른 날 예약은 409, 없는 예약은 404", async () => {
    const { doctor, patient } = await setup();
    const today = await createAppointment(doctor.id, patient.id, new Date());
    const tomorrow = await createAppointment(doctor.id, patient.id, new Date(Date.now() + 24 * HOUR));
    const cancelled = await createAppointment(doctor.id, patient.id, new Date());
    await request(app).delete(`/api/appointments/${cancelled.id}`);

    expect((await request(app).post(`/api/appointments/${today.id}/check-in`)).status).toBe(200);
    expectErrorResponse(await request(app).post(`/api/appointments/${today.id}/check-in`), 409);
    expectErrorResponse(await request(app).post(`/api/appointments/${tomorrow.id}/check-in`), 409);
    expectErrorResponse(await request(app).post(`/api/appointments/${cancelled.id}/check-in`), 409);
    expectErrorResponse(await request(app).post("/api/appointments/999999/check-in"), 404);
  });

  it("예약 시각 5분이 지나 노쇼 처리된 예약은 409", async () => {
    const { doctor, patient } = await setup();
    const late = await createAppointment(doctor.id, patient.id, new Date(Date.now() - 6 * 60_000));

    const res = await request(app).post(`/api/appointments/${late.id}/check-in`);
    expectErrorResponse(res, 409);
    expect((await prisma.queueEntry.findUnique({ where: { appointmentId: late.id } }))?.status).toBe("NO_SHOW");
  });
});

describe("예약 충돌 처리", () => {
  it.each(["doctor", "patient"])("동일 %s의 같은 분에는 한 건만 확정하고 취소 후 재예약할 수 있다", async key => {
    const { doctor, patient } = await setup();
    const otherDoctor = await createDoctor();
    const otherPatient = await createPatient("환자2");
    const start = new Date(Date.now() + HOUR);
    start.setUTCSeconds(0, 0);
    const first = { 
      doctorId: String(doctor.id), 
      patientId: String(patient.id), 
      scheduledAt: start.toISOString(),
      visitType: "first_visit",
    };
    const second = {
      doctorId: String(key === "doctor" ? doctor.id : otherDoctor.id),
      patientId: String(key === "patient" ? patient.id : otherPatient.id),
      scheduledAt: new Date(start.getTime() + 1000).toISOString(),
      visitType: "first_visit",
    };
    const results = await Promise.all([first, second].map(body => request(app).post("/api/appointments").send(body)));
    expect(results.map(r => r.status).sort()).toEqual([201, 409]);

    const id = results.find(r => r.status === 201)!.body.data.id;
    const next = await request(app).post("/api/appointments").send({ ...first, scheduledAt: new Date(start.getTime() + HOUR).toISOString() });
    expect(next.status).toBe(201);
    const move = () => request(app).patch("/api/appointments/" + next.body.data.id).send({ scheduledAt: start.toISOString() });
    expect((await move()).status).toBe(409);
    expect((await request(app).delete("/api/appointments/" + id)).status).toBe(200);
    expect((await move()).status).toBe(200);
  });
});

describe("동시성 경합 제어 (체크인 vs 예약 수정·취소 · 노쇼 처리)", () => {
  it("예약 수정과 체크인이 동시에 요청되면 한쪽만 성공하고 상태 불일치가 발생하지 않음", async () => {
    const { doctor, patient } = await setup();
    const appt = await createAppointment(doctor.id, patient.id, new Date());
    const nextScheduledAt = futureIso(48);

    const [patchRes, checkInRes] = await Promise.all([
      request(app)
        .patch(`/api/appointments/${appt.id}`)
        .send({ scheduledAt: nextScheduledAt }),
      request(app).post(`/api/appointments/${appt.id}/check-in`),
    ]);

    const statuses = [patchRes.status, checkInRes.status].sort((a, b) => a - b);
    expect(statuses).toEqual([200, 409]);

    const saved = await prisma.appointment.findUnique({
      where: { id: appt.id },
      include: { queueEntry: true },
    });

    if (checkInRes.status === 200) {
      expect(patchRes.status).toBe(409);
      expect(saved?.queueEntry?.status).toBe("CHECKED_IN");
      expect(saved?.scheduledAt.getTime()).toBe(appt.scheduledAt.getTime());
    } else {
      expect(patchRes.status).toBe(200);
      expect(checkInRes.status).toBe(409);
      expect(saved?.queueEntry).toBeNull();
      expect(saved?.scheduledAt.toISOString()).toBe(nextScheduledAt);
    }
  });

  it("예약 취소와 체크인이 동시에 요청되면 한쪽만 성공하고 상태 불일치가 발생하지 않음", async () => {
    const { doctor, patient } = await setup();
    const appt = await createAppointment(doctor.id, patient.id, new Date());

    const [cancelRes, checkInRes] = await Promise.all([
      request(app).delete(`/api/appointments/${appt.id}`),
      request(app).post(`/api/appointments/${appt.id}/check-in`),
    ]);

    const statuses = [cancelRes.status, checkInRes.status].sort((a, b) => a - b);
    expect(statuses).toEqual([200, 409]);

    const saved = await prisma.appointment.findUnique({
      where: { id: appt.id },
      include: { queueEntry: true },
    });

    if (cancelRes.status === 200) {
      expect(saved?.status).toBe("CANCELLED");
      expect(saved?.queueEntry).toBeNull();
    } else {
      expect(saved?.status).toBe("BOOKED");
      expect(saved?.queueEntry?.status).toBe("CHECKED_IN");
    }
  });

  it("유예 시간 경과 예약에 대해 노쇼 처리와 체크인이 동시에 실행되면 409와 NO_SHOW로 확정됨", async () => {
    const { processNoShows } = await import("../../src/services/noShowProcessor");
    const { doctor, patient } = await setup();
    const now = new Date();
    const appt = await createAppointment(
      doctor.id,
      patient.id,
      new Date(now.getTime() - 5 * 60_000 - 100),
    );

    const [, checkInRes] = await Promise.all([
      processNoShows(now),
      request(app).post(`/api/appointments/${appt.id}/check-in`),
    ]);

    const entry = await prisma.queueEntry.findUnique({ where: { appointmentId: appt.id } });
    expect(checkInRes.status).toBe(409);
    expect(entry).not.toBeNull();
    expect(entry?.status).toBe("NO_SHOW");
  });
});
