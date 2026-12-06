/**
 * 실제 외래 진료 데이터 재생(replay) 평가
 *
 * 데이터: Hangu 외래 클리닉(중국 광저우) 의사 1명의 2018~2019년 진료 6,637건 (381개 반일 세션)
 *   Feng et al. (2023) "A Dataset of Service Time and Related Patient Characteristics from an Outpatient Clinic",
 *   Data 8(3):47, doi:10.3390/data8030047 / doi:10.5281/zenodo.7484205, CC BY-NC-SA 4.0 (data/hangu/SOURCE.md)
 *
 * 방법: 실제 진료 순서대로 환자를 한 명씩 진행시키면서
 *   - 환자 i 진료가 시작된 순간, 대기 중인 i+1..i+K 환자의 예상 시작 시각을
 *     서비스와 같은 calculateQueueWaitTimes()로 계산하고 실제 시작 시각과 비교
 *   - 환자 i 진료가 끝나면 실제 진료시간으로 calculateEWMA() 갱신 (초진/재진 분리)
 * 비교 대상: 고정 기본값(12/8분), 고정 10분·15분 슬롯, 직전 값, 누적 평균, 최근 N건 EWMA(현재 서비스 방식), 전체 이력 EWMA
 *
 * 실행: npx tsx scripts/realDataReplay.ts [data/hangu/Data.csv]
 */
import { readFileSync } from "node:fs";
import { calculateEWMA, calculateQueueWaitTimes } from "../src/services/calculator";

const K = 5; // 몇 명 뒤까지 예측할지
const PREP = 1; // 기본 준비시간(분), DEFAULT_ALGORITHM_CONFIG.prepTime

type Row = { session: number; start: number; first: boolean; dur: number };

function load(path: string): Row[] {
  const [header, ...lines] = readFileSync(path, "utf8").trim().split(/\r?\n/);
  const col = Object.fromEntries(header.split(",").map((h, i) => [h, i]));
  return lines.map((line) => {
    const c = line.split(",");
    const [h, m, s] = c[col.StartTime].split(":").map(Number);
    return {
      session: Number(c[col.Session]),
      start: h * 60 + m + s / 60, // 분
      first: c[col["Visit.No"]] === "1", // 첫 방문 = 초진
      dur: Number(c[col.ServTime]) / 60, // 분
    };
  });
}

interface Predictor {
  get(first: boolean): number;
  update(first: boolean, minutes: number): void;
}
const fixed = (f: number, r: number): Predictor => ({ get: (first) => (first ? f : r), update: () => {} });
const ewma = (alpha: number, f = 12, r = 8): Predictor => {
  const v = { f, r };
  return {
    get: (first) => (first ? v.f : v.r),
    update: (first, x) => {
      if (first) v.f = calculateEWMA(v.f, x, alpha);
      else v.r = calculateEWMA(v.r, x, alpha);
    },
  };
};
// 진료 완료 때마다 최근 n건(초진/재진별)만으로 EWMA를 다시 계산 (queueRoutes.ts + recentVisitMinutes와 같은 방식)
const windowedEwma = (alpha: number, n: number, f = 12, r = 8): Predictor => {
  const hist: { f: number[]; r: number[] } = { f: [], r: [] };
  const v = { f, r };
  return {
    get: (first) => (first ? v.f : v.r),
    update: (first, x) => {
      const h = first ? hist.f : hist.r;
      h.push(Math.max(1, Math.round(x))); // DB에서는 분 단위로 반올림된 진료시간을 쓴다
      if (h.length > n) h.shift();
      const value = h.reduce((acc, m) => calculateEWMA(acc, m, alpha), first ? f : r);
      if (first) v.f = value;
      else v.r = value;
    },
  };
};
const lastValue = (): Predictor => {
  const v = { f: 12, r: 8 };
  return { get: (first) => (first ? v.f : v.r), update: (first, x) => { if (first) v.f = x; else v.r = x; } };
};
const cumulativeMean = (): Predictor => {
  const s = { f: [0, 0], r: [0, 0] };
  return {
    get: (first) => { const [sum, n] = first ? s.f : s.r; return n ? sum / n : first ? 12 : 8; },
    update: (first, x) => { const a = first ? s.f : s.r; a[0] += x; a[1] += 1; },
  };
};

function replay(rows: Row[], p: Predictor) {
  const sessions = new Map<number, Row[]>();
  for (const r of rows) (sessions.get(r.session) ?? sessions.set(r.session, []).get(r.session)!).push(r);
  const errors: number[][] = Array.from({ length: K + 1 }, () => []);
  const durErrors: number[] = [];
  const base = new Date("2026-01-01T00:00:00Z").getTime();
  const at = (min: number) => new Date(base + min * 60_000);

  for (const id of [...sessions.keys()].sort((a, b) => a - b)) {
    const s = sessions.get(id)!.sort((a, b) => a.start - b.start);
    for (let i = 0; i < s.length; i++) {
      const firstTime = p.get(true);
      const revisitTime = p.get(false);
      // 진료 중 환자(i)의 예상 종료 + 준비시간 = 다음 환자 시작 (queueEstimator.ts와 동일)
      const prevFinish = at(s[i].start + (s[i].first ? firstTime : revisitTime) + PREP);
      const waiting = s.slice(i + 1, i + 1 + K); // 대기 중인 다음 K명
      const est = calculateQueueWaitTimes(
        waiting.map((w, j) => ({ ticketId: j, appointmentTime: at(s[i].start), isFirstVisit: w.first })),
        (firstTime + revisitTime) / 2,
        prevFinish,
        10,
        firstTime,
        revisitTime,
        PREP,
      );
      est.forEach((e, j) => {
        const actual = waiting[j].start;
        const predicted = (e.estimatedStartTime.getTime() - base) / 60_000;
        errors[j + 1].push(predicted - actual);
      });
      durErrors.push(p.get(s[i].first) - s[i].dur);
      p.update(s[i].first, s[i].dur); // 진료 완료 → EWMA 갱신
    }
  }
  const mae = (e: number[]) => e.reduce((a, x) => a + Math.abs(x), 0) / e.length;
  const within = (e: number[], m: number) => e.filter((x) => Math.abs(x) <= m).length / e.length;
  const bias = (e: number[]) => e.reduce((a, x) => a + x, 0) / e.length;
  return {
    durMAE: mae(durErrors),
    wait: errors.slice(1).map((e, k) => ({ ahead: k + 1, n: e.length, mae: mae(e), within10: within(e, 10), bias: bias(e) })),
  };
}

const rows = load(process.argv[2] ?? "data/hangu/Data.csv");
const models: Record<string, () => Predictor> = {
  "고정 기본값(초진12/재진8)": () => fixed(12, 8),
  "고정 10분 슬롯": () => fixed(10, 10),
  "고정 15분 슬롯": () => fixed(15, 15),
  "직전 진료시간": lastValue,
  "누적 평균": cumulativeMean,
  "MediQueue 최근 10건 EWMA α=0.3 (현재 기본값)": () => windowedEwma(0.3, 10),
  "최근 30건 EWMA α=0.3": () => windowedEwma(0.3, 30),
  "최근 10건 EWMA α=0.1": () => windowedEwma(0.1, 10),
  "전체 이력 EWMA α=0.3": () => ewma(0.3),
  "전체 이력 EWMA α=0.1": () => ewma(0.1),
  "전체 이력 EWMA α=0.05": () => ewma(0.05),
};
console.log(`진료 ${rows.length}건, 세션 ${new Set(rows.map((r) => r.session)).size}개`);
console.log("모델 | 진료시간 MAE | 1명뒤 MAE | 3명뒤 MAE | 5명뒤 MAE | 5명뒤 ±10분 이내 | 5명뒤 편향(+는 늦게 예측)");
for (const [name, make] of Object.entries(models)) {
  const r = replay(rows, make());
  const f = (x: number) => x.toFixed(2);
  const w = r.wait;
  console.log(`${name} | ${f(r.durMAE)} | ${f(w[0].mae)} | ${f(w[2].mae)} | ${f(w[4].mae)} | ${(w[4].within10 * 100).toFixed(1)}% | ${f(w[4].bias)}`);
}
