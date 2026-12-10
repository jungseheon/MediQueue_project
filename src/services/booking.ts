import "dotenv/config";
import { Prisma } from "@prisma/client";
import { ApiError } from "../errors/apiError";
import { parseCalendar, resolveBookingDay } from "./bookingCalendar";

const configuredTimes = process.env.CLINIC_BOOKING_TIMES ?? "13:30,14:00,14:30,15:00,15:30";
export const bookingTimes = [...new Set(configuredTimes.split(",").map(time => time.trim()))].sort();
if (bookingTimes.some(time => !/^([01]\d|2[0-3]):[0-5]\d$/.test(time))) {
  throw new Error("CLINIC_BOOKING_TIMES must contain comma-separated HH:MM values");
}

const clinicClock = new Intl.DateTimeFormat("en-GB", { timeZone: "Asia/Seoul", hour: "2-digit", minute: "2-digit", hourCycle: "h23" });
const calendar = parseCalendar(process.env.CLINIC_CALENDAR);
const dayOf = (date: Date) => new Date(date.getTime() + 9 * 3600_000).toISOString().slice(0, 10);
export const bookingDay = (doctorId: bigint, day: string) => resolveBookingDay(calendar, doctorId, day, bookingTimes);
const matchesSlot = (date: Date, times: string[]) =>
  !date.getUTCSeconds() && !date.getUTCMilliseconds() && times.includes(clinicClock.format(date));
export function validatePatientBookingTime(date: Date, doctorId: bigint) {
  if (date.getTime() <= Date.now() || !matchesSlot(date, bookingDay(doctorId, dayOf(date)).times)) {
    throw new ApiError(400, "Select an available future appointment time");
  }
}

// 예약 시각 30분 전부터 체크인할 수 있다. 너무 일찍 온 환자가 앞 순번을 받아 정시 환자를 밀어내지 않도록 한다.
export const CHECK_IN_OPENS_BEFORE_MS = 30 * 60 * 1000;

export const activeBooking = {
  status: "BOOKED",
  OR: [
    { queueEntry: null },
    { queueEntry: { status: { in: ["BOOKED", "CHECKED_IN", "DISAPPEARED", "IN_PROGRESS"] } } },
  ],
} satisfies Prisma.AppointmentWhereInput;

export async function lockAppointment(tx: Prisma.TransactionClient, id: bigint, patientId?: bigint) {
  const scope = patientId === undefined ? Prisma.empty : Prisma.sql`AND patient_id = ${patientId}`;
  const rows = await tx.$queryRaw<{ id: bigint }[]>`
    SELECT id FROM appointments WHERE id = ${id} ${scope} FOR UPDATE
  `;
  if (!rows.length) throw new ApiError(404, "Appointment not found");
}

// 예약 화면은 분 단위로 시간을 선택한다. 동일 의사 또는 환자의 동시 요청도 같은 순서로 잠근다.
export async function assertSlotAvailable(
  tx: Prisma.TransactionClient, doctorId: bigint, patientId: bigint, scheduledAt: Date, excludeId?: bigint,
) {
  // 예외 일정이 명시된 날에는 직원이 직접 등록해도 휴진·근무 제한을 적용한다.
  const day = bookingDay(doctorId, dayOf(scheduledAt));
  if (day.restricted && !matchesSlot(scheduledAt, day.times)) throw new ApiError(409, "Outside clinic or doctor schedule");
  await tx.$queryRaw`SELECT id FROM doctors WHERE id = ${doctorId} FOR NO KEY UPDATE`;
  await tx.$queryRaw`SELECT id FROM patients WHERE id = ${patientId} FOR NO KEY UPDATE`;
  const start = new Date(scheduledAt);
  start.setUTCSeconds(0, 0);
  const conflict = await tx.appointment.findFirst({
    where: {
      ...activeBooking,
      AND: { OR: [{ doctorId }, { patientId }] },
      scheduledAt: { gte: start, lt: new Date(start.getTime() + 60_000) },
      id: excludeId === undefined ? undefined : { not: excludeId },
    },
    select: { id: true },
  });
  if (conflict) throw new ApiError(409, "Appointment time is already booked");
}
