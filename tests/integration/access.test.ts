import { randomBytes } from "node:crypto";
import request from "supertest";
import { afterAll, beforeEach, expect, it, vi } from "vitest";
import { createDoctor, createPatient, createAppointment, truncateAll } from "../helpers";
import { prisma } from "../../src/prisma";

const secret = randomBytes(32).toString("hex");
vi.stubEnv("AUTH_PROXY_SECRET", secret);
const { default: app } = await import("../../src/app");
const staff = { "X-MediQueue-Secret": secret, "X-MediQueue-Role": "staff", "X-Requested-With": "MediQueue" };
const patientHeaders = (id: bigint) => ({ ...staff, "X-MediQueue-Role": "patient", "X-MediQueue-Patient": String(id) });

beforeEach(truncateAll);
afterAll(async () => { vi.unstubAllEnvs(); await prisma.$disconnect(); });

it("인증되지 않은 API 요청과 쓰기 헤더가 빠진 요청을 거부한다", async () => {
  expect((await request(app).get("/api/appointments")).status).toBe(401);
  expect((await request(app).get("/api/appointments").set({ ...staff, "X-MediQueue-Secret": "invalid" })).status).toBe(401);
  expect((await request(app).get("/api/appointments").set({ ...staff, "X-MediQueue-Role": "guest" })).status).toBe(403);
  expect((await request(app).post("/api/patients").set({ ...staff, "X-Requested-With": "" }).send({ displayName: "환자" })).status).toBe(403);
  expect((await request(app).get("/api/appointments").set(staff)).status).toBe(200);
});

it("환자 세션에서는 본인 예약만 조회·변경하고 병원 전용 기능은 거부한다", async () => {
  const doctor = await createDoctor();
  const me = await createPatient("환자1");
  const other = await createPatient("환자2");
  const headers = patientHeaders(me.id);
  const tomorrow = new Date(Date.now() + 86400000).toLocaleDateString("sv-SE", { timeZone: "Asia/Seoul" });
  const scheduledAt = new Date(tomorrow + "T13:30:00+09:00");
  const otherAppt = await createAppointment(doctor.id, other.id, scheduledAt);
  const payload = { 
    doctorId: String(doctor.id), 
    scheduledAt: new Date(scheduledAt.getTime() + 3600000).toISOString(),
    visitType: "first_visit",
  };
  expect((await request(app).post("/api/appointments").set(headers).send({ ...payload, scheduledAt: tomorrow + "T02:00:00+09:00" })).status).toBe(400);
  const own = await request(app).post("/api/appointments").set(headers).send(payload);
  expect(own.status).toBe(201);
  expect(own.body.data.patientId).toBe(String(me.id));
  expect((await request(app).get("/api/patients/me").set(headers)).body.data.id).toBe(String(me.id));
  expect((await request(app).get("/api/appointments").set(headers)).body.data.map((a: { id: string }) => a.id)).toEqual([own.body.data.id]);
  expect((await request(app).get("/api/appointments").query({ patientId: String(other.id) }).set(headers)).status).toBe(403);
  const path = "/api/appointments/" + otherAppt.id;
  expect((await request(app).get(path + "/stream").set(headers)).status).toBe(404);
  for (const action of [request(app).get(path), request(app).get(path + "/wait"), request(app).delete(path), request(app).patch(path).send({ status: "cancelled" })]) {
    expect((await action.set(headers)).status).toBe(404);
  }
  for (const path of ["/api/patients", "/api/doctors/" + doctor.id + "/stream", "/api/doctors/" + doctor.id + "/queue", "/api/algorithm-config/" + doctor.id]) {
    expect((await request(app).get(path).set(headers)).status).toBe(403);
  }
  expect((await request(app).post(path + "/check-in").set(headers)).status).toBe(403);
  expect((await request(app).post("/api/appointments").set(headers).send({ ...payload, patientId: String(other.id) })).status).toBe(403);
  expect((await request(app).patch("/api/appointments/" + own.body.data.id).set(headers).send({ patientId: String(other.id) })).status).toBe(403);

  const date = scheduledAt.toLocaleDateString("sv-SE", { timeZone: "Asia/Seoul" });
  const slots = await request(app).get("/api/doctors/" + doctor.id + "/booked-slots").set(headers).query({ date });
  expect(slots.status).toBe(200);
  expect(slots.body.data[0]).toEqual({ appointmentId: null, scheduledAt: scheduledAt.toISOString() });
  expect((await request(app).delete("/api/appointments/" + own.body.data.id).set(headers)).status).toBe(200);
});
