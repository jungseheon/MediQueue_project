import { Prisma } from "@prisma/client";
import { prisma } from "../prisma";
import { broadcastDoctorQueue } from "./queueBroadcaster";
import { getKstDayRange } from "../utils/time";
import { signalAppointment } from "./sseService";

export const NO_SHOW_GRACE_PERIOD_MS = 5 * 60 * 1000;

export async function processNoShows(now = new Date(), scope: { id?: bigint; doctorId?: bigint; patientId?: bigint } = {}): Promise<number> {
  const cutoff = new Date(now.getTime() - NO_SHOW_GRACE_PERIOD_MS);

  const affected = await prisma.$queryRaw<{ doctorId: bigint; patientId: bigint; id: bigint }[]>`
    WITH candidates AS (
      SELECT appointments.id, appointments.doctor_id, appointments.patient_id
      FROM "appointments" AS appointments
      LEFT JOIN "queue_entries" AS entries
        ON entries.appointment_id = appointments.id
      WHERE appointments.status = 'booked'::"AppointmentStatus"
        ${scope.id === undefined ? Prisma.empty : Prisma.sql`AND appointments.id = ${scope.id}`}
        ${scope.patientId === undefined ? Prisma.empty : Prisma.sql`AND appointments.patient_id = ${scope.patientId}`}
        ${scope.doctorId === undefined ? Prisma.empty : Prisma.sql`AND appointments.doctor_id = ${scope.doctorId}`}
        AND appointments.scheduled_at <= ${cutoff}
        AND (entries.id IS NULL OR entries.status = 'booked'::"QueueStatus")
      FOR UPDATE OF appointments SKIP LOCKED
    ), updated AS (
      INSERT INTO "queue_entries" ("appointment_id", "queue_position", "status")
      SELECT id, 0, 'no_show'::"QueueStatus"
      FROM candidates
      ON CONFLICT ("appointment_id") DO UPDATE
        SET "status" = EXCLUDED."status", "queue_position" = EXCLUDED."queue_position"
        WHERE "queue_entries"."status" = 'booked'::"QueueStatus"
      RETURNING appointment_id
    )
    SELECT candidates.doctor_id AS "doctorId", candidates.patient_id AS "patientId", candidates.id
    FROM updated JOIN candidates ON candidates.id = updated.appointment_id
  `;

  const doctorIds = new Set(affected.map(({ doctorId }) => doctorId));
  for (const a of affected) signalAppointment(a.patientId, a.id);
  await Promise.all([...doctorIds].map(doctorId => broadcastDoctorQueue(doctorId, { now })));
  return affected.length;
}

/**
 * 날이 바뀌었는데 정리되지 않은 지난날 대기표를 닫는다 (서버 주기 작업).
 * - 대기·부재 상태로 남은 환자: 접수와 예약을 취소 (병원 화면의 '접수 취소'와 같은 결과)
 * - 진료 중인 환자는 직원이 종료를 확인할 때까지 유지한다.
 */
export async function closeStaleEntries(now = new Date()): Promise<number> {
  const { start: today } = getKstDayRange(now);
  const affected = await prisma.$transaction(async (tx) => {
    // 일반 요청과 동일하게 예약을 먼저 잠근다. 경합 중인 예약은 다음 주기에 정리한다.
    const waiting = await tx.$queryRaw<{id: bigint; appointmentId: bigint; patientId: bigint}[]>`
      SELECT q.id, a.id AS "appointmentId", a.patient_id AS "patientId" FROM appointments a
      JOIN queue_entries q ON q.appointment_id = a.id
      WHERE q.status IN ('checked_in', 'disappeared') AND q.checked_in_at < ${today}
      FOR UPDATE OF a SKIP LOCKED`;
    if (waiting.length) {
      const cancelled = await tx.queueEntry.updateManyAndReturn({
        where: { id: { in: waiting.map((entry) => entry.id) }, status: { in: ["CHECKED_IN", "DISAPPEARED"] }, checkedInAt: { lt: today } },
        data: { status: "CANCELLED", calledAt: null },
        select: { appointmentId: true },
      });
      await tx.appointment.updateMany({
        where: { id: { in: cancelled.map((entry) => entry.appointmentId) } },
        data: { status: "CANCELLED" },
      });
      const ids = new Set(cancelled.map(row => row.appointmentId));
      return waiting.filter(row => ids.has(row.appointmentId));
    }
    return [];
  });
  for (const row of affected) signalAppointment(row.patientId, row.appointmentId);
  return affected.length;
}
