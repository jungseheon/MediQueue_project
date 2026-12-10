import { Prisma, type QueueStatus } from "@prisma/client";
import { prisma } from "../prisma";
import { calculateQueueWaitTimes, type CalculatedResult } from "./calculator";
import { getKstDayRange } from "../utils/time";

// 대기열에 포함되는 활성 대기 상태들
export const ACTIVE_WAITING_STATUSES: QueueStatus[] = ["CHECKED_IN", "DISAPPEARED"];

// 의사별 알고리즘 설정(algorithm_configs)이 없을 때 쓰는 기본값. DB 컬럼 기본값과 같다.
export const DEFAULT_ALGORITHM_CONFIG = {
  firstVisitTime: 12, // 초진 기본시간(분)
  reVisitTime: 8, // 재진 기본시간(분)
  prepTime: 1, // 환자 간 준비시간(분)
  alpha: 0.3, // EWMA 갱신 비율
  sampleCount: 10,
  delayThreshold: 10, // 지연 알림 기준(분)
  reNotifyThreshold: 5,
  imminentCount: 2,
};

export type AlgorithmSettings = typeof DEFAULT_ALGORITHM_CONFIG;

type Db = Prisma.TransactionClient | typeof prisma;

/**
 * 같은 의사의 대기열을 바꾸는 요청(체크인, 상태 변경, 부재 처리 등)을 트랜잭션 안에서 직렬화한다.
 * doctors 행에 FOR NO KEY UPDATE 잠금을 걸어 같은 의사의 예약·대기열 변경을 순서대로 처리한다.
 */
export async function lockDoctorQueue(tx: Prisma.TransactionClient, doctorId: bigint) {
  await tx.$queryRaw`SELECT id FROM doctors WHERE id = ${doctorId} FOR NO KEY UPDATE`;
}

// 의사별 알고리즘 설정. 저장된 행이 없으면 기본값을 쓴다.
export async function getAlgorithmSettings(doctorId: bigint, db: Db = prisma): Promise<AlgorithmSettings> {
  const config = await db.algorithmConfig.findUnique({ where: { doctorId } });
  if (!config) return { ...DEFAULT_ALGORITHM_CONFIG };
  const { id: _id, doctorId: _doctorId, updatedAt: _updatedAt, ...settings } = config;
  return settings;
}

// 의사별 초진/재진 EWMA. 통계가 없으면 설정의 초진·재진 기본시간을 쓴다.
export async function getVisitDurations(
  doctorId: bigint,
  db: Db = prisma,
  defaultFirstVisit = DEFAULT_ALGORITHM_CONFIG.firstVisitTime,
  defaultFollowUp = DEFAULT_ALGORITHM_CONFIG.reVisitTime,
) {
  const serviceStats = await db.serviceTimeStat.findMany({
    where: { doctorId, serviceType: { in: ["FIRST_VISIT", "FOLLOW_UP"] } },
  });
  return {
    firstVisitTime: Number(
      serviceStats.find((stat) => stat.serviceType === "FIRST_VISIT")?.ewmaMinutes ??
        defaultFirstVisit,
    ),
    revisitTime: Number(
      serviceStats.find((stat) => stat.serviceType === "FOLLOW_UP")?.ewmaMinutes ??
        defaultFollowUp,
    ),
  };
}

/**
 * 환자 목록의 초진(true) / 재진(false) 여부를 일괄 조회합니다.
 * 해당 의사에게 과거 'COMPLETED' 상태의 진료를 받은 이력이 있으면 재진(false), 없으면 초진(true)으로 판별합니다.
 */
export async function getFirstVisitMap(
  patientIds: bigint[],
  doctorId: bigint,
  excludeAppointmentId?: bigint,
  db: Db = prisma,
): Promise<Map<string, boolean>> {
  const uniquePatientIds = Array.from(new Set(patientIds));
  if (uniquePatientIds.length === 0) return new Map();

  const completedAppointments = await db.appointment.findMany({
    where: {
      doctorId,
      patientId: { in: uniquePatientIds },
      id: excludeAppointmentId ? { not: excludeAppointmentId } : undefined,
      queueEntry: {
        status: "COMPLETED",
      },
    },
    select: { patientId: true },
    distinct: ["patientId"],
  });

  const revisitSet = new Set(completedAppointments.map((a) => a.patientId.toString()));
  const map = new Map<string, boolean>();

  for (const pid of uniquePatientIds) {
    const pidStr = pid.toString();
    map.set(pidStr, !revisitSet.has(pidStr));
  }

  return map;
}

/**
 * 의사의 당일 현재 대기열(checked_in, disappeared)과 각 환자의 예상 시작·지연 시간을 계산한다.
 * 이전 날짜의 잔여 대기 항목은 당일 대기열 계산에서 제외한다.
 */
export async function estimateDoctorQueue(doctorId: bigint, now = new Date()) {
  const settings = await getAlgorithmSettings(doctorId);
  const { start, end } = getKstDayRange(now);

  const [entries, inProgress, { firstVisitTime, revisitTime }] = await Promise.all([
    prisma.queueEntry.findMany({
      where: {
        status: { in: ACTIVE_WAITING_STATUSES },
        checkedInAt: { gte: start, lt: end },
        appointment: { doctorId },
      },
      include: { appointment: true },
      orderBy: [{ queuePosition: "asc" }, { checkedInAt: "asc" }],
    }),
    prisma.queueEntry.findFirst({
      where: {
        status: "IN_PROGRESS",
        startedAt: { gte: start, lt: end },
        appointment: { doctorId },
      },
      include: { appointment: true },
      orderBy: { startedAt: "desc" },
    }),
    getVisitDurations(doctorId, prisma, settings.firstVisitTime, settings.reVisitTime),
  ]);

  const patientIds = entries.map((entry) => entry.appointment.patientId);
  if (inProgress) patientIds.push(inProgress.appointment.patientId);
  const firstVisitMap = await getFirstVisitMap(patientIds, doctorId);
  const isFirstVisit = (appointment: {visitType: string | null; patientId: bigint}) =>
    appointment.visitType === "first_visit" || (appointment.visitType !== "follow_up" && (firstVisitMap.get(appointment.patientId.toString()) ?? false));

  let previousFinish = now;
  if (inProgress?.startedAt) {
    const expectedMinutes = isFirstVisit(inProgress.appointment)
      ? firstVisitTime
      : revisitTime;
    previousFinish = new Date(
      // 대기 환자와 같이 진료 후 환자 교체 준비시간까지 더한다
      Math.max(now.getTime(), inProgress.startedAt.getTime() + (expectedMinutes + settings.prepTime) * 60_000),
    );
  }

  const estimates: CalculatedResult[] = calculateQueueWaitTimes(
    entries.map((entry) => ({
      ticketId: Number(entry.id),
      appointmentTime: entry.appointment.scheduledAt,
      isFirstVisit: isFirstVisit(entry.appointment),
      isAbsent: entry.status === "DISAPPEARED",
    })),
    (firstVisitTime + revisitTime) / 2,
    previousFinish,
    settings.delayThreshold,
    firstVisitTime,
    revisitTime,
    settings.prepTime,
    settings,
  );

  return entries.map((entry, index) => ({
    entry,
    isFirstVisit: isFirstVisit(entry.appointment),
    estimate: estimates[index],
  }));
}

/**
 * 의사의 최근 완료 진료 중 초진(또는 재진)만 골라, 오래된 것부터 진료시간(분)을 최대 limit개 돌려준다.
 * 환자가 이 의사에게 처음 완료한 진료가 초진이다. 시작과 완료 날짜(KST)가 다른 진료는 실제 진료시간이 아니므로 뺀다.
 */
export async function recentVisitMinutes(db: Db, doctorId: bigint, isFirstVisit: boolean, limit: number) {
  const rows = await db.$queryRaw<{ minutes: number }[]>`
    WITH visits AS (
      SELECT entries.started_at, entries.completed_at,
        CASE appointments.visit_type WHEN 'first_visit' THEN true WHEN 'follow_up' THEN false ELSE
          ROW_NUMBER() OVER (PARTITION BY appointments.patient_id ORDER BY entries.completed_at, entries.id) = 1 END AS first_visit
      FROM queue_entries AS entries
      JOIN appointments ON appointments.id = entries.appointment_id
      WHERE appointments.doctor_id = ${doctorId}
        AND entries.status = 'completed'::"QueueStatus"
        AND entries.started_at IS NOT NULL AND entries.completed_at IS NOT NULL
    ), recent AS (
      SELECT started_at, completed_at FROM visits
      WHERE first_visit = ${isFirstVisit}
        AND (started_at AT TIME ZONE 'Asia/Seoul')::date = (completed_at AT TIME ZONE 'Asia/Seoul')::date
      ORDER BY completed_at DESC
      LIMIT ${limit}
    )
    SELECT GREATEST(1, ROUND(EXTRACT(EPOCH FROM completed_at - started_at) / 60))::int AS minutes
    FROM recent ORDER BY completed_at
  `;
  return rows.map((row) => row.minutes);
}

// 예상 시작 시각까지 남은 분 (이미 지났으면 0)
export function waitMinutesUntil(estimatedStartTime: Date, now: Date): number {
  return Math.max(0, Math.ceil((estimatedStartTime.getTime() - now.getTime()) / 60_000));
}
