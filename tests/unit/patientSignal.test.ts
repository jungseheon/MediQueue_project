import { expect, it } from "vitest";
import type { Response } from "express";
import { patientChannel, signalAppointment, sseService } from "../../src/services/sseService";

it("갱신 신호는 같은 환자·예약 채널에만 전달하고 개인 정보를 담지 않는다", () => {
  const channels = [patientChannel(1n, 2n), patientChannel(1n, 3n), patientChannel(7n, 2n), "2"];
  const received = channels.map(() => [] as string[]);
  const clients = received.map(log => ({ write: (value: string) => log.push(value) } as unknown as Response));
  try {
    channels.forEach((key, i) => sseService.addClient(key, clients[i]));
    signalAppointment(1n, 2n);
    expect(received).toEqual([['data: {"type":"REFRESH"}\n\n'], [], [], []]);
  } finally {
    channels.forEach((key, i) => sseService.removeClient(key, clients[i]));
  }
});
