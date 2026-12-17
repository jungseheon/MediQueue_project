import fs from "node:fs";
import path from "node:path";
import { describe, it, expect } from "vitest";
import { calculateEWMA, calculateQueueWaitTimes } from "../../src/services/calculator";

interface CsvSessionRow {
  session: number;
  visitNo: number;
  servTimeSec: number;
}

interface ReplaySummary {
  count: number;
  overallMae: number;
  firstVisitMae: number;
  revisitMae: number;
  alertCount: number;
}

function loadCsvRows(csvPath: string): CsvSessionRow[] {
  const raw = fs.readFileSync(csvPath, "utf8").trim();
  const [headerLine, ...lines] = raw.split(/\r?\n/);
  const headers = headerLine.split(",");

  const idxSession = headers.indexOf("Session");
  const idxVisitNo = headers.indexOf("Visit.No");
  const idxServTime = headers.indexOf("ServTime");

  const rows: CsvSessionRow[] = [];
  for (const line of lines) {
    if (!line.trim()) continue;
    const cols = line.split(",");
    const session = Number(cols[idxSession]);
    const visitNo = Number(cols[idxVisitNo]);
    const servTimeSec = Number(cols[idxServTime]);

    if (!Number.isFinite(session) || !Number.isFinite(servTimeSec) || servTimeSec <= 0) {
      continue;
    }
    rows.push({ session, visitNo, servTimeSec });
  }
  return rows;
}

function calcMean(values: number[]): number {
  if (values.length === 0) return 0;
  return values.reduce((acc, v) => acc + v, 0) / values.length;
}

/**
 * 세션 단위로 환자를 순차 재생하며 초진/재진 EWMA 분리 갱신 및 대기열 연쇄 계산을 검증한다.
 */
function runExpandedCsvReplay(csvPath: string, alpha: number): ReplaySummary {
  const rows = loadCsvRows(csvPath);
  const bySession = new Map<number, CsvSessionRow[]>();

  for (const row of rows) {
    const bucket = bySession.get(row.session) ?? [];
    bucket.push(row);
    bySession.set(row.session, bucket);
  }

  const allErrors: number[] = [];
  const firstVisitErrors: number[] = [];
  const revisitErrors: number[] = [];
  let alertCount = 0;

  for (const [, sessionRows] of bySession) {
    // 세션 시작 시 초진/재진 EWMA 초기값(10분) 설정
    let firstVisitEwma = 10;
    let revisitEwma = 10;
    const baseTime = new Date("2026-12-01T09:00:00+09:00");

    for (let i = 0; i < sessionRows.length; i++) {
      const current = sessionRows[i];
      const isFirstVisit = current.visitNo === 1;
      const actualMinutes = current.servTimeSec / 60;
      const predictedMinutes = isFirstVisit ? firstVisitEwma : revisitEwma;
      const absError = Math.abs(actualMinutes - predictedMinutes);

      allErrors.push(absError);
      if (isFirstVisit) {
        firstVisitErrors.push(absError);
      } else {
        revisitErrors.push(absError);
      }

      // 남은 대기자가 있을 때 연쇄 대기시간 및 알림 판별 검증
      const remaining = sessionRows.slice(i + 1);
      if (remaining.length > 0) {
        const now = new Date(baseTime.getTime() + i * 10 * 60_000);
        const items = remaining.map((r, idx) => ({
          ticketId: idx + 1,
          appointmentTime: new Date(baseTime.getTime() + (i + 1 + idx) * 10 * 60_000),
          isFirstVisit: r.visitNo === 1,
        }));
        const avgDuration = (firstVisitEwma + revisitEwma) / 2;
        const results = calculateQueueWaitTimes(items, avgDuration, now, 10);
        alertCount += results.filter((item) => item.isAlertTriggered).length;
      }

      // 진료 완료 후 해당 유형(초진/재진)의 EWMA 갱신
      if (isFirstVisit) {
        firstVisitEwma = calculateEWMA(firstVisitEwma, actualMinutes, alpha);
      } else {
        revisitEwma = calculateEWMA(revisitEwma, actualMinutes, alpha);
      }
    }
  }

  return {
    count: allErrors.length,
    overallMae: calcMean(allErrors),
    firstVisitMae: calcMean(firstVisitErrors),
    revisitMae: calcMean(revisitErrors),
    alertCount,
  };
}

describe("HospitalOPD Data.csv 확장 재생 검증", () => {
  const csvPath = path.resolve(process.cwd(), "data/HospitalOPD/Data.csv");

  it("초진/재진 분리 EWMA와 대기열 연쇄 계산을 수행하고 α=0.1과 α=0.3 지표를 비교한다", () => {
    const res01 = runExpandedCsvReplay(csvPath, 0.1);
    const res03 = runExpandedCsvReplay(csvPath, 0.3);

    console.log(
      `[CSV Replay alpha=0.1] count=${res01.count}, MAE=${res01.overallMae.toFixed(4)}m (초진=${res01.firstVisitMae.toFixed(4)}m, 재진=${res01.revisitMae.toFixed(4)}m), alerts=${res01.alertCount}`,
    );
    console.log(
      `[CSV Replay alpha=0.3] count=${res03.count}, MAE=${res03.overallMae.toFixed(4)}m (초진=${res03.firstVisitMae.toFixed(4)}m, 재진=${res03.revisitMae.toFixed(4)}m), alerts=${res03.alertCount}`,
    );

    expect(res01.count).toBeGreaterThan(0);
    expect(res01.overallMae).toBeGreaterThan(0);
    expect(res03.overallMae).toBeGreaterThan(0);
    expect(res01.overallMae).toBeLessThan(res03.overallMae);
  });
});