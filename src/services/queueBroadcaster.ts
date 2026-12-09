import { estimateDoctorQueue } from "./queueEstimator";
import { signalAppointment, sseService } from "./sseService";

export async function broadcastDoctorQueue(
  doctorId: bigint,
  options: {
    updatedEWMA?: number | null;
    now?: Date;
  } = {},
) {
  // 예약·진료 변경은 이미 커밋됐다. 예상 시간 계산 장애 때도 변경 사실을 알린다.
  let recalculatedQueue;
  try {
    const waiting = await estimateDoctorQueue(doctorId, options.now ?? new Date());
    for (const { entry } of waiting) signalAppointment(entry.appointment.patientId, entry.appointmentId);
    recalculatedQueue = waiting.map(({ estimate }) => estimate);
  } catch (error) {
    console.error("Queue estimate unavailable after update", error);
    recalculatedQueue = null;
  }
  const alertTargets = recalculatedQueue?.filter(estimate => estimate.isAlertTriggered) ?? [];

  sseService.broadcastQueueUpdate(doctorId.toString(), {
    type: "QUEUE_UPDATED",
    updatedEWMA: options.updatedEWMA ?? null,
    recalculatedQueue,
    alertTargets,
  });

  return recalculatedQueue;
}
