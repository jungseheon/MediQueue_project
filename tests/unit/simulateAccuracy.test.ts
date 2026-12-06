import { describe, it, expect } from "vitest";
import { simulate } from "../../scripts/simulateAccuracy";

const mae = (errors: number[]) => errors.reduce((s, e) => s + e, 0) / errors.length;

describe("예측 정확도 시뮬레이션", () => {
  it("같은 시드면 같은 결과", () => {
    expect(mae(simulate(1, 5, 0.3).ewma.errors)).toBe(mae(simulate(1, 5, 0.3).ewma.errors));
  });

  it("EWMA 방식의 평균 오차가 고정 시간·단순 평균 방식보다 작다", () => {
    const stats = simulate(7, 20, 0.3);
    expect(mae(stats.ewma.errors)).toBeLessThan(mae(stats.fixed.errors));
    expect(mae(stats.fixed.errors)).toBeLessThan(mae(stats.simple.errors));
  });
});
