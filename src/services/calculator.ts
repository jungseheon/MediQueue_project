export function calculateEWMA(
    currentEWMA: number, // 기존 EWMA (예: 14.2분)
    actualTime: number, // 방금 완료된 환자의 실제 소요시간 X_t (예: 18분)
    alpha: number = 0.3
): number {
    // EWMA_t = alpha * X_t + (1 - alpha) * currentEWMA
    const newEWMA = alpha * actualTime + (1 - alpha) * currentEWMA;
    return Number(newEWMA.toFixed(1)); // 소수점 첫째자리 반올림
}

export interface QueueItem {
    ticketId: number;
    appointmentTime: Date; // 원래 예약시간 (A_i)
    isFirstVisit: boolean; // 초진 여부
    isAbsent?: boolean; // 호출 때 자리에 없던 환자(부재). 순서는 계산하지만 뒤 환자의 시간은 밀지 않는다
}

export interface CalculatedResult {
    ticketId: number;
    estimatedStartTime: Date; // 예상 시작시각 (S_i)
    delayMinutes: number; // 예상 지연시간 (D_i)
    isAlertTriggered: boolean; // 알림 발송 대상 여부
    alertLevel: number; // 지연 알림 단계 (0: 없음, 1: 첫 알림, 2~: 재알림 간격만큼 더 늦어질 때마다 1씩 증가)
    isImminent: boolean; // 순서 임박 알림 대상 (앞 대기자가 imminentCount명 이하)
}

export interface AlertOptions {
    reNotifyThreshold?: number; // 추가 지연 재알림 간격 (분)
    imminentCount?: number; // 순서 임박 알림 기준 (앞 대기자 수)
}

export function calculateQueueWaitTimes(
    waitingList: QueueItem[],
    currentEWMA: number,
    lastcompletionTime: Date, // 직전 환자 완료 시각 (C_(i-1))
    delayThreshold: number = 10, // 지연 알림 기준
    firstVisitTime: number = 12, // 초진 기본시간 (분)
    reVisitTime: number = 8, // 재진 기본시간 (분)
    prepTime: number = 1, // 환자 교체 준비시간 (분)
    { reNotifyThreshold = 5, imminentCount = 2 }: AlertOptions = {}
): CalculatedResult[] {
    let prevCompletionTime = new Date(lastcompletionTime);
    // 기준 평균 진료시간 (초진과 재진의 기본 평균값, 기본 10분)
    const standardAvgTime = (firstVisitTime + reVisitTime) / 2;

    let peopleAhead = 0; // 자리에 있는 앞 대기자 수
    return waitingList.map((patient) => {
        const appointmentTime = new Date(patient.appointmentTime); // 원래 예약 시각

        // S_i = max(A_i, C_(i-1))
        const estimatedStartTime = new Date(
            Math.max(appointmentTime.getTime(), prevCompletionTime.getTime())
        );

        // D_i = max(0, S_i - A_i)
        const diffMs = estimatedStartTime.getTime() - appointmentTime.getTime();
        const delayMinutes = Math.max(0, Math.floor(diffMs / (1000 * 60))); // 분 단위 변환

        // 현재 환자 예상 소요시간:
        // 의사의 현재 진료 속도 계수(currentEWMA / standardAvgTime)를 환자의 기본 시간(초진/재진)에 반영
        const baseTime = patient.isFirstVisit ? firstVisitTime : reVisitTime;
        const speedRatio = standardAvgTime > 0 ? currentEWMA / standardAvgTime : 1;
        const estimatedDuration = speedRatio * baseTime + prepTime;

        // 다음 환자를 위한 C_i 갱신. 부재 환자는 지금 진료받을 수 없으므로 뒤 환자를 밀지 않는다
        const ahead = peopleAhead;
        if (!patient.isAbsent) {
            prevCompletionTime = new Date(estimatedStartTime.getTime() + estimatedDuration * 60 * 1000);
            peopleAhead++;
        }

        const isAlertTriggered = delayMinutes >= delayThreshold;
        return {
            ticketId: patient.ticketId,
            estimatedStartTime,
            delayMinutes,
            isAlertTriggered,
            alertLevel: isAlertTriggered
                ? 1 + Math.floor((delayMinutes - delayThreshold) / reNotifyThreshold)
                : 0,
            isImminent: ahead <= imminentCount,
        };
    });
}
