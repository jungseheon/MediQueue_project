import { patientScope, protectedMode, staffOnly } from "../middleware/access";
import { patientChannel, signalAppointment, sseService } from "../services/sseService";
import { assertSlotAvailable, CHECK_IN_OPENS_BEFORE_MS, lockAppointment, validatePatientBookingTime } from "../services/booking";
import { Router } from "express";
import { Prisma, QueueStatus, type Appointment, type QueueEntry } from "@prisma/client";
import { prisma } from "../prisma";
import { ApiError } from "../errors/apiError";
import { parseBody, parseDate, parseId, parseStatus, parseVisitType } from "../utils/parsers";
import { NO_SHOW_GRACE_PERIOD_MS, processNoShows } from "../services/noShowProcessor";
import {
  ACTIVE_WAITING_STATUSES,
  estimateDoctorQueue,
  lockDoctorQueue,
  waitMinutesUntil,
} from "../services/queueEstimator";
import { getKstDayRange, isSameKstDay } from "../utils/time";
import { broadcastDoctorQueue } from "../services/queueBroadcaster";

const router = Router();

router.get("/:id/stream", async (req, res) => {
  const patientId = patientScope(res) ?? (protectedMode ? undefined : 4n);
  if (patientId === undefined) throw new ApiError(403, "Patient access required");
  const id = parseId(req.params.id, "id");
  if (!await prisma.appointment.findFirst({ where: { id, patientId }, select: { id: true } })) throw new ApiError(404, "Appointment not found");
  if (res.destroyed || res.writableEnded) return;
  const channel = patientChannel(patientId, id);
  res.set({ "Content-Type": "text/event-stream", "X-Accel-Buffering": "no" });
  const cleanup = () => sseService.removeClient(channel, res);
  res.on("close", cleanup).on("error", cleanup);
  sseService.addClient(channel, res);
  res.write('data: {"type":"CONNECTED"}\n\n');
});

// 예약을 취소하거나 예약 정보(의사·환자·일시)를 바꿀 수 있는 대기 상태 (아직 체크인 전)
const NOT_CHECKED_IN_STATUSES: QueueStatus[] = ["BOOKED", "CANCELLED", "NO_SHOW"];

// 원본 예약 잠금 안에서 판정한다. 주기 작업이 아직 오지 않았어도 지난 노쇼를 덮어쓰지 않는다.
function expiredBeforeArrival(appointment: Appointment & { queueEntry: QueueEntry | null }) {
  return appointment.status === "BOOKED" && (!appointment.queueEntry || appointment.queueEntry.status === "BOOKED") &&
    appointment.scheduledAt.getTime() <= Date.now() - NO_SHOW_GRACE_PERIOD_MS;
}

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
    rebookedFromId: appointment.rebookedFromId?.toString() ?? null,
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
  const where: { doctorId?: bigint; patientId?: bigint; status?: Appointment["status"] } = {};
  if (req.query.doctorId !== undefined) {
    where.doctorId = parseId(req.query.doctorId, "doctorId");
  }
  if (req.query.patientId !== undefined) {
    where.patientId = parseId(req.query.patientId, "patientId");
  }
  if (req.query.status !== undefined) {
    where.status = parseStatus(req.query.status);
  }

  const owner = patientScope(res);
  if (owner !== undefined) {
    if (where.patientId !== undefined && where.patientId !== owner) throw new ApiError(403, "Patient access denied");
    where.patientId = owner;
  }

  if (where.status !== "CANCELLED") await processNoShows(new Date(), where);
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
  await processNoShows(new Date(), { id, patientId: patientScope(res) });
  const appointment = await prisma.appointment.findUnique({
    where: { id, patientId: patientScope(res) },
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
  await processNoShows(now, { id, patientId: patientScope(res) });

  const appointment = await prisma.appointment.findUnique({
    where: { id, patientId: patientScope(res) },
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
        peopleAhead: queue.slice(0, index).filter(item => item.entry.status !== "DISAPPEARED").length,
        isCalled: entry.calledAt !== null,
        estimatedStartTime: estimate.estimatedStartTime,
        estimatedWaitMinutes: waitMinutesUntil(estimate.estimatedStartTime, now),
        delayMinutes: estimate.delayMinutes,
        isDelayed: estimate.isAlertTriggered,
        alertLevel: estimate.alertLevel,
        isImminent: estimate.isImminent,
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
  const owner = patientScope(res);
  const doctorId = parseId(body.doctorId, "doctorId");
  const patientId =
    owner !== undefined && body.patientId === undefined
      ? owner
      : parseId(body.patientId, "patientId");
  if (owner !== undefined && patientId !== owner) throw new ApiError(403, "Patient access denied");
  const scheduledAt = parseDate(body.scheduledAt, "scheduledAt");
  if (scheduledAt.getTime() <= Date.now()) throw new ApiError(400, "scheduledAt must be in the future");
  if (owner !== undefined) validatePatientBookingTime(scheduledAt, doctorId);
  const visitType = parseVisitType(body.visitType);

  const appointment = await prisma.$transaction(async (tx) => {
    await assertSlotAvailable(tx, doctorId, patientId, scheduledAt);
    return tx.appointment.create({
      data: { doctorId, patientId, scheduledAt, visitType },
      include: appointmentInclude,
    });
  });

  res.status(201).json({ data: serializeAppointment(appointment) });
});

// PATCH /api/appointments/:id
router.patch("/:id", async (req, res) => {
  const id = parseId(req.params.id, "id");
  const body = parseBody(req.body);
  //수정: visitType 타입 추가
  const data: { 
    doctorId?: bigint; 
    patientId?: bigint; 
    scheduledAt?: Date; 
    status?: Appointment["status"];
    visitType?: string;
   } = {};

  if (Object.hasOwn(body, "doctorId")) {
    data.doctorId = parseId(body.doctorId, "doctorId");
  }
  const owner = patientScope(res);
  if (Object.hasOwn(body, "patientId")) {
    data.patientId = parseId(body.patientId, "patientId");
    if (owner !== undefined && owner !== data.patientId) throw new ApiError(403, "Patient access denied");
  }
  if (Object.hasOwn(body, "scheduledAt")) {
    const scheduledAt = parseDate(body.scheduledAt, "scheduledAt");
    if (scheduledAt.getTime() <= Date.now()) throw new ApiError(400, "scheduledAt must be in the future");
    data.scheduledAt = scheduledAt;
  }
  if (Object.hasOwn(body, "status")) {
    data.status = parseStatus(body.status);
  }

  // 추가: visitType 파싱 및 유효성 검사
  if (Object.hasOwn(body, "visitType")) {
    data.visitType = parseVisitType(body.visitType);
  }

  if (Object.keys(data).length === 0) {
    throw new ApiError(400, "At least one appointment field is required");
  }

  let previousPatient: bigint | undefined;
  const appointment = await prisma.$transaction(async (transaction) => {
    await lockAppointment(transaction, id, owner);
    const current = await transaction.appointment.findUnique({
      where: { id, patientId: owner },
      include: { queueEntry: true },
    });
    if (!current) throw new ApiError(404, "Appointment not found");
    previousPatient = current.patientId;

    if (data.status === "BOOKED" && current.status === "CANCELLED") {
      throw new ApiError(409, "A cancelled appointment cannot be reactivated");
    }

    const changesDetails =
      data.doctorId !== undefined || data.patientId !== undefined || data.scheduledAt !== undefined;
    const changesVisitType = data.visitType !== undefined;
    if (current.queueEntry?.status === "NO_SHOW" || expiredBeforeArrival(current)) {
      if (!data.scheduledAt || data.status !== undefined || (data.patientId !== undefined && data.patientId !== current.patientId)) {
        throw new ApiError(409, "No-show history is immutable; select a new appointment time");
      }
      const doctorId = data.doctorId ?? current.doctorId;
      if (owner !== undefined) validatePatientBookingTime(data.scheduledAt, doctorId);
      // 원본 예약 잠금 아래 한 번만 생성한다. 날짜가 달라진 중복 요청도 거부한다.
      if (await transaction.appointment.findUnique({ where: { rebookedFromId: id } })) {
        throw new ApiError(409, "This appointment was already rebooked");
      }
      await assertSlotAvailable(transaction, doctorId, current.patientId, data.scheduledAt);
      if (current.queueEntry?.status !== "NO_SHOW") {
        await transaction.queueEntry.upsert({ where: { appointmentId: id },
          create: { appointmentId: id, queuePosition: 0, status: "NO_SHOW" },
          update: { queuePosition: 0, status: "NO_SHOW" } });
      }
      return transaction.appointment.create({ data: {
        doctorId, patientId: current.patientId, scheduledAt: data.scheduledAt,
        visitType: data.visitType ?? current.visitType, rebookedFromId: id,
      }, include: appointmentInclude });
    }

    if ((changesDetails || changesVisitType) && current.status === "CANCELLED") {
      throw new ApiError(409, "A cancelled appointment cannot be modified");
    }
    // 체크인 이후(대기·진료 중·완료)에는 의사·환자·일시·진료유형을 바꾸면 대기열이 어긋나므로 막는다
    if (
      (changesDetails || changesVisitType || data.status === "CANCELLED") &&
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

    if (changesDetails && data.status !== "CANCELLED") {
      if (owner !== undefined) validatePatientBookingTime(data.scheduledAt ?? current.scheduledAt, data.doctorId ?? current.doctorId);
      await assertSlotAvailable(transaction, data.doctorId ?? current.doctorId, data.patientId ?? current.patientId,
        data.scheduledAt ?? current.scheduledAt, id);
    }
    if (data.status === "CANCELLED" && current.queueEntry) {
      if (current.queueEntry.status !== "CANCELLED") {
        await transaction.queueEntry.update({
          where: { appointmentId: id },
          data: { status: "CANCELLED" },
        });
      }
    }

    return transaction.appointment.update({
      where: { id },
      data,
      include: appointmentInclude,
    });
  });

  if (previousPatient !== undefined) signalAppointment(previousPatient, id);
  res.json({ data: serializeAppointment(appointment) });
});

// DELETE /api/appointments/:id
router.delete("/:id", async (req, res) => {
  const id = parseId(req.params.id, "id");
  const appointment = await prisma.$transaction(async (transaction) => {
    const owner = patientScope(res);
    await lockAppointment(transaction, id, owner);
    const current = await transaction.appointment.findUnique({
      where: { id, patientId: owner },
      include: { queueEntry: true },
    });
    if (!current) throw new ApiError(404, "Appointment not found");
    if (expiredBeforeArrival(current)) throw new ApiError(409, "No-show history is immutable");

    if (current.queueEntry) {
      if (current.queueEntry.status === "NO_SHOW") throw new ApiError(409, "No-show history is immutable");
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

    return transaction.appointment.update({
      where: { id },
      data: { status: "CANCELLED" },
      include: appointmentInclude,
    });
  });

  signalAppointment(appointment.patientId, id);
  res.json({ data: serializeAppointment(appointment) });
});

// POST /api/appointments/:id/check-in
router.post("/:id/check-in", staffOnly, async (req, res) => {
  const id = parseId(req.params.id, "id");
  const now = new Date();
  await processNoShows(now, { id, patientId: patientScope(res) });

  const result = await prisma.$transaction(async (tx) => {
    await lockAppointment(tx, id);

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
    await lockDoctorQueue(tx, appointment.doctorId);
    // 오늘(KST) 예약만 체크인할 수 있다. 다른 날 예약이 오늘 대기열에 들어가는 것을 막는다.
    if (!isSameKstDay(appointment.scheduledAt, now)) {
      throw new ApiError(409, "Only today's appointments can be checked in");
    }

    // 예약만 된(booked) 대기표만 체크인할 수 있다. 이미 체크인했거나 취소·노쇼면 409
    const entryStatus = appointment.queueEntry?.status;
    if (entryStatus && entryStatus !== "BOOKED") {
      throw new ApiError(
        409,
        entryStatus === "CANCELLED" || entryStatus === "NO_SHOW"
          ? `Cannot check in an appointment with status '${entryStatus.toLowerCase()}'`
          : "Appointment is already checked in",
      );
    }

    if (appointment.scheduledAt.getTime() <= now.getTime() - NO_SHOW_GRACE_PERIOD_MS) {
      throw new ApiError(409, "Check-in grace period has expired");
    }
    if (appointment.scheduledAt.getTime() - now.getTime() > CHECK_IN_OPENS_BEFORE_MS) {
      throw new ApiError(409, "Check-in opens 30 minutes before the appointment");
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
  await broadcastDoctorQueue(BigInt(result.appointment.doctorId), { now });

  res.status(200).json({ data: result });
});

export default router;
