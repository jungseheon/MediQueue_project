// 예측 알고리즘 설정
// 사용 API: GET /api/appointments(모니터링용 진료 기록), GET /api/doctors(진료실 목록),
//          GET /api/doctors/:id/service-time-stats(현재 초진·재진 EWMA),
//          GET /api/algorithm-config/:doctorId(설정 조회), PUT /api/algorithm-config/:doctorId(설정 저장)

const state = {
  appointments: [],
  doctorId: null,
  stats: null,
  saved: { ...DEFAULT_ALGORITHM_CONFIG }, // 서버에 저장된 설정
  period: "today", // today | week
};

const $ = (id) => document.getElementById(id);
const form = $("configForm");
const FIELDS = Object.keys(DEFAULT_ALGORITHM_CONFIG);

// ---------- 데이터 불러오기 ----------
let loadVersion = 0;
const saveButton = form.querySelector('button[type="submit"]');
async function load() {
  const version = ++loadVersion;
  saveButton.disabled = true;
  state.stats = null;
  try {
    const [appointments, doctors] = await Promise.all([Api.getAppointments(), Api.getDoctors()]);
    if (version !== loadVersion) return;
    state.appointments = appointments;
    state.doctorId = fillDoctorSelect($("doctorSelect"), doctors, state.doctorId);
    if (state.doctorId) {
      const [config, stats] = await Promise.all([Api.getConfig(state.doctorId), Api.getStats(state.doctorId)]);
      if (version !== loadVersion) return;
      state.stats = stats;
      saveButton.disabled = false;
      state.saved = { ...DEFAULT_ALGORITHM_CONFIG, ...config };
      fillForm(state.saved);
    }
    renderMonitor();
  } catch (e) {
    alert("데이터를 불러오지 못했습니다: " + e.message);
  }
}

// ---------- 설정 폼 ----------
function fillForm(config) {
  // 저장된 값이 선택지에 없으면 추가 (예: 최근 15명)
  const select = form.elements.sampleCount;
  if (![...select.options].some((o) => Number(o.value) === config.sampleCount)) {
    select.add(new Option(`최근 ${config.sampleCount}명`, config.sampleCount));
  }
  FIELDS.forEach((f) => (form.elements[f].value = config[f]));
  syncAlpha(config.alpha);
}

function readForm() {
  return Object.fromEntries(FIELDS.map((f) => [f, Number(form.elements[f].value)]));
}

// 슬라이더 ↔ 직접 입력 값 맞추기
function syncAlpha(value) {
  $("alphaRange").value = value;
  form.elements.alpha.value = value;
  $("alphaValue").textContent = Number(value).toFixed(2);
}
$("alphaRange").oninput = (e) => syncAlpha(e.target.value);
form.elements.alpha.oninput = (e) => {
  $("alphaRange").value = e.target.value;
  $("alphaValue").textContent = Number(e.target.value).toFixed(2);
};

// 저장: 백엔드가 범위를 다시 검사하고, 잘못된 값이면 오류 메시지를 보여준다
form.onsubmit = async (e) => {
  e.preventDefault();
  try {
    if (saveButton.disabled || !state.doctorId) return;
    const version = loadVersion;
    saveButton.disabled = true;
    const saved = await Api.saveConfig(state.doctorId, readForm());
    if (version !== loadVersion) return;
    state.saved = { ...DEFAULT_ALGORITHM_CONFIG, ...saved };
    fillForm(state.saved);
    await load();
    alert("저장되었습니다. 이후 대기시간 계산에 적용됩니다.");
  } catch (err) {
    alert("저장하지 못했습니다: " + err.message);
    await load();
  }
};

// 초기화: 폼만 기본값으로 바꾸고, 저장을 눌러야 적용된다
$("btnReset").onclick = () => {
  fillForm(DEFAULT_ALGORITHM_CONFIG);
  alert("기본값으로 바꿨습니다. 저장을 눌러야 적용됩니다.");
};

// ---------- 모니터링 ----------
// 선택한 의사의 완료 진료 전체로 EWMA 변화를 백엔드(진료 완료 시 EWMA 갱신)와 같은 방식으로 다시 계산한다.
// - 환자가 이 의사에게 처음 완료한 진료가 초진, 그 뒤는 재진
// - 진료시간은 분 단위 반올림(최소 1분), 시작·완료 날짜가 다른 진료는 EWMA에 넣지 않음
// - 같은 유형의 최근 sampleCount건을 설정의 초진·재진 기본시간에서 시작해 α로 계산
// before: 그 환자 진료 전 EWMA(= 예측값), after: 진료 완료 후 EWMA
function ewmaHistory() {
  const cfg = state.saved;
  const done = state.appointments
    .filter((a) => a.doctorId === state.doctorId && a.queueEntry && a.queueEntry.status === "completed" && a.queueEntry.startedAt && a.queueEntry.completedAt)
    .sort((a, b) => new Date(a.queueEntry.completedAt) - new Date(b.queueEntry.completedAt));

  const seen = new Set();
  const samples = { first: [], re: [] };
  const ewmaOf = (type) =>
    samples[type]
      .slice(-cfg.sampleCount)
      .reduce((v, m) => Number((cfg.alpha * m + (1 - cfg.alpha) * v).toFixed(1)), type === "first" ? cfg.firstVisitTime : cfg.reVisitTime);

  return done.map((a) => {
    const type = seen.has(a.patientId) ? "re" : "first";
    seen.add(a.patientId);
    const minutes = serviceMinutes(a.queueEntry);
    const before = ewmaOf(type);
    if (dateKey(a.queueEntry.startedAt) === dateKey(a.queueEntry.completedAt)) samples[type].push(Math.max(1, Math.round(minutes)));
    return { appt: a, type, minutes, before, after: ewmaOf(type) };
  });
}

// 선택한 기간에 완료된 진료만
function completedVisits() {
  const today = dateKey(new Date());
  const from = state.period === "today" ? today : addDays(today, -6);
  return ewmaHistory().filter((v) => dateKey(v.appt.queueEntry.completedAt) >= from);
}

function renderMonitor() {
  const cfg = state.saved;
  const tAvg = (cfg.firstVisitTime + cfg.reVisitTime) / 2;
  const visits = completedVisits();

  // 예측 오차: 진료 전 EWMA(예측)와 실제 진료시간 차이의 평균
  const errors = visits.map((v) => Math.abs(v.minutes - v.before));
  const last = visits[visits.length - 1];

  $("monitorTitle").textContent = window.innerWidth <= 768 ? `모니터링 · ${state.period === "today" ? "오늘" : "최근 7일"}` : "모니터링";
  $("mAvg").textContent = `${tAvg.toFixed(1)}분`;
  $("mEwma").textContent = fmtEwma(state.stats);
  $("mLast").textContent = last ? `${Math.round(last.minutes)}분` : "—";
  $("mError").textContent = errors.length ? `±${(errors.reduce((s, v) => s + v, 0) / errors.length).toFixed(1)}분` : "—";

  renderChart(visits, tAvg);
}

// 환자별 실제 진료시간 막대 + EWMA 선 + Tavg 점선 (SVG)
function renderChart(visits, tAvg) {
  if (!visits.length) {
    $("chart").innerHTML = `<div class="empty">기간 내 완료된 진료가 없습니다.</div>`;
    return;
  }
  const W = 600, H = 220, pad = 24, bottom = 40;
  const max = Math.max(tAvg, ...visits.map((v) => Math.max(v.minutes, v.after))) * 1.2;
  const y = (v) => H - bottom - (v / max) * (H - bottom - pad);
  const slot = (W - pad * 2) / visits.length;
  const barW = Math.min(40, slot * 0.6);
  const cx = (i) => pad + slot * i + slot / 2;

  const bars = visits
    .map((v, i) => {
      const x = cx(i) - barW / 2;
      return `<rect x="${x}" y="${y(v.minutes)}" width="${barW}" height="${H - bottom - y(v.minutes)}" fill="#ccc" />
        <text x="${cx(i)}" y="${y(v.minutes) - 4}" font-size="11" text-anchor="middle">${Math.round(v.minutes)}</text>
        <text x="${cx(i)}" y="${H - bottom + 14}" font-size="10" text-anchor="middle" fill="#666">${v.type === "first" ? "초진" : "재진"}</text>`;
    })
    .join("");

  // EWMA 선: 각 진료가 끝난 뒤의 EWMA (그 환자 유형의 값)
  const points = visits.map((v, i) => `${cx(i)},${y(v.after)}`).join(" ");
  const dots = visits.map((v, i) => `<circle cx="${cx(i)}" cy="${y(v.after)}" r="3" fill="#1a1a1a"><title>EWMA ${v.after}분</title></circle>`).join("");
  const lastV = visits[visits.length - 1];

  $("chart").innerHTML = `<svg viewBox="0 0 ${W} ${H}" width="100%" role="img" aria-label="환자별 실제 진료시간, EWMA, Tavg">
    <line x1="${pad}" y1="${H - bottom}" x2="${W - pad}" y2="${H - bottom}" stroke="#999" />
    ${bars}
    <line x1="${pad}" y1="${y(tAvg)}" x2="${W - pad}" y2="${y(tAvg)}" stroke="#666" stroke-dasharray="5 4" />
    <text x="${pad}" y="${y(tAvg) - 4}" font-size="11">Tavg ${tAvg.toFixed(1)}분</text>
    <polyline points="${points}" fill="none" stroke="#1a1a1a" stroke-width="2" />
    ${dots}
    <text x="${W - pad}" y="${H - 8}" font-size="11" text-anchor="end" font-weight="700">마지막 EWMA ${lastV.after}분 (${lastV.type === "first" ? "초진" : "재진"})</text>
  </svg>`;
}

document.querySelectorAll("[data-period]").forEach((btn) => {
  btn.onclick = () => {
    state.period = btn.dataset.period;
    document.querySelectorAll("[data-period]").forEach((b) => b.classList.toggle("active", b === btn));
    renderMonitor();
  };
});

// 진료실 변경 (대시보드와 같은 선택을 공유)
$("doctorSelect").onchange = (e) => {
  state.doctorId = e.target.value;
  localStorage.setItem("mq.doctorId", state.doctorId);
  load();
};

load();
