type Rules = Map<string, string[]>;
const validTime = /^(?:[01]\d|2[0-3]):[0-5]\d$/;

// 기관 또는 의사별 날짜·요일 예외. 빈 배열은 휴진이며 기관 휴진은 의사가 해제할 수 없다.
export function parseCalendar(raw = "{}"): Rules {
  const input: unknown = JSON.parse(raw);
  if (!input || typeof input !== "object" || Array.isArray(input)) throw new Error("Invalid CLINIC_CALENDAR");
  const rules: Rules = new Map();
  for (const [key, times] of Object.entries(input)) {
    const match = /^(clinic|[1-9]\d*):(Sun|Mon|Tue|Wed|Thu|Fri|Sat|\d{4}-\d{2}-\d{2})$/.exec(key);
    if (!match || !Array.isArray(times) || !times.every(t => typeof t === "string" && validTime.test(t))) {
      throw new Error(`Invalid CLINIC_CALENDAR rule: ${key}`);
    }
    const day = match[2];
    if (day.length === 10) {
      const date = new Date(day + "T12:00:00Z");
      if (!Number.isFinite(+date) || date.toISOString().slice(0, 10) !== day) throw new Error(`Invalid calendar date: ${day}`);
    }
    rules.set(key, [...new Set<string>(times)].sort());
  }
  return rules;
}

export function resolveBookingDay(rules: Rules, doctor: bigint, day: string, fallback: string[]) {
  const weekday = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"][new Date(day + "T12:00:00Z").getUTCDay()];
  const get = (scope: string) => rules.get(`${scope}:${day}`) ?? rules.get(`${scope}:${weekday}`);
  const clinic = get("clinic");
  const personal = get(String(doctor));
  return {
    times: clinic && personal ? personal.filter(time => clinic.includes(time)) : personal ?? clinic ?? fallback,
    restricted: clinic !== undefined || personal !== undefined,
  };
}
