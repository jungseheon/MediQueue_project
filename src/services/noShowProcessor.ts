import { Prisma } from "@prisma/client";
import { prisma } from "../prisma";
import { broadcastDoctorQueue } from "./queueBroadcaster";

export const NO_SHOW_GRACE_PERIOD_MS = 5 * 60 * 1000;

export async function processNoShows(now = new Date(), scope: { id?: bigint; doctorId?: bigint; patientId?: bigint } = {}): Promise<number> {
  const cutoff = new Date(now.getTime() - NO_SHOW_GRACE_PERIOD_MS);

  const affected = await prisma.$queryRaw<{ doctorId: bigint }[]>`
    WITH candidates AS (
      SELECT appointments.id, appointments.doctor_id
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
    SELECT candidates.doctor_id AS "doctorId"
    FROM updated JOIN candidates ON candidates.id = updated.appointment_id
  `;

  const doctorIds = new Set(affected.map(({ doctorId }) => doctorId));
  await Promise.all([...doctorIds].map(doctorId => broadcastDoctorQueue(doctorId, { now })));
  return affected.length;
}
