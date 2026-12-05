/**
 * 대기시간 예측 정확도 시뮬레이션 (npm run sim:accuracy)
 *
 * DB 없이 실제 예측 모듈(src/services/calculator.ts)을 그대로 불러와,
 * 가상의 진료일을 여러 번 돌리고 세 가지 방식의 "예상 진료 시작 시각" 오차를 비교한다.
 *
 *  A. 단순 평균 방식 (기존 Smart OPD Queue 방식): 지금 + 앞 사람 수 × 평균 진료시간(10분)
 *  B. MediQueue 고정 시간: 예약 시각·진행 상태 반영(calculateQueueWaitTimes), 진료시간은 초진 12·재진 8분 고정
 *  C. MediQueue EWMA: B와 같고, 진료가 끝날 때마다 의사별 초진·재진 진료시간을 EWMA로 갱신 (실제 서버와 동일)
 *
 * 가상 데이터 모델 (가정이며, 실측 데이터가 아니다)
 *  - 의사 3명: 진료 속도 계수 0.8(빠름), 1.0(보통), 1.3(느림). 이 계수는 서버가 모른다.
 *  - 하루 컨디션: 날마다 속도 계수에 ±약 15% 변동, 하루 중에도 조금씩 변함(랜덤워크)
 *  - 환자: 10분 간격 예약 24명/일, 초진 40%. 실제 진료시간 = 기본시간 × 속도 × 개별 변동(로그정규, σ=0.3)
 *  - 환자는 예약 시각 전에 체크인한다고 가정. 환자 교체 준비시간 1분.
 *  - 예측 시점: 진료가 끝날 때마다 남은 대기자 전원의 시작 시각을 예측하고, 실제 시작 시각과 비교한다.
 *
 * 같은 시드면 항상 같은 결과가 나온다: npm run sim:accuracy -- --seed 7 --days 60
 */
import { calculateEWMA, calculateQueueWaitTimes } from "../src/services/calculator";

const MINUTE = 60_000;
const FIRST_VISIT = 12;
const RE_VISIT = 8;
const PREP = 1;
const SIMPLE_AVG = (FIRST_VISIT + RE_VISIT) / 2;

function arg(name: string, fallback: number): number {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 ? Number(process.argv[i + 1]) : fallback;
}

// 재현 가능한 난수 (mulberry32)
function rng(seed: number) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function normal(rand: () => number) {
  const u = Math.max(rand(), 1e-12);
  return Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * rand());
}

type Patient = { id: number; appt: number; first: boolean; duration: number; start?: number };
type Method = "simple" | "fixed" | "ewma";
type Stat = { errors: number[] };

export function simulate(seed: number, days: number, alpha: number, perDay = 24) {
  const rand = rng(seed);
  const doctors = [0.8, 1.0, 1.3];
  const stats: Record<Method, Stat> = { simple: { errors: [] }, fixed: { errors: [] }, ewma: { errors: [] } };

  for (const speed of doctors) {
    // 서버가 들고 있는 의사별 EWMA (날이 바뀌어도 유지된다)
    const ewma = { first: FIRST_VISIT, re: RE_VISIT };

    for (let day = 0; day < days; day++) {
      let daySpeed = speed * Math.exp(0.15 * normal(rand));
      const dayStart = Date.UTC(2026, 0, 1 + day, 0, 0);
      const patients: Patient[] = [];
      for (let i = 0; i < perDay; i++) {
        const first = rand() < 0.4;
        daySpeed *= Math.exp(0.03 * normal(rand));
        const base = first ? FIRST_VISIT : RE_VISIT;
        const duration = Math.max(2, base * daySpeed * Math.exp(0.3 * normal(rand) - 0.045));
        patients.push({ id: i, appt: dayStart + i * 10 * MINUTE, first, duration });
      }

      // 실제 진행: 앞 환자가 끝나고 준비시간이 지난 뒤, 예약 시각 이후에 시작
      let clock = dayStart;
      const completions: number[] = [];
      for (const p of patients) {
        p.start = Math.max(p.appt, clock);
        clock = p.start + (p.duration + PREP) * MINUTE;
        completions.push(p.start + p.duration * MINUTE);
      }

      // 각 진료 완료 시점마다 남은 대기자 예측
      patients.forEach((done, k) => {
        const now = completions[k];
        // C: 서버와 같이 완료된 진료로 해당 유형 EWMA 갱신
        if (done.first) ewma.first = calculateEWMA(ewma.first, done.duration, alpha);
        else ewma.re = calculateEWMA(ewma.re, done.duration, alpha);

        const waiting = patients.slice(k + 1);
        if (waiting.length === 0) return;
        const items = waiting.map((p) => ({ ticketId: p.id, appointmentTime: new Date(p.appt), isFirstVisit: p.first }));

        const fixed = calculateQueueWaitTimes(items, SIMPLE_AVG, new Date(now), 10, FIRST_VISIT, RE_VISIT, PREP);
        const avg = (ewma.first + ewma.re) / 2;
        const smart = calculateQueueWaitTimes(items, avg, new Date(now), 10, ewma.first, ewma.re, PREP);

        waiting.forEach((p, i) => {
          const actual = p.start!;
          // 이미 예약 시각 전이라 대기 개념이 없는 환자(앞이 비어 바로 시작)도 포함해 전체 예측을 본다
          stats.simple.errors.push(Math.abs(now + i * SIMPLE_AVG * MINUTE - actual) / MINUTE);
          stats.fixed.errors.push(Math.abs(fixed[i].estimatedStartTime.getTime() - actual) / MINUTE);
          stats.ewma.errors.push(Math.abs(smart[i].estimatedStartTime.getTime() - actual) / MINUTE);
        });
      });
    }
  }
  return stats;
}

function summarize(errors: number[]) {
  const sorted = [...errors].sort((a, b) => a - b);
  const mae = errors.reduce((s, e) => s + e, 0) / errors.length;
  const p90 = sorted[Math.floor(sorted.length * 0.9)];
  const within5 = errors.filter((e) => e <= 5).length / errors.length;
  return { mae: mae.toFixed(1), p90: p90.toFixed(1), within5: (within5 * 100).toFixed(1) + "%" };
}

if (require.main === module) {
  const seed = arg("seed", 7);
  const days = arg("days", 60);
  const alpha = arg("alpha", 0.3);
  const stats = simulate(seed, days, alpha);
  console.log(`시드 ${seed}, 의사 3명 × ${days}일 × 24명, α=${alpha}, 예측 ${stats.ewma.errors.length}건`);
  console.table({
    "A. 단순 평균 (앞 사람 수 × 10분)": summarize(stats.simple.errors),
    "B. MediQueue 고정 시간": summarize(stats.fixed.errors),
    "C. MediQueue EWMA": summarize(stats.ewma.errors),
  });
  console.log("mae: 평균 절대 오차(분), p90: 오차 90번째 백분위(분), within5: 오차 5분 이내 비율");

  const rows: Record<string, ReturnType<typeof summarize>> = {};
  for (const a of [0.1, 0.2, 0.3, 0.5, 0.7]) rows[`α=${a}`] = summarize(simulate(seed, days, a).ewma.errors);
  console.log("\nEWMA α별 비교");
  console.table(rows);
}
