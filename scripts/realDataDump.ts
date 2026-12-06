/**
 * dump.sql의 실데이터 구간 생성 (npx tsx scripts/realDataDump.ts > /tmp/realdata.sql)
 *
 * data/hangu/Data.csv(실제 외래 진료 6,637건, data/hangu/SOURCE.md)를 MediQueue DB 형식으로 바꾼다.
 * - 의사 31번 1명 = Hangu 클리닉 의사
 * - 예약·대기표: 최근 RECENT_SESSIONS개 세션만 진료 완료 기록으로 넣는다
 *   (예약 목록 API가 페이지 없이 전부 내려주므로 6,637건을 다 넣으면 병원 화면이 무거워진다)
 * - service_time_stats: 넣은 기록으로 서비스가 진료 완료 때 계산하는 것과 같은 값
 *   (초진 = 이 의사에게 처음 완료한 진료, 종류별 최근 10건의 분 단위 진료시간, α=0.3, 초기 12/8분)
 *
 * 원본 그대로: 진료 순서, 요일, 오전/오후, 진료 시작 시각(시:분:초), 진료시간(ServTime), 환자 ID
 * 원본에 없어 만든 값: 날짜(원본은 월·요일만 있음 → 2026년 11월의 같은 요일로 옮김),
 *   예약 시각(진료 시작을 10분 단위로 내림), 도착 시각(없음 → NULL)
 */
import { readFileSync } from "node:fs";
import { calculateEWMA } from "../src/services/calculator";

const CSV = "data/hangu/Data.csv";
const DOCTOR_ID = 31;
const FIRST_PATIENT_ID = 36;
const FIRST_APPOINTMENT_ID = 33;
const FIRST_QUEUE_ENTRY_ID = 44;
const RECENT_SESSIONS = 10;
const LAST_DATE = "2026-11-27"; // 가장 최근 세션이 들어갈 수 있는 마지막 날짜(KST)
const STATS_UPDATED_AT = "2026-11-27 09:00:00+00";

type Row = { id: string; session: number; dow: string; ampm: string; start: string; serv: number };

const [header, ...lines] = readFileSync(CSV, "utf8").trim().split(/\r?\n/);
const col = Object.fromEntries(header.split(",").map((h, i) => [h, i]));
const rows: Row[] = lines.map((line) => {
  const c = line.split(",");
  return {
    id: c[col.ID],
    session: Number(c[col.Session]),
    dow: c[col.DayOfWeek],
    ampm: c[col.AM_PM],
    start: c[col.StartTime],
    serv: Number(c[col.ServTime]),
  };
});
const secs = (t: string) => { const [h, m, s] = t.split(":").map(Number); return h * 3600 + m * 60 + s; };
rows.sort((a, b) => a.session - b.session || secs(a.start) - secs(b.start));

// 2. 최근 세션 날짜 배정: 뒤에서부터 같은 요일의 날짜를 찾는다 (오전·오후 세션은 같은 날 가능)
const sessionIds = [...new Set(rows.map((r) => r.session))].slice(-RECENT_SESSIONS);
const DOW = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];
const sessionDate = new Map<number, string>();
let cursor = new Date(`${LAST_DATE}T00:00:00Z`);
let lastAssigned: { date: string; ampm: string } | null = null;
for (const id of [...sessionIds].reverse()) {
  const first = rows.find((r) => r.session === id)!;
  // 뒤에서부터 보므로, 오후 세션 앞의 오전 세션만 같은 날에 두고 나머지는 하루 이상 앞으로
  if (lastAssigned && !(lastAssigned.ampm === "afternoon" && first.ampm === "morning")) {
    cursor = new Date(cursor.getTime() - 86_400_000);
  }
  while (DOW[cursor.getUTCDay()] !== first.dow) cursor = new Date(cursor.getTime() - 86_400_000);
  const date = cursor.toISOString().slice(0, 10);
  sessionDate.set(id, date);
  lastAssigned = { date, ampm: first.ampm };
}

// KST 날짜 + 시각(초) → UTC timestamptz 문자열
const kst = (date: string, seconds: number) => {
  const t = new Date(`${date}T00:00:00+09:00`).getTime() + seconds * 1000;
  return new Date(t).toISOString().replace("T", " ").replace(".000Z", "+00");
};

const recent = rows.filter((r) => sessionDate.has(r.session));
const patientIds = [...new Set(recent.map((r) => r.id))];
const patientNo = new Map(patientIds.map((id, i) => [id, FIRST_PATIENT_ID + i]));

// 서비스와 같은 방식의 EWMA (queueRoutes.ts 진료 완료 + recentVisitMinutes)
// queueEstimator.ts의 DEFAULT_ALGORITHM_CONFIG와 같은 값 (그 파일은 DB 연결을 불러오므로 import하지 않음)
const ALPHA = 0.3;
const SAMPLE_COUNT = 10;
const DEFAULT_MINUTES = { first: 12, follow: 8 };
const seen = new Set<string>();
const minutes = { first: [] as number[], follow: [] as number[] };
for (const r of recent) {
  const isFirst = !seen.has(r.id); // 이 의사에게 처음 완료한 진료 = 초진
  seen.add(r.id);
  (isFirst ? minutes.first : minutes.follow).push(Math.max(1, Math.round(r.serv / 60)));
}
const stat = (list: number[], initial: number) => ({
  ewma: list.slice(-SAMPLE_COUNT).reduce((value, m) => calculateEWMA(value, m, ALPHA), initial),
  n: list.length,
});
const stats = { first: stat(minutes.first, DEFAULT_MINUTES.first), follow: stat(minutes.follow, DEFAULT_MINUTES.follow) };

const out: string[] = [];
out.push("--");
out.push(`-- 실데이터: Hangu 외래 클리닉 진료 기록 (data/hangu/SOURCE.md, CC BY-NC-SA 4.0)`);
out.push(`-- scripts/realDataDump.ts로 생성. 전체 ${rows.length}건 중 최근 ${RECENT_SESSIONS}개 세션(${recent.length}건)을 의사 ${DOCTOR_ID}번 진료 완료 기록으로 넣었다.`);
out.push(`-- 진료 시작 시각·진료시간은 원본 그대로이고, 날짜·예약 시각은 원본에 없어 만든 값이다. 도착 시각은 없어서 비워 두었다.`);
out.push("--");
out.push("");
out.push("COPY public.doctors (id, display_name, department) FROM stdin;");
out.push(`${DOCTOR_ID}\t실데이터 의사 (Hangu 외래)\t한방 외래`);
out.push("\\.");
out.push("");
out.push("COPY public.patients (id, display_name) FROM stdin;");
for (const id of patientIds) out.push(`${patientNo.get(id)}\t실데이터 환자 ${id}`);
out.push("\\.");
out.push("");
const appts: string[] = [];
const entries: string[] = [];
recent.forEach((r, i) => {
  const date = sessionDate.get(r.session)!;
  const start = secs(r.start);
  const scheduled = Math.floor(start / 600) * 600;
  appts.push(`${FIRST_APPOINTMENT_ID + i}\t${DOCTOR_ID}\t${patientNo.get(r.id)}\t${kst(date, scheduled)}\tbooked`);
  entries.push(
    `${FIRST_QUEUE_ENTRY_ID + i}\t${FIRST_APPOINTMENT_ID + i}\t0\tcompleted\t\\N\t\\N\t${kst(date, start)}\t${kst(date, start + r.serv)}`,
  );
});
out.push("COPY public.appointments (id, doctor_id, patient_id, scheduled_at, status) FROM stdin;", ...appts, "\\.", "");
out.push(
  "COPY public.queue_entries (id, appointment_id, queue_position, status, checked_in_at, called_at, started_at, completed_at) FROM stdin;",
  ...entries,
  "\\.",
  "",
);
out.push("COPY public.service_time_stats (doctor_id, service_type, ewma_minutes, sample_count, updated_at) FROM stdin;");
out.push(`${DOCTOR_ID}\t초진\t${stats.first.ewma.toFixed(2)}\t${stats.first.n}\t${STATS_UPDATED_AT}`);
out.push(`${DOCTOR_ID}\t재진\t${stats.follow.ewma.toFixed(2)}\t${stats.follow.n}\t${STATS_UPDATED_AT}`);
out.push("\\.");
out.push("");
out.push(`-- 시퀀스: appointments ${FIRST_APPOINTMENT_ID + recent.length - 1}, doctors ${DOCTOR_ID}, patients ${FIRST_PATIENT_ID + patientIds.length - 1}, queue_entries ${FIRST_QUEUE_ENTRY_ID + recent.length - 1}`);
console.log(out.join("\n"));
