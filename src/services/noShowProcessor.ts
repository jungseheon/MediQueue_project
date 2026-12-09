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
 * - 진료 중으로 남은 환자: 진료 완료로 바꾸되 실제 종료 시각을 모르므로 completedAt은 비워 EWMA·모니터링에서 뺀다
 */
export async function closeStaleEntries(now = new Date()): Promise<number> {
  const { start: today } = getKstDayRange(now);
  return prisma.$transaction(async (tx) => {
    const waiting = await tx.queueEntry.findMany({
      where: { status: { in: ["CHECKED_IN", "DISAPPEARED"] }, checkedInAt: { lt: today } },
      select: { id: true, appointmentId: true },
    });
    if (waiting.length) {
      await tx.queueEntry.updateMany({
        where: { id: { in: waiting.map((entry) => entry.id) } },
        data: { status: "CANCELLED", calledAt: null },
      });
      await tx.appointment.updateMany({
        where: { id: { in: waiting.map((entry) => entry.appointmentId) } },
        data: { status: "CANCELLED" },
      });
    }
    const inProgress = await tx.queueEntry.updateMany({
      where: { status: "IN_PROGRESS", startedAt: { lt: today } },
      data: { status: "COMPLETED" },
    });
    return waiting.length + inProgress.count;
  });
}
