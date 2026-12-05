import { lockAppointment } from "../services/booking";
import { getKstDayRange, isSameKstDay } from "../utils/time";
import { Router } from "express";
import type { Prisma, QueueStatus } from "@prisma/client";
import { prisma } from "../prisma";
import { calculateEWMA } from "../services/calculator";
import {
  ACTIVE_WAITING_STATUSES,
  estimateDoctorQueue,
  getAlgorithmSettings,
  getFirstVisitMap,
  lockDoctorQueue,
  waitMinutesUntil,
} from "../services/queueEstimator";
import { ApiError } from "../errors/apiError";
import { parseBody, parseId, parseIntInRange, parseQueueStatus } from "../utils/parsers";
import { sseService } from "../services/sseService";
import { broadcastDoctorQueue } from "../services/queueBroadcaster";

const router = Router();

// 상태 변경 API로 허용되는 상태 전이 규칙
// (체크인, 부재, 복귀, 취소, 노쇼는 각각 전용 API 또는 예약 취소/노쇼 프로세스로만 처리)
const ALLOWED_STATUS_TRANSITIONS: Record<"IN_PROGRESS" | "COMPLETED" | "CANCELLED", QueueStatus[]> = {
  IN_PROGRESS: ["CHECKED_IN", "DISAPPEARED"],
  COMPLETED: ["IN_PROGRESS"],
  CANCELLED: ["CHECKED_IN", "DISAPPEARED"],
};

// GET /api/doctors/:doctorId/queue
router.get("/doctors/:doctorId/queue", async (req, res) => {
  const doctorId = parseId(req.params.doctorId, "doctorId");

  const doctor = await prisma.doctor.findUnique({ where: { id: doctorId } });
  if (!doctor) throw new ApiError(404, "Doctor not found");

  const now = new Date();
  const queue = await estimateDoctorQueue(doctorId, now);

  res.json({
    data: {
      doctor: {
        id: doctor.id.toString(),
        displayName: doctor.displayName,
        department: doctor.department,
      },
      generatedAt: now,
      queue: queue.map(({ entry, isFirstVisit, estimate }) => ({
        id: entry.id.toString(),
        appointmentId: entry.appointmentId.toString(),
        patientId: entry.appointment.patientId.toString(),
        queuePosition: entry.queuePosition,
        status: entry.status.toLowerCase(),
        isFirstVisit,
        calledAt: entry.calledAt,
        scheduledAt: entry.appointment.scheduledAt,
        estimatedStartTime: estimate.estimatedStartTime,
        estimatedWaitMinutes: waitMinutesUntil(estimate.estimatedStartTime, now),
        delayMinutes: estimate.delayMinutes,
      })),
    },
  });
});

// GET /api/doctors/:doctorId/stream (실시간 대기열 SSE 구독)
router.get("/doctors/:doctorId/stream", async (req, res) => {
  const id = parseId(req.params.doctorId, "doctorId");
  if (!await prisma.doctor.findUnique({ where: { id }, select: { id: true } })) throw new ApiError(404, "Doctor not found");
  if (res.destroyed || res.writableEnded) return;
  const doctorId = id.toString();

  res.setHeader("Content-Type", "text/event-stream");
  res.setHeader("X-Accel-Buffering", "no");
  res.setHeader("Connection", "keep-alive");
  res.flushHeaders?.();

  const cleanup = () => {
    sseService.removeClient(doctorId, res);
  };

  res.on("close", cleanup);
  res.on("error", cleanup);

  res.write(`data: ${JSON.stringify({ type: "CONNECTED", doctorId })}\n\n`);
  sseService.addClient(doctorId, res);
});

// PATCH /api/queue-entries/:id/status
router.patch("/queue-entries/:id/status", async (req, res) => {
  const queueEntryId = parseId(req.params.id, "id");
  const body = parseBody(req.body);
  const status = parseQueueStatus(body.status);

  if (status !== "IN_PROGRESS" && status !== "COMPLETED") {
    throw new ApiError(409, "Use the dedicated appointment or queue action for this status");
  }
  res.json({ data: await updateQueueStatus(queueEntryId, status) });
});

router.post("/queue-entries/:id/cancel", async (req, res) => {
  const queueEntryId = parseId(req.params.id, "id");
  res.json({ data: await updateQueueStatus(queueEntryId, "CANCELLED") });
});

async function updateQueueStatus(queueEntryId: bigint, status: keyof typeof ALLOWED_STATUS_TRANSITIONS) {
  const now = new Date();

  const found = await prisma.queueEntry.findUnique({
    where: { id: queueEntryId },
    include: { appointment: true },
  });
  if (!found) throw new ApiError(404, "Queue entry not found");

  const doctorId = found.appointment.doctorId;

  const { updatedEntry, newEWMA } = await prisma.$transaction(async (tx) => {
    await lockAppointment(tx, found.appointmentId);
    await lockDoctorQueue(tx, doctorId);

    // 잠금을 잡은 뒤 다시 읽어 동시에 들어온 요청과 겹치지 않게 한다
    const targetEntry = await tx.queueEntry.findUnique({
      where: { id: queueEntryId },
      include: { appointment: true },
    });
    if (!targetEntry) throw new ApiError(404, "Queue entry not found");

    if (targetEntry.appointment.doctorId !== doctorId) throw new ApiError(409, "Appointment has changed. Please retry");
    if (!ALLOWED_STATUS_TRANSITIONS[status].includes(targetEntry.status)) {
      throw new ApiError(
        409,
        `Cannot change status from '${targetEntry.status.toLowerCase()}' to '${status.toLowerCase()}'`,
      );
    }

    if (status === "IN_PROGRESS") {
      if (targetEntry.status === "DISAPPEARED" && !targetEntry.calledAt) {
        throw new ApiError(409, "The absent patient must return or be called again before starting a visit");
      }
      if (!targetEntry.checkedInAt || !isSameKstDay(targetEntry.checkedInAt, now)) {
        throw new ApiError(409, "Only today's waiting entries can start a visit");
      }
      // 전날 완료 처리하지 못한 진료 중 환자가 오늘 진료를 막지 않도록 당일(KST) 시작분만 본다
      const { start, end } = getKstDayRange(now);
      const otherInProgress = await tx.queueEntry.findFirst({
        where: {
          status: "IN_PROGRESS",
          startedAt: { gte: start, lt: end },
          appointment: { doctorId },
          id: { not: queueEntryId },
        },
      });
      if (otherInProgress) {
        throw new ApiError(409, "Another patient is already in progress for this doctor");
      }
    }

    const updateData: Prisma.QueueEntryUpdateInput = { status };
    if (status === "CANCELLED") {
      await tx.appointment.update({ where: { id: targetEntry.appointmentId }, data: { status: "CANCELLED" } });
      updateData.calledAt = null;
    } else if (status === "IN_PROGRESS") {
      updateData.startedAt = now;
    } else if (status === "COMPLETED") {
      updateData.completedAt = now;
    }

    const updated = await tx.queueEntry.update({
      where: { id: queueEntryId },
      data: updateData,
    });

    // 진료 완료 시 실제 진료시간(진료 시작 ~ 완료)으로 초진/재진 EWMA 갱신
    let ewma: number | null = null;
    // 다른 날 시작한 진료는 실제 진료시간이 아니므로(완료를 늦게 누른 경우) EWMA에 반영하지 않는다
    if (status === "COMPLETED" && targetEntry.startedAt && isSameKstDay(targetEntry.startedAt, now)) {
      const patientId = targetEntry.appointment.patientId;
      const isFirstVisit =
        (await getFirstVisitMap([patientId], doctorId, targetEntry.appointmentId, tx)).get(
          patientId.toString(),
        ) ?? false;
      const serviceType = isFirstVisit ? "FIRST_VISIT" : "FOLLOW_UP";

      const actualDurationMinutes = Math.max(
        1,
        Math.round((now.getTime() - targetEntry.startedAt.getTime()) / (1000 * 60)),
      );

      // 통계가 없으면 설정의 초진·재진 기본시간에서 시작한다 (대기열 예상시간 계산과 같은 기준)
      const settings = await getAlgorithmSettings(doctorId, tx);
      const stat = await tx.serviceTimeStat.findUnique({
        where: { doctorId_serviceType: { doctorId, serviceType } },
      });
      const currentEWMA = stat
        ? Number(stat.ewmaMinutes)
        : isFirstVisit
          ? settings.firstVisitTime
          : settings.reVisitTime;

      ewma = calculateEWMA(currentEWMA, actualDurationMinutes, settings.alpha);

      await tx.serviceTimeStat.upsert({
        where: { doctorId_serviceType: { doctorId, serviceType } },
        update: {
          ewmaMinutes: ewma,
          sampleCount: { increment: 1 },
        },
        create: {
          doctorId,
          serviceType,
          ewmaMinutes: ewma,
          sampleCount: 1,
        },
      });
    }

    return { updatedEntry: updated, newEWMA: ewma };
  });

  // 상태 변경 시 남은 대기자(CHECKED_IN, DISAPPEARED)의 예상 시간 재계산 및 SSE 전송
  const recalculatedQueue = await broadcastDoctorQueue(doctorId, {
    updatedEWMA: newEWMA,
    now,
  });

  return {
    updatedEntry: {
      ...updatedEntry,
      id: updatedEntry.id.toString(),
      appointmentId: updatedEntry.appointmentId.toString(),
      status: updatedEntry.status.toLowerCase(),
    },
    updatedEWMA: newEWMA,
    recalculatedQueue,
  };
}

// POST /api/queue-entries/:id/call (환자 진료실 호출)
router.post("/queue-entries/:id/call", async (req, res) => {
  const queueEntryId = parseId(req.params.id, "id");

  const found = await prisma.queueEntry.findUnique({
    where: { id: queueEntryId },
    select: { appointmentId: true, appointment: { select: { doctorId: true } } },
  });
  if (!found) throw new ApiError(404, "Queue entry not found");

  const updatedEntry = await prisma.$transaction(async tx => {
    await lockAppointment(tx, found.appointmentId);
    await lockDoctorQueue(tx, found.appointment.doctorId);
    const now = new Date();
    const { start, end } = getKstDayRange(now);
    const changed = await tx.queueEntry.updateMany({
      where: {
        id: queueEntryId, appointment: { doctorId: found.appointment.doctorId },
        status: { in: ACTIVE_WAITING_STATUSES },
        checkedInAt: { gte: start, lt: end },
        calledAt: null,
      },
      data: { calledAt: now },
    });
    if (!changed.count) throw new ApiError(409, "Only today's waiting patients who have not been called can be called");
    return tx.queueEntry.findUniqueOrThrow({
      where: { id: queueEntryId },
      include: { appointment: { include: { doctor: true, patient: true } } },
    });
  });

  const patientName = updatedEntry.appointment.patient.displayName;
  const department = updatedEntry.appointment.doctor.department;
  const doctorName = updatedEntry.appointment.doctor.displayName;
  const callMessage = `${patientName}님, ${department} (${doctorName} 의사실)로 들어오세요.`;

  // SSE 브로드캐스트: 환자 호출 이벤트 전송
  sseService.broadcastQueueUpdate(updatedEntry.appointment.doctorId.toString(), {
    type: "PATIENT_CALLED",
    queueEntry: {
      id: updatedEntry.id.toString(),
      appointmentId: updatedEntry.appointmentId.toString(),
      queuePosition: updatedEntry.queuePosition,
      status: updatedEntry.status.toLowerCase(),
    },
    callMessage,
  });

  res.json({
    data: {
      queueEntry: {
        id: updatedEntry.id.toString(),
        appointmentId: updatedEntry.appointmentId.toString(),
        queuePosition: updatedEntry.queuePosition,
        status: updatedEntry.status.toLowerCase(),
      },
      callMessage,
    },
  });
});

// POST /api/queue-entries/:id/disappear (호출 후 부재중 -> 'disappeared' 상태 변경 및 순번 1~2칸 뒤로 연기)
router.post("/queue-entries/:id/disappear", async (req, res) => {
  const queueEntryId = parseId(req.params.id, "id");
  const body = req.body === undefined ? {} : parseBody(req.body);
  const delayPositions =
    body.delayPositions === undefined
      ? 2 // 기본 2칸 미룸
      : parseIntInRange(body.delayPositions, "delayPositions", 1, 10);

  const found = await prisma.queueEntry.findUnique({
    where: { id: queueEntryId },
    include: {
      appointment: {
        include: { patient: true },
      },
    },
  });

  if (!found) throw new ApiError(404, "Queue entry not found");

  const doctorId = found.appointment.doctorId;
  const patientName = found.appointment.patient.displayName;

  const result = await prisma.$transaction(async (tx) => {
    await lockAppointment(tx, found.appointmentId);
    await lockDoctorQueue(tx, doctorId);

    const targetEntry = await tx.queueEntry.findUnique({
      where: { id: queueEntryId, appointment: { doctorId, patientId: found.appointment.patientId } },
    });
    if (!targetEntry) throw new ApiError(404, "Queue entry not found");

    if (
      (targetEntry.status !== "CHECKED_IN" && targetEntry.status !== "DISAPPEARED") ||
      !targetEntry.calledAt
    ) {
      throw new ApiError(
        409,
        `Cannot mark as disappeared for entry with status '${targetEntry.status.toLowerCase()}'. The patient must have been called.`,
      );
    }

    if (!targetEntry.checkedInAt || !isSameKstDay(targetEntry.checkedInAt, new Date())) {
      throw new ApiError(409, "Queue entry belongs to a previous day");
    }
    const { start, end } = getKstDayRange(targetEntry.checkedInAt);
    const newDisappearCount = targetEntry.disappearCount + 1;

    // 부재 2회 초과 시 no_show로 전환
    if (newDisappearCount > 2) {
      const updated = await tx.queueEntry.update({
        where: { id: queueEntryId },
        data: { status: "NO_SHOW", calledAt: null, disappearCount: newDisappearCount },
      });

      return {
        message: `${patientName} 환자가 부재 ${newDisappearCount}회로 'no_show' 처리되었습니다.`,
        updatedEntry: {
          id: updated.id.toString(),
          appointmentId: updated.appointmentId.toString(),
          queuePosition: updated.queuePosition,
          status: updated.status.toLowerCase(),
          disappearCount: updated.disappearCount,
        },
      };
    }

    // 현재 환자 바로 뒤에 대기 중인 환자들 (최대 delayPositions명, 순서대로)
    const subsequentEntries = await tx.queueEntry.findMany({
      where: {
        appointment: { doctorId },
        status: { in: ACTIVE_WAITING_STATUSES },
        checkedInAt: { gte: start, lt: end },
        queuePosition: { gt: targetEntry.queuePosition },
      },
      orderBy: { queuePosition: "asc" },
      take: delayPositions,
    });

    if (subsequentEntries.length === 0) {
      // 뒤에 대기 환자가 없으면 순번 유지, 상태만 DISAPPEARED로 변경
      const updated = await tx.queueEntry.update({
        where: { id: queueEntryId },
        data: { status: "DISAPPEARED", calledAt: null, disappearCount: newDisappearCount },
      });

      return {
        message: `${patientName} 환자가 부재중으로 'disappeared'(자리비움) 처리되었습니다 (${newDisappearCount}/2회). 대기열의 마지막 순번이므로 순번(${targetEntry.queuePosition}번)은 유지됩니다.`,
        updatedEntry: {
          id: updated.id.toString(),
          appointmentId: updated.appointmentId.toString(),
          queuePosition: updated.queuePosition,
          status: updated.status.toLowerCase(),
          disappearCount: updated.disappearCount,
        },
      };
    }

    // 순번을 한 칸씩 돌린다: 뒤 환자들은 각각 바로 앞 사람의 순번을 받고,
    // 대상 환자는 마지막으로 앞지른 환자의 순번을 받는다. (순번이 연속되지 않아도 정확함)
    const positions = [
      targetEntry.queuePosition,
      ...subsequentEntries.map((entry) => entry.queuePosition),
    ];
    for (const [index, entry] of subsequentEntries.entries()) {
      await tx.queueEntry.update({
        where: { id: entry.id },
        data: { queuePosition: positions[index] },
      });
    }

    const actualShift = subsequentEntries.length;
    const targetNewPosition = positions[positions.length - 1];
    const updated = await tx.queueEntry.update({
      where: { id: queueEntryId },
      data: {
        queuePosition: targetNewPosition,
        status: "DISAPPEARED",
        calledAt: null,
        disappearCount: newDisappearCount,
      },
    });

    return {
      message: `${patientName} 환자가 호출 시 부재중으로 'disappeared'(자리비움) 처리되었으며 (${newDisappearCount}/2회), 순번이 ${actualShift}칸 뒤로 연기되었습니다. (기존: ${targetEntry.queuePosition}번 -> 변경: ${targetNewPosition}번)`,
      updatedEntry: {
        id: updated.id.toString(),
        appointmentId: updated.appointmentId.toString(),
        queuePosition: updated.queuePosition,
        status: updated.status.toLowerCase(),
        disappearCount: updated.disappearCount,
      },
    };
  });

  // 대기 시간 실시간 재계산 - 자리비움 처리로 인해 순번이 바뀌었으므로 대기열 전체 재계산
  const recalculatedQueue = await broadcastDoctorQueue(doctorId);

  res.json({
    data: {
      ...result,
      recalculatedQueue,
    },
  });
});

// POST /api/queue-entries/:id/return (자리비움 'disappeared' 환자가 대기실로 돌아왔을 때 'checked_in' 복귀)
router.post("/queue-entries/:id/return", async (req, res) => {
  const queueEntryId = parseId(req.params.id, "id");

  const found = await prisma.queueEntry.findUnique({
    where: { id: queueEntryId },
    include: {
      appointment: {
        include: { patient: true },
      },
    },
  });

  if (!found) throw new ApiError(404, "Queue entry not found");

  const doctorId = found.appointment.doctorId;
  const patientName = found.appointment.patient.displayName;

  const updated = await prisma.$transaction(async (tx) => {
    await lockAppointment(tx, found.appointmentId);
    await lockDoctorQueue(tx, doctorId);

    const targetEntry = await tx.queueEntry.findUnique({
      where: { id: queueEntryId, appointment: { doctorId, patientId: found.appointment.patientId } },
    });
    if (!targetEntry) throw new ApiError(404, "Queue entry not found");

    if (!targetEntry.checkedInAt || !isSameKstDay(targetEntry.checkedInAt, new Date())) throw new ApiError(409, "Queue entry belongs to a previous day");
    if (targetEntry.status !== "DISAPPEARED") {
      throw new ApiError(
        409,
        `Patient status is '${targetEntry.status.toLowerCase()}'. Return can only be processed for 'disappeared' status.`,
      );
    }

    return tx.queueEntry.update({
      where: { id: queueEntryId },
      data: { status: "CHECKED_IN", calledAt: null },
    });
  });

  await broadcastDoctorQueue(doctorId);

  res.json({
    data: {
      message: `${patientName} 환자가 복귀하여 대기 상태(checked_in)로 전환되었습니다. (현재 순번: ${updated.queuePosition}번)`,
      updatedEntry: {
        id: updated.id.toString(),
        appointmentId: updated.appointmentId.toString(),
        queuePosition: updated.queuePosition,
        status: updated.status.toLowerCase(),
      },
    },
  });
});

export default router;
