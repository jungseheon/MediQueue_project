import { Router } from "express";
import { Prisma, QueueStatus, type Appointment, type QueueEntry } from "@prisma/client";
import { prisma } from "../prisma";
import { ApiError } from "../errors/apiError";
import { parseBody, parseDate, parseId, parseStatus } from "../utils/parsers";
import { processNoShows } from "../services/noShowProcessor";
import {
  ACTIVE_WAITING_STATUSES,
  estimateDoctorQueue,
  lockDoctorQueue,
  waitMinutesUntil,
} from "../services/queueEstimator";
import { getKstDayRange, isSameKstDay } from "../utils/time";
import { broadcastDoctorQueue } from "../services/queueBroadcaster";

const router = Router();

// 예약을 취소하거나 예약 정보(의사·환자·일시)를 바꿀 수 있는 대기 상태 (아직 체크인 전)
const NOT_CHECKED_IN_STATUSES: QueueStatus[] = ["BOOKED", "CANCELLED", "NO_SHOW"];

type AppointmentRecord = Appointment & {
  doctor: { id: bigint; displayName: string; department: string };
  patient: { id: bigint; displayName: string };
  queueEntry: QueueEntry | null;
};

const appointmentInclude = {
  doctor: true,
  patient: true,
  queueEntry: true,
} satisfies Prisma.AppointmentInclude;

function serializeAppointment(appointment: AppointmentRecord) {
  return {
    ...appointment,
    id: appointment.id.toString(),
    doctorId: appointment.doctorId.toString(),
    patientId: appointment.patientId.toString(),
    status: appointment.status.toLowerCase(),
    doctor: { ...appointment.doctor, id: appointment.doctor.id.toString() },
    patient: { ...appointment.patient, id: appointment.patient.id.toString() },
    queueEntry: appointment.queueEntry
      ? {
          ...appointment.queueEntry,
          id: appointment.queueEntry.id.toString(),
          appointmentId: appointment.queueEntry.appointmentId.toString(),
          status: appointment.queueEntry.status.toLowerCase(),
        }
      : null,
  };
}

// GET /api/appointments
router.get("/", async (req, res) => {
  await processNoShows();

  const where: Prisma.AppointmentWhereInput = {};
  if (req.query.doctorId !== undefined) {
    where.doctorId = parseId(req.query.doctorId, "doctorId");
  }
  if (req.query.patientId !== undefined) {
    where.patientId = parseId(req.query.patientId, "patientId");
  }
  if (req.query.status !== undefined) {
    where.status = parseStatus(req.query.status);
  }

  const appointments = await prisma.appointment.findMany({
    where,
    include: appointmentInclude,
    orderBy: { scheduledAt: "asc" },
  });

  res.json({ data: appointments.map(serializeAppointment) });
});

// GET /api/appointments/:id
router.get("/:id", async (req, res) => {
  const id = parseId(req.params.id, "id");
  await processNoShows();
  const appointment = await prisma.appointment.findUnique({
    where: { id },
    include: appointmentInclude,
  });

  if (!appointment) throw new ApiError(404, "Appointment not found");
  res.json({ data: serializeAppointment(appointment) });
});

// GET /api/appointments/:id/wait
// 환자 본인의 대기 정보만 돌려준다. 다른 환자의 대기 정보는 담지 않는다.
router.get("/:id/wait", async (req, res) => {
  const id = parseId(req.params.id, "id");
  const now = new Date();
  await processNoShows(now);

  const appointment = await prisma.appointment.findUnique({
    where: { id },
    include: { doctor: true, queueEntry: true },
  });
  if (!appointment) throw new ApiError(404, "Appointment not found");

  const entry = appointment.queueEntry;
  let waiting = null;

  // 대기 중(checked_in, disappeared)일 때만 순번과 예상 시간을 계산한다
  if (entry && ACTIVE_WAITING_STATUSES.includes(entry.status)) {
    const queue = await estimateDoctorQueue(appointment.doctorId, now);
    const index = queue.findIndex((item) => item.entry.id === entry.id);
    if (index >= 0) {
      const { estimate } = queue[index];
      waiting = {
        queuePosition: entry.queuePosition,
        peopleAhead: index,
        isCalled: entry.calledAt !== null,
        estimatedStartTime: estimate.estimatedStartTime,
        estimatedWaitMinutes: waitMinutesUntil(estimate.estimatedStartTime, now),
        delayMinutes: estimate.delayMinutes,
        isDelayed: estimate.isAlertTriggered,
      };
    }
  }

  res.json({
    data: {
      appointmentId: appointment.id.toString(),
      doctor: {
        id: appointment.doctor.id.toString(),
        displayName: appointment.doctor.displayName,
        department: appointment.doctor.department,
      },
      scheduledAt: appointment.scheduledAt,
      appointmentStatus: appointment.status.toLowerCase(),
      queueStatus: entry ? entry.status.toLowerCase() : null,
      generatedAt: now,
      waiting,
    },
  });
});

// POST /api/appointments
router.post("/", async (req, res) => {
  const body = parseBody(req.body);
  const doctorId = parseId(body.doctorId, "doctorId");
  const patientId = parseId(body.patientId, "patientId");
  const scheduledAt = parseDate(body.scheduledAt, "scheduledAt");

  if (scheduledAt.getTime() <= Date.now()) {
    throw new ApiError(400, "scheduledAt must be in the future");
  }

  const appointment = await prisma.appointment.create({
    data: {
      doctorId,
      patientId,
      scheduledAt,
    },
    include: appointmentInclude,
  });

  res.status(201).json({ data: serializeAppointment(appointment) });
});

// PATCH /api/appointments/:id
router.patch("/:id", async (req, res) => {
  const id = parseId(req.params.id, "id");
  const body = parseBody(req.body);
  const data: Prisma.AppointmentUncheckedUpdateInput = {};

  if (Object.hasOwn(body, "doctorId")) {
    data.doctorId = parseId(body.doctorId, "doctorId");
  }
  if (Object.hasOwn(body, "patientId")) {
    data.patientId = parseId(body.patientId, "patientId");
  }
  if (Object.hasOwn(body, "scheduledAt")) {
    const scheduledAt = parseDate(body.scheduledAt, "scheduledAt");
    if (scheduledAt.getTime() <= Date.now()) {
      throw new ApiError(400, "scheduledAt must be in the future");
    }
    data.scheduledAt = scheduledAt;
  }
  if (Object.hasOwn(body, "status")) {
    data.status = parseStatus(body.status);
  }
  if (Object.keys(data).length === 0) {
    throw new ApiError(400, "At least one appointment field is required");
  }

  const found = await prisma.appointment.findUnique({
    where: { id },
    select: { doctorId: true },
  });
  if (!found) throw new ApiError(404, "Appointment not found");

  const buildLockIds = (currentDoctorId: bigint) =>
    Array.from(
      new Set(
        typeof data.doctorId === "bigint"
          ? [currentDoctorId, data.doctorId]
          : [currentDoctorId],
      ),
    ).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));

  let lockDoctorIds = buildLockIds(found.doctorId);

  // 잠금 직전 doctorId가 바뀐 경우 새 의사 ID 집합으로 재잠금 후 재실행
  for (let attempt = 0; attempt < 3; attempt++) {
    const result = await prisma.$transaction(async (transaction) => {
      for (const doctorId of lockDoctorIds) {
        await lockDoctorQueue(transaction, doctorId);
      }

      const current = await transaction.appointment.findUnique({
        where: { id },
        include: { queueEntry: true },
      });
      if (!current) throw new ApiError(404, "Appointment not found");

      const requiredLockIds = buildLockIds(current.doctorId);
      const isLockSufficient = requiredLockIds.every((reqId) => lockDoctorIds.includes(reqId));
      if (!isLockSufficient) {
        return { needsRetry: true as const, nextLockDoctorIds: requiredLockIds };
      }

      if (data.status === "BOOKED" && current.status === "CANCELLED") {
        throw new ApiError(409, "A cancelled appointment cannot be reactivated");
      }

      const changesDetails =
        data.doctorId !== undefined || data.patientId !== undefined || data.scheduledAt !== undefined;
      if (changesDetails && current.status === "CANCELLED") {
        throw new ApiError(409, "A cancelled appointment cannot be modified");
      }
      // 체크인 이후(대기·진료 중·완료)에는 의사·환자·일시를 바꾸면 대기열이 어긋나므로 막는다
      if (
        (changesDetails || data.status === "CANCELLED") &&
        current.queueEntry &&
        !NOT_CHECKED_IN_STATUSES.includes(current.queueEntry.status)
      ) {
        throw new ApiError(
          409,
          data.status === "CANCELLED"
            ? "An appointment with an active queue entry cannot be cancelled"
            : "An appointment with an active queue entry cannot be modified",
        );
      }

      if (data.status === "CANCELLED" && current.queueEntry) {
        if (current.queueEntry.status !== "CANCELLED") {
          await transaction.queueEntry.update({
            where: { appointmentId: id },
            data: { status: "CANCELLED" },
          });
        }
      } else if (changesDetails && current.queueEntry?.status === "NO_SHOW") {
        // 노쇼된 예약을 다시 잡으면 대기표를 예약 상태로 되돌린다.
        // 새 예약 시각도 이미 지났다면 노쇼 처리기가 다시 no_show로 바꾼다.
        await transaction.queueEntry.update({
          where: { appointmentId: id },
          data: { status: "BOOKED", queuePosition: 0 },
        });
      }

      const updated = await transaction.appointment.update({
        where: { id },
        data,
        include: appointmentInclude,
      });

      return { needsRetry: false as const, updated };
    });

    if (result.needsRetry) {
      lockDoctorIds = result.nextLockDoctorIds;
      continue;
    }

    res.json({ data: serializeAppointment(result.updated) });
    return;
  }

  throw new ApiError(409, "Appointment was modified concurrently. Please retry");
});

// DELETE /api/appointments/:id
router.delete("/:id", async (req, res) => {
  const id = parseId(req.params.id, "id");

  const found = await prisma.appointment.findUnique({
    where: { id },
    select: { doctorId: true },
  });
  if (!found) throw new ApiError(404, "Appointment not found");

  let targetDoctorId = found.doctorId;

  for (let attempt = 0; attempt < 3; attempt++) {
    const result = await prisma.$transaction(async (transaction) => {
      await lockDoctorQueue(transaction, targetDoctorId);

      const current = await transaction.appointment.findUnique({
        where: { id },
        include: { queueEntry: true },
      });
      if (!current) throw new ApiError(404, "Appointment not found");

      if (current.doctorId !== targetDoctorId) {
        return { needsRetry: true as const, nextDoctorId: current.doctorId };
      }

      if (current.queueEntry) {
        if (!NOT_CHECKED_IN_STATUSES.includes(current.queueEntry.status)) {
          throw new ApiError(409, "An appointment with an active queue entry cannot be cancelled");
        }
        if (current.queueEntry.status !== "CANCELLED") {
          await transaction.queueEntry.update({
            where: { appointmentId: id },
            data: { status: "CANCELLED" },
          });
        }
      }

      const updated = await transaction.appointment.update({
        where: { id },
        data: { status: "CANCELLED" },
        include: appointmentInclude,
      });

      return { needsRetry: false as const, updated };
    });

    if (result.needsRetry) {
      targetDoctorId = result.nextDoctorId;
      continue;
    }

    res.json({ data: serializeAppointment(result.updated) });
    return;
  }

  throw new ApiError(409, "Appointment was modified concurrently. Please retry");
});

// POST /api/appointments/:id/check-in
router.post("/:id/check-in", async (req, res) => {
  const id = parseId(req.params.id, "id");
  const now = new Date();
  await processNoShows(now);

  const found = await prisma.appointment.findUnique({ where: { id } });
  if (!found) throw new ApiError(404, "Appointment not found");

  const result = await prisma.$transaction(async (tx) => {
    // 같은 의사에게 동시에 체크인해도 순번이 겹치지 않도록 잠금
    await lockDoctorQueue(tx, found.doctorId);

    // 1. 예약 정보 확인
    const appointment = await tx.appointment.findUnique({
      where: { id },
      include: appointmentInclude,
    });

    if (!appointment) {
      throw new ApiError(404, "Appointment not found");
    }

    if (appointment.status === "CANCELLED") {
      throw new ApiError(409, "Cannot check in a cancelled appointment");
    }
    if (appointment.doctorId !== found.doctorId) {
      throw new ApiError(409, "Appointment was modified during check-in. Please retry");
    }
    // 오늘(KST) 예약만 체크인할 수 있다. 다른 날 예약이 오늘 대기열에 들어가는 것을 막는다.
    if (!isSameKstDay(appointment.scheduledAt, now)) {
      throw new ApiError(409, "Only today's appointments can be checked in");
    }

    // 이미 체크인 진행 중이거나 완료된 경우 중복 체크인 방지
    if (appointment.queueEntry) {
      const activeStatuses: QueueStatus[] = ["CHECKED_IN", "IN_PROGRESS", "COMPLETED", "DISAPPEARED"];
      if (activeStatuses.includes(appointment.queueEntry.status)) {
        throw new ApiError(409, "Appointment is already checked in");
      }
      if (appointment.queueEntry.status === "CANCELLED" || appointment.queueEntry.status === "NO_SHOW") {
        throw new ApiError(
          409,
          `Cannot check in an appointment with status '${appointment.queueEntry.status.toLowerCase()}'`,
        );
      }
    }

    // 2. 당일(KST) 해당 의사의 최대 queuePosition 조회 후 +1 순번 부여 (1부터 시작)
    const { start: dayStart, end: dayEnd } = getKstDayRange(now);

    const maxEntry = await tx.queueEntry.findFirst({
      where: {
        appointment: { doctorId: appointment.doctorId },
        checkedInAt: {
          gte: dayStart,
          lt: dayEnd,
        },
      },
      orderBy: { queuePosition: "desc" },
    });

    const nextPosition = (maxEntry?.queuePosition ?? 0) + 1;

    // 3. QueueEntry 생성 또는 업데이트 (BOOKED 상태 엔트리가 있으면 갱신, 없으면 생성)
    let queueEntry: QueueEntry;
    if (appointment.queueEntry) {
      queueEntry = await tx.queueEntry.update({
        where: { appointmentId: id },
        data: {
          queuePosition: nextPosition,
          status: "CHECKED_IN",
          checkedInAt: now,
          calledAt: null,
        },
      });
    } else {
      queueEntry = await tx.queueEntry.create({
        data: {
          appointmentId: id,
          queuePosition: nextPosition,
          status: "CHECKED_IN",
          checkedInAt: now,
        },
      });
    }

    // 응답의 appointment에는 갱신 전 대기표가 들어 있으므로 queueEntry는 따로 반환한다
    const { queueEntry: _previousEntry, ...appointmentData } = serializeAppointment(appointment);
    return {
      queueEntry: {
        id: queueEntry.id.toString(),
        appointmentId: queueEntry.appointmentId.toString(),
        queuePosition: queueEntry.queuePosition,
        status: queueEntry.status.toLowerCase(),
        checkedInAt: queueEntry.checkedInAt,
      },
      appointment: appointmentData,
    };
  });

  // 체크인 후 남은 대기자의 예상 시간 재계산 및 SSE 브로드캐스트
  await broadcastDoctorQueue(found.doctorId, { now});

  res.status(200).json({ data: result });
});

export default router;
