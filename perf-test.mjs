import "dotenv/config";
import http from "node:http";

const BASE_URL = process.env.BASE_URL || "http://localhost:3000";
const SSE_CLIENTS = 50;
const SSE_DURATION_SEC = Number(process.env.SSE_SEC || 60);

const AUTH_HEADERS = process.env.AUTH_PROXY_SECRET
  ? {
      "X-MediQueue-Secret": process.env.AUTH_PROXY_SECRET,
      "X-MediQueue-Role": "staff",
      "X-Requested-With": "MediQueue",
    }
  : {};

async function api(method, path, body) {
  const res = await fetch(`${BASE_URL}${path}`, {
    method,
    headers: {
      ...AUTH_HEADERS,
      ...(body ? { "Content-Type": "application/json" } : {}),
    },
    body: body ? JSON.stringify(body) : undefined,
  });
  const json = await res.json();
  if (!res.ok) throw new Error(`${method} ${path} -> ${res.status}: ${JSON.stringify(json)}`);
  return json.data;
}

function percentile(sorted, p) {
  if (sorted.length === 0) return 0;
  const idx = Math.min(sorted.length - 1, Math.ceil((p / 100) * sorted.length) - 1);
  return sorted[idx];
}

async function runApiStage(name, concurrency, durationSec, urls) {
  const latencies = [];
  let okCount = 0;
  let failCount = 0;
  const startAt = performance.now();
  const endAt = startAt + durationSec * 1000;

  await Promise.all(
    Array.from({ length: concurrency }, async (_, workerIdx) => {
      let i = workerIdx;
      while (performance.now() < endAt) {
        const url = urls[i++ % urls.length];
        const t0 = performance.now();
        try {
          const res = await fetch(url, { headers: AUTH_HEADERS });
          await res.arrayBuffer();
          const dt = performance.now() - t0;
          if (res.ok) {
            okCount++;
            latencies.push(dt);
          } else {
            failCount++;
          }
        } catch {
          failCount++;
        }
      }
    })
  );

  const elapsedSec = (performance.now() - startAt) / 1000;
  latencies.sort((a, b) => a - b);
  const total = okCount + failCount;
  const avg = latencies.reduce((a, b) => a + b, 0) / (latencies.length || 1);

  console.log(`\n[${name}]`);
  console.log(`- 총 요청: ${total}건 (성공 ${okCount} / 실패 ${failCount}, 에러율 ${((failCount / (total || 1)) * 100).toFixed(2)}%)`);
  console.log(`- 초당 처리량(RPS): ${(total / elapsedSec).toFixed(1)} req/s`);
  console.log(`- 평균 응답시간: ${avg.toFixed(2)} ms`);
  console.log(`- P95 / P99: ${percentile(latencies, 95).toFixed(2)} ms / ${percentile(latencies, 99).toFixed(2)} ms`);
}

async function runSseBenchmark(doctorId, patientId) {
  console.log(`\n=== 2. SSE 전달 지연 및 연결 안정성 측정 (동시 ${SSE_CLIENTS}개, ${SSE_DURATION_SEC}초) ===`);

  const latencies = [];
  const stats = { connected: 0, disconnects: 0, errors: 0, heartbeats: 0 };
  const clients = [];
  let pendingTrigger = null;
  let shuttingDown = false;
  let triggerCount = 0;

  await Promise.all(
    Array.from({ length: SSE_CLIENTS }, (_, idx) =>
      new Promise((resolve, reject) => {
        let buffer = "";
        const req = http.get(
          `${BASE_URL}/api/doctors/${doctorId}/stream`,
          { headers: AUTH_HEADERS },
          (res) => {
            res.setEncoding("utf8");
            res.on("data", (chunk) => {
              buffer += chunk;
              const parts = buffer.split("\n\n");
              buffer = parts.pop() ?? "";

              for (const part of parts) {
                if (part.startsWith(": heartbeat")) {
                  stats.heartbeats++;
                  continue;
                }
                if (!part.startsWith("data: ")) continue;
                const event = JSON.parse(part.slice(6));

                if (event.type === "CONNECTED") {
                  stats.connected++;
                  resolve();
                } else if (event.type === "QUEUE_UPDATED" && pendingTrigger) {
                  if (pendingTrigger.remaining.delete(idx)) {
                    latencies.push(performance.now() - pendingTrigger.startTime);
                  }
                }
              }
            });
            res.on("close", () => {
              if (!shuttingDown) stats.disconnects++;
            });
            res.on("error", () => stats.errors++);
          }
        );
        req.on("error", (err) => {
          stats.errors++;
          reject(err);
        });
        clients.push(req);
      })
    )
  );

  console.log(`- 스트림 연결 완료: ${stats.connected}/${SSE_CLIENTS}개`);

  const endTime = Date.now() + SSE_DURATION_SEC * 1000;
  const triggerTimer = setInterval(async () => {
    if (Date.now() >= endTime) return;
    try {
      triggerCount++;
      const scheduledAt = new Date(Date.now() + (10 + triggerCount) * 60_000).toISOString();
      const appt = await api("POST", "/api/appointments", {
        doctorId,
        patientId,
        scheduledAt,
        visitType: "first_visit",
      });
      pendingTrigger = {
        startTime: performance.now(),
        remaining: new Set(Array.from({ length: SSE_CLIENTS }, (_, i) => i)),
      };
      await api("POST", `/api/appointments/${appt.id}/check-in`);
    } catch (e) {
      console.error("이벤트 트리거 오류:", e.message);
    }
  }, 4000);

  await new Promise((r) => setTimeout(r, SSE_DURATION_SEC * 1000));
  shuttingDown = true;
  clearInterval(triggerTimer);
  clients.forEach((req) => req.destroy());

  latencies.sort((a, b) => a - b);
  const avg = latencies.reduce((a, b) => a + b, 0) / (latencies.length || 1);

  console.log(`- 수신 샘플 수: ${latencies.length}건`);
  console.log(`- SSE 전달 지연 평균: ${avg.toFixed(2)} ms`);
  console.log(`- SSE 전달 지연 P95 / P99: ${percentile(latencies, 95).toFixed(2)} ms / ${percentile(latencies, 99).toFixed(2)} ms`);
  console.log(`- Heartbeat 수신 총합: ${stats.heartbeats}회 (25초 주기)`);
  console.log(`- 비정상 끊김: ${stats.disconnects}건 / 오류: ${stats.errors}건`);
}

async function main() {
  const doctor = await api("POST", "/api/doctors", { displayName: "성능테스트의사", department: "내과" });
  const patient = await api("POST", "/api/patients", { displayName: "성능테스트환자" });
  const appt = await api("POST", "/api/appointments", {
    doctorId: doctor.id,
    patientId: patient.id,
    scheduledAt: new Date(Date.now() + 10 * 60_000).toISOString(),
    visitType: "first_visit",
  });
  await api("POST", `/api/appointments/${appt.id}/check-in`);

  const urls = [
    `${BASE_URL}/api/doctors/${doctor.id}/queue`,
    `${BASE_URL}/api/appointments/${appt.id}/wait`,
  ];

  console.log("=== 1. REST API 부하 테스트 시작 ===");
  await runApiStage("1단계: 동시 접속 10명 (5초)", 10, 5, urls);
  await runApiStage("2단계: 동시 접속 50명 (10초)", 50, 10, urls);
  await runApiStage("3단계: 동시 접속 100명 (15초)", 100, 15, urls);

  await runSseBenchmark(doctor.id, patient.id);
}

main().catch(console.error);