import type { Response } from "express";

const HEARTBEAT_INTERVAL_MS = 25_000;

class SSEService {
  // doctorId(문자열)별로 접속한 클라이언트 Response 목록
  private clients: Map<string, Response[]> = new Map();
  private heartbeatTimer: NodeJS.Timeout | null = null;

  // 클라이언트 스트림 연결 추가
  public addClient(doctorId: string, res: Response): void {
    const existing = this.clients.get(doctorId) ?? [];
    if (!existing.includes(res)) {
      this.clients.set(doctorId, [...existing, res]);
    }
    this.ensureHeartbeat();
  }

  // 클라이언트 연결 종료 시 제거
  public removeClient(doctorId: string, res: Response): void {
    const remaining = (this.clients.get(doctorId) ?? []).filter((client) => client !== res);
    if (remaining.length > 0) {
      this.clients.set(doctorId, remaining);
    } else {
      this.clients.delete(doctorId);
    }

    if (this.clients.size === 0) {
      this.stopHeartbeat();
    }
  }

  public closeAll(): void {
    for (const clients of this.clients.values()) {
      for (const client of clients) client.end();
    }
    this.clients.clear();
    this.stopHeartbeat();
  }

  // 특정 진료실(doctorId)의 모든 구독자에게 최신 대기열 데이터 전송
  public broadcastQueueUpdate(doctorId: string, payload: unknown): void {
    const targetClients = this.clients.get(doctorId) ?? [];
    if (targetClients.length === 0) return;

    const formattedData = `data: ${JSON.stringify(payload)}\n\n`;
    for (const client of [...targetClients]) {
      this.safeWrite(doctorId, client, formattedData);
    }
  }

  // 유휴 연결 유지 및 끊어진 유령 연결 정리를 위한 heartbeat 전송
  public sendHeartbeat(): void {
    for (const [doctorId, targetClients] of Array.from(this.clients.entries())) {
      for (const client of [...targetClients]) {
        this.safeWrite(doctorId, client, ": heartbeat\n\n");
      }
    }
  }

  private safeWrite(doctorId: string, client: Response, chunk: string): void {
    if (client.writableEnded || client.destroyed) {
      this.removeClient(doctorId, client);
      return;
    }

    if (client.writableNeedDrain) {
      this.removeClient(doctorId, client);
      client.destroy();
      return;
    }

    try {
      client.write(chunk);
    } catch {
      this.removeClient(doctorId, client);
    }
  }

  private ensureHeartbeat(): void {
    if (this.heartbeatTimer) return;
    this.heartbeatTimer = setInterval(() => {
      this.sendHeartbeat();
    }, HEARTBEAT_INTERVAL_MS);
    this.heartbeatTimer.unref?.();
  }

  private stopHeartbeat(): void {
    if (!this.heartbeatTimer) return;
    clearInterval(this.heartbeatTimer);
    this.heartbeatTimer = null;
  }
}

export const sseService = new SSEService();
// 환자용 채널은 직원용 숫자 키와 분리한다. 예약 소유자가 바뀌어도 기존 연결로 전송되지 않는다.
export const patientChannel = (patientId: bigint, appointmentId: bigint) => `patient:${patientId}:${appointmentId}`;
export function signalAppointment(patientId: bigint, appointmentId: bigint) {
  sseService.broadcastQueueUpdate(patientChannel(patientId, appointmentId), { type: "REFRESH" });
}
