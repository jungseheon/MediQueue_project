import { once } from "node:events";
import type { Server } from "node:http";
import { chromium, webkit, type Browser, type Page } from "playwright";
import { afterAll, afterEach, beforeAll, beforeEach, expect, it, vi } from "vitest";
import app from "../../src/app";
import { prisma } from "../../src/prisma";
import { createAppointment, createDoctor, createPatient, createQueueEntry, truncateAll } from "../helpers";

// HL7 FHIR R4 Appointment/example의 참여자와 예약 시작 시각
// https://hl7.org/fhir/R4/appointment-example.json.html
const sample = { patient: "Peter James Chalmers", doctor: "Dr Adam Careful", start: "2013-12-10T09:00:00Z" };
const now = new Date(Date.parse(sample.start) - 5 * 60_000);
let server: Server;
let browser: Browser;
let origin: string;
let pageErrors: string[];

beforeAll(async () => {
  server = app.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("Test server has no port");
  origin = "http://127.0.0.1:" + address.port;
  const engine = process.env.MQ_TEST_BROWSER === "webkit" ? webkit : chromium;
  browser = await engine.launch();
});

beforeEach(async () => {
  vi.setSystemTime(now);
  pageErrors = [];
  await truncateAll();
  await createDoctor(sample.doctor, "General Practice");
});

afterEach(async () => {
  if (browser) await Promise.all(browser.contexts().map(context => context.close()));
  vi.useRealTimers();
  expect(pageErrors).toEqual([]);
});

afterAll(async () => {
  await browser?.close();
  if (server?.listening) await new Promise<void>(resolve => server.close(() => resolve()));
  await prisma.$disconnect();
});

async function openPage(path: string, patientId?: bigint, mobile = false) {
  const context = await browser.newContext({
    baseURL: origin, timezoneId: "Asia/Seoul", locale: "ko-KR",
    viewport: mobile ? { width: 390, height: 844 } : { width: 1280, height: 900 },
    extraHTTPHeaders: {
      "X-MediQueue-Secret": process.env.AUTH_PROXY_SECRET!,
      "X-MediQueue-Role": patientId === undefined ? "staff" : "patient",
      ...(patientId === undefined ? {} : { "X-MediQueue-Patient": String(patientId) }),
    },
  });
  const page = await context.newPage();
  page.setDefaultTimeout(5000);
  page.on("pageerror", error => pageErrors.push(error.message));
  page.on("dialog", dialog => dialog.accept());
  await page.clock.setFixedTime(now);
  await page.goto(path);
  return page;
}

const button = (page: Page, name: string) => page.getByRole("button", { name, exact: true });

async function review(page: Page, time: string) {
  await button(page, time).click();
  await button(page, "예약 내용 확인").click();
}

async function book(page: Page) {
  await review(page, "18:00");
  await button(page, "예약 확정").click();
  await button(page, "예약 변경").waitFor();
}

it("환자 예약부터 접수·호출·부재·복귀·진료 완료까지 양쪽 화면에 반영된다", async () => {
  const me = await createPatient(sample.patient);
  const patient = await openPage("/#search", me.id);
  await book(patient);
  const booked = await prisma.appointment.findFirstOrThrow({ where: { patientId: me.id } });
  expect(booked.scheduledAt).toEqual(new Date(sample.start));
  const staff = await openPage("/hospital/appointments.html");
  await staff.getByRole("row").filter({ hasText: sample.patient }).getByRole("button", { name: "도착 접수" }).click();
  await button(staff, "접수 취소").waitFor();
  await staff.goto("/hospital/dashboard.html");
  await button(staff, "다음 환자 호출").click();
  await patient.getByText("진료실에서 호출했습니다.", { exact: true }).waitFor();
  await button(staff, "부재 처리").click();
  await button(staff, "복귀").waitFor();
  expect(await button(staff, "진료 시작").isDisabled()).toBe(true);
  const entry = await prisma.queueEntry.findUniqueOrThrow({ where: { appointmentId: booked.id } });
  const startWhileAbsent = await staff.request.patch(origin + "/api/queue-entries/" + entry.id + "/status", {
    headers: { "X-Requested-With": "MediQueue" }, data: { status: "in_progress" },
  });
  expect(startWhileAbsent.status()).toBe(409);
  await button(staff, "복귀").click();
  await button(staff, "진료 시작").click();
  await staff.locator("#curName").filter({ hasText: sample.patient }).waitFor();
  await button(staff, "진료 완료").click();
  await expect.poll(async () => (await prisma.queueEntry.findUniqueOrThrow({ where: { appointmentId: booked.id } })).status).toBe("COMPLETED");
  await button(patient, "새로고침").click();
  await button(patient, "지난 진료 · 취소").click();
  await patient.getByText("진료 완료", { exact: true }).waitFor();
}, 30000);

it("병원 예약 관리에서 접수를 취소하면 접수와 예약이 함께 취소된다", async () => {
  const me = await createPatient(sample.patient);
  const patient = await openPage("/#search", me.id);
  await book(patient);
  const booked = await prisma.appointment.findFirstOrThrow({ where: { patientId: me.id } });

  const staff = await openPage("/hospital/appointments.html");
  const row = staff.getByRole("row").filter({ hasText: sample.patient });
  await row.getByRole("button", { name: "도착 접수" }).click();
  await row.getByRole("button", { name: "접수 취소" }).click();

  await expect.poll(async () => {
    const saved = await prisma.appointment.findUniqueOrThrow({
      where: { id: booked.id },
      include: { queueEntry: true },
    });
    return [saved.status, saved.queueEntry?.status];
  }).toEqual(["CANCELLED", "CANCELLED"]);
}, 30000);

it("모바일 화면에서 예약 시각을 변경하고 예약을 취소하면 시간이 다시 열린다", async () => {
  const me = await createPatient(sample.patient);
  const page = await openPage("/#search", me.id, true);
  await book(page);
  await button(page, "예약 변경").click();
  await review(page, "18:30");
  await button(page, "변경 확정").click();
  await button(page, "예약 취소").click();
  await button(page, "예약 취소 확정").click();
  await expect.poll(async () => (await prisma.appointment.findFirstOrThrow({ where: { patientId: me.id } })).status).toBe("CANCELLED");
  const saved = await prisma.appointment.findFirstOrThrow({ where: { patientId: me.id } });
  expect(saved.scheduledAt.toISOString()).toBe("2013-12-10T09:30:00.000Z");
  await page.goto("/#search");
  await review(page, "18:30");
}, 20000);

it("변경 화면을 떠난 후 신규 예약을 확정하면 기존 시간은 유지된다", async () => {
  const me = await createPatient(sample.patient);
  const page = await openPage("/#search", me.id);
  await book(page);
  await button(page, "예약 변경").click();
  await page.locator("aside a[href='#home']").click();
  await page.locator("aside a[href='#search']").click();
  await review(page, "18:30");
  await button(page, "예약 확정").click();
  await expect.poll(() => prisma.appointment.count({ where: { patientId: me.id } })).toBe(2);
  expect(await prisma.appointment.count({ where: { patientId: me.id, scheduledAt: new Date(sample.start) } })).toBe(1);
}, 20000);

it("두 환자가 같은 예약 시간을 확정하면 한 명에게만 예약이 생긴다", async () => {
  const first = await createPatient(sample.patient);
  const second = await createPatient("대기 환자");
  const pages = await Promise.all([first, second].map(p => openPage("/#search", p.id)));
  await Promise.all(pages.map(page => review(page, "18:00")));
  const statuses = await Promise.all(pages.map(async page => {
    const response = page.waitForResponse(r => r.url() === origin + "/api/appointments" && r.request().method() === "POST");
    await button(page, "예약 확정").click();
    return (await response).status();
  }));
  expect(statuses.toSorted()).toEqual([201, 409]);
  const losingPage = pages[statuses.indexOf(409)];
  await losingPage.getByRole("dialog").getByRole("alert").waitFor();
  await button(losingPage, "돌아가기").click();
  await expect.poll(() => losingPage.locator('[data-action="time"][data-id="18:00"]').isDisabled()).toBe(true);
  expect(await prisma.appointment.count({ where: { status: "BOOKED" } })).toBe(1);
}, 20000);

it("대기열 갱신이 늦어져도 화면에 표시된 환자에게만 진료 완료를 요청한다", async () => {
  const doctor = await prisma.doctor.findFirstOrThrow();
  const first = await createPatient(sample.patient);
  const next = await createPatient("다음 환자");
  const a = await createAppointment(doctor.id, first.id, now);
  const b = await createAppointment(doctor.id, next.id, now);
  const entryA = await createQueueEntry(a.id, 1, "IN_PROGRESS");
  const entryB = await createQueueEntry(b.id, 2, "CHECKED_IN");
  const page = await openPage("/hospital/dashboard.html");
  await page.locator("#curName").filter({ hasText: sample.patient }).waitFor();

  // 두 번째 접수대에서 A를 완료하고 B의 진료를 시작한다. 첫 화면의 갱신은 단계별로 지연한다.
  const allowAppointments = Promise.withResolvers<void>();
  const allowQueue = Promise.withResolvers<void>();
  const waitingForQueue = Promise.withResolvers<void>();
  let refreshedAppointments = false;
  await page.route("**/api/appointments", async route => {
    await allowAppointments.promise;
    const response = await route.fetch();
    refreshedAppointments = true;
    await route.fulfill({ response });
  });
  await page.route("**/queue", async route => {
    if (refreshedAppointments) {
      waitingForQueue.resolve();
      await allowQueue.promise;
    }
    await route.continue();
  });
  const changeStatus = (id: bigint, status: string) => page.request.patch(origin + "/api/queue-entries/" + id + "/status", {
    headers: { "X-Requested-With": "MediQueue" }, data: { status },
  });
  try {
    expect((await changeStatus(entryA.id, "completed")).status()).toBe(200);
    expect((await changeStatus(entryB.id, "in_progress")).status()).toBe(200);
    allowAppointments.resolve();
    await waitingForQueue.promise;
    expect(await page.locator("#curName").textContent()).toContain(sample.patient);
    const update = page.waitForResponse(r => r.request().method() === "PATCH" && r.url().endsWith("/status"));
    await button(page, "진료 완료").click();
    const result = await update;
    expect(new URL(result.url()).pathname).toBe("/api/queue-entries/" + entryA.id + "/status");
    expect(result.status()).toBe(409);
    expect((await prisma.queueEntry.findUniqueOrThrow({ where: { id: entryB.id } })).status).toBe("IN_PROGRESS");
  } finally {
    allowAppointments.resolve();
    allowQueue.resolve();
    await page.unrouteAll({ behavior: "wait" });
  }
}, 20000);
