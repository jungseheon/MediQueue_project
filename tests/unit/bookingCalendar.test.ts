import { describe, expect, it } from "vitest";
import { parseCalendar, resolveBookingDay } from "../../src/services/bookingCalendar";

describe("의사·기관별 예약 달력", () => {
  const defaults = ["13:00"];
  const rules = parseCalendar(JSON.stringify({
    "clinic:Sun": [], "clinic:Mon": ["09:00", "10:00"], "2:Mon": ["10:00", "11:00"],
    "2:2026-12-14": ["09:00"], "2:Sun": ["10:00"],
  }));
  it("의사 예외도 기관 휴진을 해제하지 않는다", () => {
    expect(resolveBookingDay(rules, 2n, "2026-12-13", defaults).times).toEqual([]);
  });
  it("특정 날짜가 요일보다 우선하고 기관 근무시간 안에서만 개방한다", () => {
    expect(resolveBookingDay(rules, 2n, "2026-12-14", defaults).times).toEqual(["09:00"]);
    expect(resolveBookingDay(rules, 2n, "2026-12-21", defaults).times).toEqual(["10:00"]);
    expect(resolveBookingDay(rules, 2n, "2026-12-15", defaults)).toEqual({ times: defaults, restricted: false });
  });
  it.each(['{"clinic:2026-02-30":[]}', '{"clinic:Mon":["25:00"]}', '{"bad":[]}', '[]'])("잘못된 설정은 시작 전에 거부한다", raw => {
    expect(() => parseCalendar(raw)).toThrow();
  });
});
