// 백엔드 API 호출 및 공통 함수 (README의 API 명세 기준)
if (location.protocol === "file:") {
  location.replace("http://localhost:3000/hospital/" + location.pathname.split("/").pop());
}

async function api(path, options = {}) {
  const res = await fetch(path, {
    headers: { "Content-Type": "application/json", "X-Requested-With": "MediQueue" },
    ...options,
  });
  const body = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(body.error || `요청 실패 (${res.status})`);
  return body.data;
}

const Api = {
  getDoctors: () => api("/api/doctors"),
  getStats: id => api(`/api/doctors/${id}/service-time-stats`),
  checkIn: id => api(`/api/appointments/${id}/check-in`, { method: "POST" }),
  getAppointments: () => api("/api/appointments"),
  updateAppointment: (id, data) => api(`/api/appointments/${id}`, { method: "PATCH", body: JSON.stringify(data) }),
  cancelAppointment: (id) => api(`/api/appointments/${id}`, { method: "DELETE" }),
  getQueue: (doctorId) => api(`/api/doctors/${doctorId}/queue`),
  setQueueStatus: (id, status) => api(`/api/queue-entries/${id}/status`, { method: "PATCH", body: JSON.stringify({ status }) }),
  cancelQueueEntry: (id) => api(`/api/queue-entries/${id}/cancel`, { method: "POST" }),
  call: (id) => api(`/api/queue-entries/${id}/call`, { method: "POST" }),
  disappear: (id) => api(`/api/queue-entries/${id}/disappear`, { method: "POST", body: JSON.stringify({}) }),
  returnToQueue: (id) => api(`/api/queue-entries/${id}/return`, { method: "POST" }),
  subscribeQueue: (doctorId) => new EventSource(`/api/doctors/${doctorId}/stream`),
  getConfig: (doctorId) => api(`/api/algorithm-config/${doctorId}`),
  saveConfig: (doctorId, data) => api(`/api/algorithm-config/${doctorId}`, { method: "PUT", body: JSON.stringify(data) }),
};

// 알고리즘 설정 기본값 (백엔드 DEFAULT_ALGORITHM_CONFIG와 같다)
const DEFAULT_ALGORITHM_CONFIG = {
  firstVisitTime: 12, // 초진 기본시간(분)
  reVisitTime: 8, // 재진 기본시간(분)
  prepTime: 1, // 환자 간 준비시간(분)
  alpha: 0.3, // EWMA 보정 비율
  sampleCount: 10, // 반영할 최근 진료 수
  delayThreshold: 10, // 지연 알림 기준(분)
  reNotifyThreshold: 5, // 추가 지연 재알림(분)
  imminentCount: 2, // 순서 임박 알림(명 전)
};

// 같은 의사에게 진료 완료 이력이 있으면 재진, 없으면 초진 (백엔드 getFirstVisitMap과 같은 기준)
function isFirstVisit(appt, appointments) {
  return !appointments.some(
    (a) =>
      a.id !== appt.id &&
      a.doctorId === appt.doctorId &&
      a.patientId === appt.patientId &&
      a.queueEntry &&
      a.queueEntry.status === "completed",
  );
}

// 초진·재진 EWMA 표시 (service-time-stats 응답, 완료 표본이 없으면 설정 기본시간이라 "기본"을 붙인다)
function fmtEwma(stats) {
  if (!stats) return "—";
  const one = (s) => (s.isDefault ? "기본 " : "") + s.ewmaMinutes + "분";
  // 줄바꿈은 " · "에서만 되도록 나머지는 줄바꿈 없는 공백( )
  return `초진 ${one(stats.firstVisit)} · 재진 ${one(stats.followUp)}`.replace(/기본 /g, "기본 ");
}

// 진료 시작~완료 시간(분)
function serviceMinutes(entry) {
  return (new Date(entry.completedAt) - new Date(entry.startedAt)) / 60000;
}

// 시간 표시
const TZ = "Asia/Seoul";

function fmtTime(value) {
  if (!value) return "—";
  return new Date(value).toLocaleTimeString("ko-KR", { timeZone: TZ, hour: "2-digit", minute: "2-digit", hour12: false });
}

// YYYY-MM-DD (KST)
function dateKey(value) {
  return new Date(value).toLocaleDateString("sv-SE", { timeZone: TZ });
}

// "YYYY-MM-DD" 날짜 계산 (정오 기준이라 시간대 영향 없음)
function keyToDate(key) {
  return new Date(key + "T12:00:00+09:00");
}
function addDays(key, n) {
  const d = keyToDate(key);
  d.setUTCDate(d.getUTCDate() + n);
  return dateKey(d);
}
function weekdayOf(key) {
  return "일월화수목금토"[keyToDate(key).getUTCDay()];
}

// "날짜"
function fmtDateLabel(key) {
  const [, m, d] = key.split("-");
  return `${Number(m)}/${Number(d)} (${weekdayOf(key)})`;
}

function delayText(minutes) {
  return minutes > 0 ? `+${minutes}분` : "정시";
}

// 대기열 상태
const QUEUE_STATUS_LABEL = {
  booked: "예약 · 미도착",
  checked_in: "대기 · 도착",
  disappeared: "부재 처리",
  in_progress: "진료 중",
  completed: "진료 완료",
  cancelled: "취소",
  no_show: "노쇼",
};

// 예약의 화면용 상태 (대기열이 없으면 예약 상태 기준)
function viewStatus(appt) {
  if (appt.status === "cancelled") return "cancelled";
  return appt.queueEntry ? appt.queueEntry.status : "booked";
}

// 상태 필터 그룹 (예약 관리 화면의 요약 카드/필터)
const STATUS_GROUPS = {
  waiting: ["booked", "checked_in"],
  in_progress: ["in_progress"],
  completed: ["completed"],
  cancelled: ["cancelled", "no_show", "disappeared"],
};

function patientName(appt) {
  return appt ? appt.patient.displayName : "—";
}

function escapeHtml(s) {
  return String(s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
}

function fillDoctorSelect(select, doctors, currentId) {
  const preferred = currentId || localStorage.getItem("mq.doctorId");
  select.replaceChildren(...doctors.map(d => new Option(d.department + " · " + d.displayName, d.id)));
  if (doctors.some(d => d.id === preferred)) select.value = preferred;
  return select.value || null;
}
