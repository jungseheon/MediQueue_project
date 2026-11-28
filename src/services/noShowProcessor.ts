import { prisma } from "../prisma";
import { broadcastDoctorQueue } from "./queueBroadcaster";
import { lockDoctorQueue } from "./queueEstimator";

const NO_SHOW_GRACE_PERIOD_MS = 5 * 60 * 1000;

export async function processNoShows(now = new Date()): Promise<number> {
  const cutoff = new Date(now.getTime() - NO_SHOW_GRACE_PERIOD_MS);

  // 노쇼 후보 예약의 의사 목록을 미리 조회해 잠금 대상 확보
  const candidateDoctors = await prisma.appointment.findMany({
    where: {
      status: "BOOKED",
      scheduledAt: { lte: cutoff },
      OR: [{ queueEntry: null }, { queueEntry: { status: "BOOKED" } }],
    },
    select: { doctorId: true },
    distinct: ["doctorId"],
    orderBy: { doctorId: "asc" },
  });

  if (candidateDoctors.length === 0) {
    return 0;
  }

  const lockedDoctorIds = candidateDoctors.map((row) => row.doctorId);

  const { affectedCount, affectedDoctorIds } = await prisma.$transaction(async (tx) => {
    // 체크인·취소 트랜잭션과 충돌하지 않도록 의사 ID 오름차순으로 잠금 획득
    for (const doctorId of lockedDoctorIds) {
      await lockDoctorQueue(tx, doctorId);
    }

    // 실제로 잠금을 획득한 의사(lockedDoctorIds) 소속 예약만 NO_SHOW 전환
    const affectedRows = await tx.$queryRaw<Array<{ appointment_id: bigint }>>`
      INSERT INTO "queue_entries" ("appointment_id", "queue_position", "status")
      SELECT appointments.id, 0, 'no_show'::"QueueStatus"
      FROM "appointments" AS appointments
      LEFT JOIN "queue_entries" AS entries
        ON entries.appointment_id = appointments.id
      WHERE appointments.status = 'booked'::"AppointmentStatus"
        AND appointments.doctor_id = ANY(${lockedDoctorIds}::bigint[])
        AND appointments.scheduled_at <= ${cutoff}
        AND (entries.id IS NULL OR entries.status = 'booked'::"QueueStatus")
      ON CONFLICT ("appointment_id") DO UPDATE
        SET "status" = EXCLUDED."status", "queue_position" = EXCLUDED."queue_position"
        WHERE "queue_entries"."status" = 'booked'::"QueueStatus"
      RETURNING "appointment_id"
    `;

    if (affectedRows.length === 0) {
      return { affectedCount: 0, affectedDoctorIds: [] as bigint[] };
    }

    const affectedAppointments = await tx.appointment.findMany({
      where: {
        id: { in: affectedRows.map((row) => row.appointment_id) },
      },
      select: { doctorId: true },
      distinct: ["doctorId"],
    });

    return {
      affectedCount: affectedRows.length,
      affectedDoctorIds: affectedAppointments.map((row) => row.doctorId),
    };
  });

  if (affectedDoctorIds.length > 0) {
    await Promise.all(
      affectedDoctorIds.map((doctorId) => broadcastDoctorQueue(doctorId, { now })),
    );
  }

  return affectedCount;
}