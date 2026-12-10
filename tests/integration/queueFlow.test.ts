import { describe, it, expect, beforeEach, afterAll, vi } from "vitest";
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

// 같은 의사에게 오늘 체크인한 환자 count명
async function checkedInQueue(count: number) {
  const doctor = await createDoctor();
  const scheduledAt = new Date(Date.now() - 60_000);
  const entries = [];
  for (let i = 1; i <= count; i++) {
    const patient = await createPatient(`환자${i}`);
    const appt = await createAppointment(doctor.id, patient.id, scheduledAt);
    entries.push(await createQueueEntry(appt.id, i, "CHECKED_IN"));
  }
  return { doctor, entries };
}

const setStatus = (id: bigint, status: string) =>
  request(app).patch(`/api/queue-entries/${id}/status`).send({ status });

describe("GET /api/doctors/:doctorId/queue", () => {
  it("순번대로 예상 시작 시각을 이어서 계산 (기본 설정: 초진 12분 + 준비 1분)", async () => {
    const { doctor, entries } = await checkedInQueue(2);

    const res = await request(app).get(`/api/doctors/${doctor.id}/queue`);

    expect(res.status).toBe(200);
    const queue = res.body.data.queue;
    expect(queue.map((q: { id: string }) => q.id)).toEqual(entries.map((e) => e.id.toString()));
    expect(queue[0]).toMatchObject({ queuePosition: 1, status: "checked_in", isFirstVisit: true, estimatedWaitMinutes: 0 });
    const gap = new Date(queue[1].estimatedStartTime).getTime() - new Date(queue[0].estimatedStartTime).getTime();
    expect(gap).toBe(13 * 60_000);
  });

  it("없는 의사는 404", async () => {
    expectErrorResponse(await request(app).get("/api/doctors/999999/queue"), 404);
  });

  it("진료 중 환자가 있으면 그 진료 예상 종료 + 준비시간 뒤를 다음 환자 시작으로 계산", async () => {
    const { doctor, entries } = await checkedInQueue(2);
    const startedAt = new Date(Date.now() - 5 * 60_000);
    await prisma.queueEntry.update({ where: { id: entries[0].id }, data: { status: "IN_PROGRESS", startedAt } });
    const res = await request(app).get(`/api/doctors/${doctor.id}/queue`);
    expect(res.status).toBe(200);
    // 초진 12분 + 준비 1분
    expect(new Date(res.body.data.queue[0].estimatedStartTime).getTime()).toBe(startedAt.getTime() + 13 * 60_000);
  });

  it("전날 체크인한 잔여 대기 환자는 당일 대기열 조회에서 제외", async () => {
    const doctor = await createDoctor();
    const yesterdayPatient = await createPatient("전날환자");
    const todayPatient = await createPatient("오늘환자");

    const yesterday = new Date(Date.now() - 24 * 60 * 60_000);
    const today = new Date(Date.now() - 60_000);

    const yesterdayAppt = await createAppointment(doctor.id, yesterdayPatient.id, yesterday);
    await createQueueEntry(yesterdayAppt.id, 1, "CHECKED_IN", { checkedInAt: yesterday });

    const todayAppt = await createAppointment(doctor.id, todayPatient.id, today);
    const todayEntry = await createQueueEntry(todayAppt.id, 1, "CHECKED_IN", { checkedInAt: today });

    const res = await request(app).get(`/api/doctors/${doctor.id}/queue`);

    expect(res.status).toBe(200);
    expect(res.body.data.queue).toHaveLength(1);
    expect(res.body.data.queue[0].id).toBe(todayEntry.id.toString());
  });

  it("노쇼 처리 발생 시 해당 의사의 SSE 구독자에게 QUEUE_UPDATED 이벤트 전송", async () => {
    const { sseService } = await import("../../src/services/sseService");
    const { processNoShows } = await import("../../src/services/noShowProcessor");

    const doctor = await createDoctor();
    const patient = await createPatient("노쇼환자");
    const expiredAt = new Date(Date.now() - 10 * 60_000);
    await createAppointment(doctor.id, patient.id, expiredAt);

    const writtenChunks: string[] = [];
    const mockRes = {
      write: (chunk: string) => {
        writtenChunks.push(chunk);
        return true;
      },
    } as unknown as import("express").Response;

    sseService.addClient(doctor.id.toString(), mockRes);
    try {
      const processedCount = await processNoShows();
      expect(processedCount).toBe(1);
      expect(writtenChunks.some((c) => c.includes('"type":"QUEUE_UPDATED"'))).toBe(true);

      // 동일 조건에서 재실행 시 중복 브로드캐스트 없이 0건 반환
      writtenChunks.length = 0;
      const secondCount = await processNoShows();
      expect(secondCount).toBe(0);
      expect(writtenChunks).toHaveLength(0);
    } finally {
      sseService.removeClient(doctor.id.toString(), mockRes);
    }
  });

});

describe("PATCH /api/queue-entries/:id/status", () => {
  it("진료 시작 → 완료 시 실제 진료시간으로 초진 EWMA 갱신", async () => {
    const { doctor, entries } = await checkedInQueue(2);

    const started = await setStatus(entries[0].id, "in_progress");
    expect(started.status).toBe(200);
    expect(started.body.data.updatedEntry.startedAt).toBeTruthy();

    // 15분 동안 진료한 것으로 시작 시각을 앞당김
    await prisma.queueEntry.update({ where: { id: entries[0].id }, data: { startedAt: new Date(Date.now() - 15 * 60_000) } });

    const completed = await setStatus(entries[0].id, "completed");
    expect(completed.status).toBe(200);
    // EWMA = 0.3 × 15 + 0.7 × 12 = 12.9
    expect(completed.body.data.updatedEWMA).toBe(12.9);
    expect(completed.body.data.recalculatedQueue).toHaveLength(1);

    const stat = await prisma.serviceTimeStat.findUnique({
      where: { doctorId_serviceType: { doctorId: doctor.id, serviceType: "FIRST_VISIT" } },
    });
    expect(Number(stat?.ewmaMinutes)).toBe(12.9);
    expect(stat?.sampleCount).toBe(1);
  });

  it("체크인 상태에서 바로 완료, 같은 의사에게 두 명 진료 시작, 두 번 완료는 409", async () => {
    const { entries } = await checkedInQueue(2);

    expectErrorResponse(await setStatus(entries[0].id, "completed"), 409);
    expect((await setStatus(entries[0].id, "in_progress")).status).toBe(200);
    expectErrorResponse(await setStatus(entries[1].id, "in_progress"), 409);
    expect((await setStatus(entries[0].id, "completed")).status).toBe(200);
    expectErrorResponse(await setStatus(entries[0].id, "completed"), 409);
  });

  it("잘못된 상태는 400, 없는 항목은 404", async () => {
    const { entries } = await checkedInQueue(1);
    expectErrorResponse(await setStatus(entries[0].id, "called"), 400);
    expectErrorResponse(await setStatus(999999n, "in_progress"), 404);
    expectErrorResponse(
      await request(app).patch("/api/queue-entries/invalid-id/status").send({ status: "in_progress" }),
      400,
    );
  });

  it("허용되지 않는 상태 전이(booked→completed, completed→checked_in, 직접 cancelled/no_show)는 409", async () => {
    const doctor = await createDoctor();
    const patient = await createPatient("예약환자");
    const appt = await createAppointment(doctor.id, patient.id, new Date(Date.now() + 60_000));
    const bookedEntry = await createQueueEntry(appt.id, 0, "BOOKED");

    // BOOKED -> COMPLETED 직접 전이 차단
    expectErrorResponse(await setStatus(bookedEntry.id, "completed"), 409);

    // CHECKED_IN -> CANCELLED / NO_SHOW / DISAPPEARED 직접 전이 차단
    const { entries } = await checkedInQueue(1);
    expectErrorResponse(await setStatus(entries[0].id, "cancelled"), 409);
    expectErrorResponse(await setStatus(entries[0].id, "no_show"), 409);
    expectErrorResponse(await setStatus(entries[0].id, "disappeared"), 409);

    // COMPLETED -> CHECKED_IN 역방향 전이 차단
    await setStatus(entries[0].id, "in_progress");
    await setStatus(entries[0].id, "completed");
    expectErrorResponse(await setStatus(entries[0].id, "checked_in"), 409);
  });

});

describe("POST /api/queue-entries/:id/call", () => {
  it("서로 다른 환자에게 동시 호출해도 한 명만 호출한다", async () => {
    const { entries } = await checkedInQueue(2);
    const results = await Promise.all(entries.map(e => request(app).post(`/api/queue-entries/${e.id}/call`)));
    expect(results.map(r => r.status).sort()).toEqual([200, 409]);
  });
  it("대기 중인 환자를 호출하면 호출 시각을 기록하고 안내 문구 반환", async () => {
    const { entries } = await checkedInQueue(1);

    const res = await request(app).post(`/api/queue-entries/${entries[0].id}/call`);

    expect(res.status).toBe(200);
    expect(res.body.data.queueEntry.status).toBe("checked_in");
    expect(res.body.data.callMessage).toBe("환자1님, 내과 (테스트의사 의사실)로 들어오세요.");
    expect((await prisma.queueEntry.findUnique({ where: { id: entries[0].id } }))?.calledAt).not.toBeNull();
  });

  it("진료 중인 환자는 409, 없는 항목은 404", async () => {
    const { entries } = await checkedInQueue(1);
    await setStatus(entries[0].id, "in_progress");

    expectErrorResponse(await request(app).post(`/api/queue-entries/${entries[0].id}/call`), 409);
    expectErrorResponse(await request(app).post("/api/queue-entries/999999/call"), 404);
  });

  it("이미 호출된 환자를 다시 호출하면 409", async () => {
    const { entries } = await checkedInQueue(1);

    const first = await request(app).post(`/api/queue-entries/${entries[0].id}/call`);
    expect(first.status).toBe(200);

    const second = await request(app).post(`/api/queue-entries/${entries[0].id}/call`);
    expectErrorResponse(second, 409);
  });

  it("동시에 중복 호출 요청이 들어오면 1건만 성공하고 나머지는 409", async () => {
    const { entries } = await checkedInQueue(1);

    const results = await Promise.all([
      request(app).post(`/api/queue-entries/${entries[0].id}/call`),
      request(app).post(`/api/queue-entries/${entries[0].id}/call`),
    ]);

    const statuses = results.map((r) => r.status).sort();
    expect(statuses).toEqual([200, 409]);

    const errorRes = results.find((r) => r.status === 409)!;
    expectErrorResponse(errorRes, 409);
  });

});

describe("POST /api/queue-entries/:id/return", () => {
  it("부재 환자를 대기 상태로 되돌리고 호출 기록을 지움", async () => {
    const doctor = await createDoctor();
    const patient = await createPatient("환자1");
    const appt = await createAppointment(doctor.id, patient.id, new Date());
    const entry = await createQueueEntry(appt.id, 3, "DISAPPEARED", { calledAt: new Date() });

    const res = await request(app).post(`/api/queue-entries/${entry.id}/return`);

    expect(res.status).toBe(200);
    expect(res.body.data.updatedEntry).toMatchObject({ status: "checked_in", queuePosition: 3 });
    expect((await prisma.queueEntry.findUnique({ where: { id: entry.id } }))?.calledAt).toBeNull();
  });

  it("부재 상태가 아니면 409", async () => {
    const { entries } = await checkedInQueue(1);
    expectErrorResponse(await request(app).post(`/api/queue-entries/${entries[0].id}/return`), 409);
  });
});

describe("GET /api/doctors/:id/service-time-stats", () => {
  it("통계가 없으면 알고리즘 설정의 기본시간을 isDefault로 반환", async () => {
    const doctor = await createDoctor();
    await prisma.algorithmConfig.create({ data: { doctorId: doctor.id, firstVisitTime: 15, reVisitTime: 6 } });

    const res = await request(app).get(`/api/doctors/${doctor.id}/service-time-stats`);

    expect(res.status).toBe(200);
    expect(res.body.data).toEqual({
      doctorId: doctor.id.toString(),
      firstVisit: { ewmaMinutes: 15, sampleCount: 0, updatedAt: null, isDefault: true },
      followUp: { ewmaMinutes: 6, sampleCount: 0, updatedAt: null, isDefault: true },
    });
  });

  it("진료 완료로 쌓인 EWMA를 반환", async () => {
    const doctor = await createDoctor();
    await prisma.serviceTimeStat.create({
      data: { doctorId: doctor.id, serviceType: "FOLLOW_UP", ewmaMinutes: 9.4, sampleCount: 7 },
    });

    const res = await request(app).get(`/api/doctors/${doctor.id}/service-time-stats`);

    expect(res.body.data.followUp).toMatchObject({ ewmaMinutes: 9.4, sampleCount: 7, isDefault: false });
    expect(res.body.data.followUp.updatedAt).toBeTruthy();
    expect(res.body.data.firstVisit).toMatchObject({ ewmaMinutes: 12, isDefault: true });
  });

  it("없는 의사는 404", async () => {
    expectErrorResponse(await request(app).get("/api/doctors/999999/service-time-stats"), 404);
  });
});

it("지난날의 미처리 대기표는 오늘 대기열과 호출에서 제외한다", async () => {
  const { doctor, entries } = await checkedInQueue(2);
  await prisma.queueEntry.update({ where: { id: entries[0].id }, data: { checkedInAt: new Date(Date.now() - 86400000) } });
  const queue = await request(app).get("/api/doctors/" + doctor.id + "/queue");
  expect(queue.body.data.queue).toHaveLength(1);
  expect(queue.body.data.queue[0].id).toBe(String(entries[1].id));
  expect((await request(app).post("/api/queue-entries/" + entries[0].id + "/call")).status).toBe(409);
  const cancelled = await request(app).post(`/api/queue-entries/${entries[0].id}/cancel`);
  expect(cancelled.status).toBe(200);
  const appt = await prisma.appointment.findUniqueOrThrow({ where: { id: entries[0].appointmentId } });
  expect(appt.status).toBe("CANCELLED");
});

describe("전날 완료 처리하지 못한 진료 중 환자", () => {
  // 어제 진료 시작 후 완료를 누르지 않은 환자 1명 + 오늘 대기 환자 1명
  async function staleInProgress() {
    const { doctor, entries } = await checkedInQueue(2);
    const yesterday = new Date(Date.now() - 86400000);
    await prisma.queueEntry.update({
      where: { id: entries[0].id },
      data: { status: "IN_PROGRESS", checkedInAt: yesterday, startedAt: yesterday },
    });
    return { doctor, stale: entries[0], today: entries[1] };
  }

  it("전날 진료 종료 확인 후에만 다음 진료를 시작한다", async () => {
    const { today, stale } = await staleInProgress();
    expect((await setStatus(today.id, "in_progress")).status).toBe(409);
    expect((await setStatus(stale.id, "completed")).status).toBe(200);
    expect((await setStatus(today.id, "in_progress")).status).toBe(200);
  });

  it("뒤늦게 완료해도 하루 넘게 걸린 시간을 EWMA에 반영하지 않는다", async () => {
    const { doctor, stale } = await staleInProgress();
    const completed = await setStatus(stale.id, "completed");
    expect(completed.status).toBe(200);
    expect(completed.body.data.updatedEWMA).toBeNull();
    const stat = await prisma.serviceTimeStat.findFirst({ where: { doctorId: doctor.id } });
    expect(stat).toBeNull();
  });
});

describe("SSEService 연결 안정성 및 Heartbeat", () => {
  it("전송 중 예외가 발생한 클라이언트는 목록에서 제거하고 정상 클라이언트에는 계속 전송", async () => {
    const { sseService } = await import("../../src/services/sseService");
    const doctorId = "99999";

    const received: string[] = [];
    const healthyClient = {
      writableEnded: false,
      destroyed: false,
      write: (chunk: string) => {
        received.push(chunk);
        return true;
      },
    } as unknown as import("express").Response;

    const brokenClient = {
      writableEnded: false,
      destroyed: false,
      write: () => {
        throw new Error("ECONNRESET");
      },
    } as unknown as import("express").Response;

    sseService.addClient(doctorId, brokenClient);
    sseService.addClient(doctorId, healthyClient);

    try {
      // brokenClient에서 에러가 나도 healthyClient로 정상 전송되어야 함
      expect(() =>
        sseService.broadcastQueueUpdate(doctorId, { type: "QUEUE_UPDATED" }),
      ).not.toThrow();
      expect(received).toHaveLength(1);

      // heartbeat 전송 시에도 healthyClient에만 전송됨
      sseService.sendHeartbeat();
      expect(received[1]).toBe(": heartbeat\n\n");
    } finally {
      sseService.removeClient(doctorId, healthyClient);
      sseService.removeClient(doctorId, brokenClient);
    }
  });

  it("실제 SSE 엔드포인트 연결 후 응답 종료 시 removeClient가 호출되어 목록에서 정리됨", async () => {
    const http = await import("node:http");
    const { sseService } = await import("../../src/services/sseService");
    const doctor = await createDoctor();
    const doctorIdStr = doctor.id.toString();

    const addSpy = vi.spyOn(sseService, "addClient");
    const removeSpy = vi.spyOn(sseService, "removeClient");
    const server = app.listen(0);

    try {
      const address = server.address();
      const port = typeof address === "object" && address ? address.port : 0;

      await new Promise<void>((resolve, reject) => {
        const req = http.get(`http://127.0.0.1:${port}/api/doctors/${doctorIdStr}/stream`, (res) => {
          expect(res.statusCode).toBe(200);
          res.once("data", (chunk: Buffer) => {
            expect(chunk.toString()).toContain('"type":"CONNECTED"');
            expect(addSpy).toHaveBeenCalledTimes(1);
            // 클라이언트 연결 종료
            req.destroy();
          });
          res.on("close", () => {
            setTimeout(resolve, 20);
          });
        });
        req.on("error", (err: NodeJS.ErrnoException) => {
          if (err.code !== "ECONNRESET") reject(err);
        });
      });

      // 서버 측 응답 종료 리스너가 실제로 removeClient를 호출했는지 검증
      expect(removeSpy).toHaveBeenCalledTimes(1);
      expect(removeSpy.mock.calls[0][0]).toBe(doctorIdStr);
      expect(removeSpy.mock.calls[0][1]).toBe(addSpy.mock.calls[0][1]);
    } finally {
      addSpy.mockRestore();
      removeSpy.mockRestore();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});
