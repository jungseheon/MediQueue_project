import { splitKst, today, nowTime, shiftDate, formatDate, buildHospitals, searchHospitals, fromApi, applyWait, isCheckedIn, available, validate, VISIT_TYPES, visitTypeLabel, suggestVisitType, detectAlerts, isImminent } from './model.mjs';
import { api, streamUrl } from './api.mjs';

// ---------- 상태 ----------
const settingsKey = 'mediqueue-patient-settings';
let settings = { delay: true, soon: true };
try {
  const saved = JSON.parse(localStorage.getItem(settingsKey));
  if (typeof saved?.delay === 'boolean' && typeof saved?.soon === 'boolean') settings = saved;
} catch { /* 저장소를 못 쓰면 기본값 */ }

let hospitals = [];                                                  // 의사 목록 API로 만든 병원 목록
let patient = null;                                                  // 현재 환자 정보
let appointments = [];
let load = { status: 'loading', error: '' };                       // 의사·환자·내 예약 불러오기 상태
let slots = { doctorId: null, status: 'idle', error: '', items: [] }; // 선택한 의사의 예약 현황
let busy = false;                                                    // 예약·변경·취소 요청 중
let draft = { hospitalId: null, doctorId: null, date: today(), time: '', visitType: 'first_visit' }; // 의사 목록을 받은 뒤 첫 병원으로 채움
// 지연·임박 알림 기록 (최신순)과 예약별 마지막 대기 정보.
// 공용 단말에 진료 알림을 저장하지 않는다. 구 버전의 공용 키도 폐기한다.
try { sessionStorage.removeItem('mediqueue-patient-alerts'); } catch { /* 저장소 미지원 */ }
let alertLog = [];
let lastEstimates = {};
let editingId = null;
let query = '';
let tab = 'today';

const main = document.querySelector('main');
const dialog = document.querySelector('dialog');

// ---------- 공통 ----------
const escapeHtml = value => String(value ?? '').replace(/[&<>"']/g, char => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[char]);
const byTime = (first, second) => `${first.date}${first.time}`.localeCompare(`${second.date}${second.time}`);
const ongoing = item => item.status === 'active' && item.queueStatus === 'in_progress';
const isToday = item => item.date === today() || ongoing(item);
const upcoming = () => appointments.filter(item => item.status === 'active' && (item.date >= today() || ongoing(item))).sort(byTime);
const hospitalOf = id => hospitals.find(hospital => hospital.id === id);
const doctorName = (hospital, id) => hospital?.doctors.find(doctor => doctor.id === id)?.name ?? '';
const button = (text, action, id = '', primary = false, disabled = false) =>
  `<button class="${primary ? 'primary' : ''}" data-action="${action}" data-id="${escapeHtml(id)}" ${disabled ? 'disabled' : ''}>${text}</button>`;

let noticeTimer;
function notify(message, duration = 3000) {
  const notice = document.querySelector('#notice');
  notice.textContent = '';
  clearTimeout(noticeTimer);
  requestAnimationFrame(() => { notice.textContent = message; });
  noticeTimer = setTimeout(() => { notice.textContent = ''; }, duration);
}

function saveSettings() {
  try { localStorage.setItem(settingsKey, JSON.stringify(settings)); } catch { notify('설정을 저장할 수 없어 이번 화면에서만 유지됩니다.'); }
}

// ---------- 서버 통신 ----------
// 선택한 병원·담당의가 목록에 없으면 첫 병원의 첫 담당의로 맞춘다.
function syncDraft() {
  const hospital = hospitalOf(draft.hospitalId);
  if (hospital?.doctors.some(doctor => doctor.id === draft.doctorId)) return;
  const first = hospital ?? hospitals[0];
  draft = { ...draft, hospitalId: first?.id ?? null, doctorId: first?.doctors[0]?.id ?? null, time: '' };
  draft.visitType = suggestVisitType(appointments, draft.doctorId);
}

// 의사 목록, 환자 정보, 내 예약을 불러온다.
// quiet: 자동 갱신용. 로딩 표시 없이 바꾸고, 실패하면 기존 화면을 유지한다.
let loadVersion = 0;
function resetPatient() {
  patient = null; appointments = []; hospitals = []; lastEstimates = {}; alertLog = []; editingId = null;
  draft = { hospitalId: null, doctorId: null, date: today(), time: '', visitType: 'first_visit' };
  slots = { doctorId: null, status: 'idle', items: [] };
  for (const source of streams.values()) source.close();
  streams.clear(); live = 'off'; clearTimeout(refreshTimer); pendingRefresh = false;
  clearTimeout(noticeTimer); document.querySelector('#notice').textContent = '';
  query = ''; tab = 'today'; dialog.close();
  load = { status: 'loading', error: '' };
  render();
}
async function loadAppointments({ quiet = false } = {}) {
  const version = ++loadVersion;
  if (!quiet) {
    load = { status: 'loading', error: '' };
    render();
  }
  try {
    const [doctors, me] = await Promise.all([api.doctors(), api.patient()]);
    if (version !== loadVersion) return;
    if (patient && patient.id !== me.id) resetPatient();
    const clinicList = me.clinic ? [{ ...me.clinic, id: 'clinic', doctorIds: doctors.map(doctor => doctor.id) }] : undefined;
    const clinics = buildHospitals(doctors, clinicList);
    const mine = await api.myAppointments(me.id);
    const items = await attachEstimates(mine.map(item => fromApi(item, clinics)));
    if (version !== loadVersion) return;
    const previous = appointments;
    hospitals = clinics;
    patient = me;
    appointments = items;
    syncDraft();
    load = { status: 'ready', error: '' };
    announce(previous, items);
    syncStreams();
  } catch (error) {
    if (version !== loadVersion) return;
    if (error.status === 401 || error.status === 403) {
      resetPatient();
    } else if (quiet) return;
    load = { status: 'error', error: error.message };
  }
  render();
}

// 오늘 체크인한 예약은 환자용 대기 정보 API로 순번·예상 진료 시각을 가져온다.
// 한 건이 실패해도 나머지는 표시한다(실패한 건은 '계산 중').
async function attachEstimates(list) {
  const targets = list.filter(item => item.status === 'active' && item.date === today() && isCheckedIn(item));
  const results = await Promise.allSettled(targets.map(item => api.wait(item.id)));
  const waits = new Map(targets.map((item, index) => [item.id, results[index]]));
  return list.map(item => {
    const result = waits.get(item.id);
    return result?.status === 'fulfilled' ? applyWait(item, result.value) : item;
  });
}

// ---------- 실시간 갱신 ----------
// 본인의 오늘 예약과 미종료 진료의 스트림을 구독한다.
// 스트림을 쓸 수 없으면(연결 실패, 권한 없음) 30초마다 새로고침한다.
const streams = new Map(); // appointmentId → EventSource
let live = 'off';          // 'live' 실시간 연결 | 'connecting' 연결 중 | 'polling' 자동 새로고침 | 'off' 오늘 예약 없음
let refreshTimer = null;
let pendingRefresh = false; // 입력 중이라 미룬 갱신

const currentPage = () => location.hash.slice(1) || 'home';
// 예약 화면에서 입력 중이거나 확인 창이 열려 있으면 화면을 바꾸지 않는다.
const canRefreshNow = () => !(document.hidden || busy || dialog.open || currentPage() === 'search' || load.status !== 'ready');

function requestRefresh() {
  clearTimeout(refreshTimer);
  refreshTimer = setTimeout(() => { // 연속 이벤트를 한 번으로 묶는다
    if (!canRefreshNow()) { pendingRefresh = true; return; }
    pendingRefresh = false;
    loadAppointments({ quiet: true });
  }, 300);
}

function flushPendingRefresh() {
  if (pendingRefresh) requestRefresh();
}

function updateLive() {
  const sources = [...streams.values()];
  let next = 'off';
  if (sources.length) {
    if (sources.every(source => source.readyState === EventSource.OPEN)) next = 'live';
    else if (sources.some(source => source.readyState === EventSource.CLOSED)) next = 'polling';
    else next = 'connecting';
  }
  if (next === live) return;
  live = next;
  if (currentPage() !== 'search' && load.status === 'ready') render();
}

function openStream(appointmentId) {
  const source = new EventSource(streamUrl(appointmentId));
  source.onopen = updateLive;
  source.onerror = updateLive; // 끊기면 브라우저가 자동으로 다시 연결한다. 권한 오류 등으로 닫히면 'polling'
  source.onmessage = event => {
    let data;
    try { data = JSON.parse(event.data); } catch { return; }
    if (data.type === 'CONNECTED') {
      requestRefresh(); // 첫 조회와 구독 사이 또는 재연결 중 놓친 변경도 반영한다.
      updateLive();
      return;
    }
    requestRefresh(); // QUEUE_UPDATED, PATIENT_CALLED 등 대기열이 바뀌었다는 신호
  };
  return source;
}

function syncStreams() {
  const wanted = typeof EventSource === 'undefined' ? [] : appointments.filter(a => a.status === 'active' && isToday(a)).map(a => a.id);
  for (const [id, source] of streams) {
    if (!wanted.includes(id)) { source.close(); streams.delete(id); }
  }
  for (const id of wanted) {
    const existing = streams.get(id);
    if (existing && existing.readyState !== EventSource.CLOSED) continue;
    existing?.close();
    streams.set(id, openStream(id));
  }
  updateLive();
}

// 실시간 연결이 없으면 30초마다, 연결돼 있어도 놓친 이벤트 대비로 2분마다 새로고침
const POLL_MS = 30_000;
let pollTick = 0;
setInterval(() => {
  pollTick += 1;
  if (live === 'live' && pollTick % 4 !== 0) return;
  if (canRefreshNow()) loadAppointments({ quiet: true });
  else pendingRefresh = true;
}, POLL_MS);

document.addEventListener('visibilitychange', () => {
  if (!document.hidden) { void loadAppointments({ quiet: true }); flushPendingRefresh(); }
});
dialog.addEventListener('close', flushPendingRefresh);

// ---------- 지연·임박 알림 ----------
// 이전 대기 정보와 비교해 새로 생긴 알림만 띄운다. 알림 설정에서 끈 종류는 띄우지 않는다.
function announce(previous, items) {
  const before = new Map(Object.entries(lastEstimates));
  for (const item of previous) if (item.estimate) before.set(item.id, item.estimate);
  const fresh = [];
  for (const item of items) {
    if (item.status !== 'active' || item.date !== today()) continue;
    for (const alert of detectAlerts(before.get(item.id), item.estimate)) {
      if (settings[alert.kind]) fresh.push({ ...alert, at: nowTime(), hospitalName: item.hospitalName });
    }
  }
  lastEstimates = Object.fromEntries(items.filter(item => item.status === 'active' && (item.estimate || before.get(item.id))).map(item => [item.id, item.estimate ?? before.get(item.id)]));
  if (fresh.length) {
    alertLog = [...fresh.reverse(), ...alertLog].slice(0, 5);
    notify(`${alertLog[0].title} · ${alertLog[0].text}`, 6000);
  }
}

async function loadSlots(force = false) {
  const { doctorId, date } = draft;
  if (!doctorId) return;
  if (!force && slots.doctorId === doctorId && slots.date === date) return;
  const pending = { doctorId, date, status: 'loading', error: '', items: [] };
  slots = pending;
  render();
  try {
    const { data: booked, bookingTimes } = await api.doctorBooked(doctorId, date);
    if (slots !== pending) return;
    const items = booked.map(slot => ({
      id: slot.appointmentId, doctorId, status: 'active', ...splitKst(slot.scheduledAt),
    }));
    slots = { ...pending, status: 'ready', items, bookingTimes };
  } catch (error) {
    if (slots !== pending) return;
    if (error.status === 401 || error.status === 403) { ++loadVersion; resetPatient(); load = { status: 'error', error: error.message }; render(); return; }
    slots = { ...pending, status: 'error', error: error.message };
  }
  render();
}

// ---------- 화면 조각 ----------
function details(item) {
  const hospital = hospitalOf(item.hospitalId);
  const name = item.hospitalName ?? hospital?.name;
  const doctor = item.doctor || doctorName(hospital, item.doctorId);
  return `<dl><dt>병원명</dt><dd>${escapeHtml(name)}</dd><dt>진료일</dt><dd>${formatDate(item.date)}</dd><dt>진료시간</dt><dd>${item.time || '시간을 선택해 주세요'}</dd><dt>담당의</dt><dd>${escapeHtml(doctor)}</dd>${item.visitType ? `<dt>진료 유형</dt><dd>${visitTypeLabel(item.visitType)}</dd>` : ''}</dl>`;
}

function empty(text) {
  return `<section class="card empty"><p>${text}</p><a class="button primary" href="#search">병원 검색 · 예약</a></section>`;
}

function loadingCard(text = '예약 정보를 불러오는 중입니다…') {
  return `<section class="card state" aria-busy="true"><span class="spinner" aria-hidden="true"></span><p>${text}</p></section>`;
}

function errorCard(message, action = 'retry') {
  return `<section class="card state error" role="alert"><p><b>정보를 불러오지 못했습니다.</b></p><p class="muted">${escapeHtml(message)}</p>${button('다시 시도', action, '', true)}</section>`;
}

function estimateText(item) {
  if (item.estimate) return { start: item.estimate.start, delay: `${item.estimate.delay}분` };
  if (item.queueStatus === 'in_progress') return { start: '진료 중', delay: '—' };
  return { start: isCheckedIn(item) ? '계산 중' : '체크인 후', delay: '—' };
}

function queueNote(item) {
  if (item.queueStatus === 'in_progress') return '<p><b>진료 중입니다.</b></p>';
  if (isCheckedIn(item)) {
    const estimate = item.estimate;
    const position = estimate ? ` · 대기 ${estimate.position}번 · 내 앞 ${estimate.ahead}명` : '';
    let notice = '';
    if (item.queueStatus === 'disappeared') notice = '<p><b>호출 때 자리에 없어 순서가 뒤로 미뤄졌습니다.</b> 접수처에 도착을 알려 주세요.</p>';
    else if (estimate?.called) notice = '<p><b>진료실에서 호출했습니다.</b> 진료실 앞으로 와 주세요.</p>';
    return `${notice}<p><b>체크인 완료${position}</b> · 체크인 후에는 예약을 변경하거나 취소할 수 없습니다.</p>`;
  }
  if (item.date === today()) return '<p class="muted">병원 도착 후 체크인하면 예상 진료 시각이 표시됩니다.</p>';
  return '';
}

// 오늘 예약 카드에 실시간 연결 상태를 표시한다.
function liveNote(item) {
  if (item.status !== 'active' || !isToday(item)) return '';
  const text = { live: '실시간 반영 중', connecting: '실시간 연결 중…', polling: '30초마다 자동 새로고침' }[live];
  return text ? `<p class="live-status ${live}" role="status"><span aria-hidden="true">●</span> ${text}</p>` : '';
}

function appointmentCard(item) {
  const { start } = estimateText(item);
  return `<section class="card featured"><h2>${escapeHtml(item.hospitalName)}</h2><p>${escapeHtml(item.doctor)} 의사 · ${escapeHtml(item.department)}${item.visitType ? ` · ${visitTypeLabel(item.visitType)}` : ''}</p><span class="badge">${item.queueStatus === 'in_progress' ? '진료 중' : isCheckedIn(item) ? '진료 대기' : '예약 확정'}</span><div class="metrics"><div>예약 시각<strong>${item.time}</strong></div><div>예상 진료<strong>${start}</strong></div></div>${item.estimate?.delay ? `<p><b>예약보다 ${item.estimate.delay}분 지연 예상</b></p>` : ''}${queueNote(item)}<p class="muted">예상 시각은 진료 상황에 따라 달라질 수 있습니다.</p><div class="actions">${button('진료 예정 보기', 'view', item.id, true)}${isCheckedIn(item) ? '' : button('예약 변경 · 취소', 'view', item.id)}</div></section>`;
}

// 홈의 '최근 알림' (알림 설정의 진료 시각 변경·진료 임박 스위치를 따른다)
function homeAlert(item) {
  const estimate = item?.estimate;
  if (!estimate) return '<p class="muted">새로운 알림이 없습니다.</p>';
  const row = (title, text) => `<div class="row"><b>${title}</b><span>${text}</span></div>`;
  if (estimate.called && settings.soon) return row('진료실 호출', '진료실 앞으로 와 주세요.');
  if (estimate.imminent && settings.soon) return row('진료 임박', `내 앞 ${estimate.ahead}명 · 곧 진료 순서입니다. 예상 진료 시각은 ${estimate.start}입니다.`);
  if (estimate.delayed && settings.delay) return row(estimate.alertLevel > 1 ? '진료 추가 지연 안내' : '진료 지연 안내', `예약보다 ${estimate.delay}분 늦은 ${estimate.start}에 진료할 예정입니다.`);
  return row('진료 예정 시각 안내', `예상 진료 시각은 ${estimate.start}입니다.`);
}

// ---------- 화면 ----------
function home() {
  const greeting = patient ? `${escapeHtml(patient.displayName)}님 · ` : '';
  const dateLine = `<p class="muted">${greeting}${new Date().toLocaleDateString('ko-KR', { dateStyle: 'full', timeZone: 'Asia/Seoul' })}</p><h1>오늘의 예약</h1>`;
  if (load.status === 'loading') return dateLine + loadingCard();
  if (load.status === 'error') return dateLine + errorCard(load.error);
  const item = upcoming().find(isToday);
  const next = upcoming().find(value => value.date > today());
  const log = alertLog.map(entry => `<div class="row alert-row"><b>${entry.title}</b><span>${escapeHtml(entry.text)}</span><small class="muted">${entry.at}</small></div>`).join('');
  const alert = log || homeAlert(item);
  const nextRow = next
    ? `<div class="row"><b>${formatDate(next.date)} ${next.time}</b><span>${escapeHtml(next.hospitalName)} · ${escapeHtml(next.doctor)}</span>${button('상세 보기', 'view', next.id)}</div>`
    : '<p class="muted">예정된 예약이 없습니다.</p>';
  return `${dateLine}${item ? appointmentCard(item) : empty('오늘 예정된 진료가 없습니다.')}<section class="card"><h2>최근 알림</h2>${alert}</section><section class="card"><div class="row"><h2>다음 예약</h2><a class="button" href="#appointments">전체 예약</a></div>${nextRow}</section>`;
}

function timeChoices() {
  if (slots.status === 'loading' || slots.status === 'idle') return '<p class="muted" aria-busy="true"><span class="spinner small" aria-hidden="true"></span> 예약 가능한 시간을 확인하는 중입니다…</p>';
  if (slots.status === 'error') return `<div class="inline-error" role="alert"><p>${escapeHtml(slots.error)}</p>${button('다시 시도', 'retry-slots')}</div>`;
  if (!slots.bookingTimes?.length) return '<p class="muted">이 날은 예약 가능한 진료 시간이 없습니다.</p>';
  const open = available(draft, slots.items, editingId, new Date(), slots.bookingTimes);
  if (!open.includes(draft.time)) draft.time = '';
  const pastLabel = time => draft.date === today() && !open.includes(time) && !slots.items.some(item => item.status === 'active' && item.date === draft.date && item.time === time && (!editingId || item.id !== editingId));
  return `<div class="choices">${slots.bookingTimes.map(time => {
    const ok = open.includes(time);
    return `<button data-action="time" data-id="${time}" class="${draft.time === time ? 'primary' : ''}" aria-pressed="${draft.time === time}" ${ok ? '' : 'disabled'}>${time}${ok ? '' : `<small>${pastLabel(time) ? '지남' : '마감'}</small>`}</button>`;
  }).join('')}</div>`;
}

function search() {
  const title = '<h1>병원 검색 · 예약</h1><p class="muted">병원·진료과 사전 예약</p>';
  if (load.status === 'loading') return title + loadingCard('병원과 의사 정보를 불러오는 중입니다…');
  if (load.status === 'error') return title + errorCard(load.error);
  const hospital = hospitalOf(draft.hospitalId);
  if (!hospital) return title + '<section class="card empty"><p>예약할 수 있는 의사가 없습니다.</p></section>';
  const results = searchHospitals(hospitals, query);
  const dates = Array.from({ length: 5 }, (_, index) => shiftDate(today(), index));
  return `${title}<div class="columns"><section class="card"><h2>병원 검색</h2><form id="search-form" class="search-form"><input id="query" aria-label="병원명, 지역, 진료과 또는 의사 이름" placeholder="병원명, 지역, 진료과 또는 의사 이름"><button class="primary">검색</button></form><p>검색 결과 ${results.length}개</p><div class="results">${results.map(item => `<button class="hospital ${item.id === draft.hospitalId ? 'selected' : ''}" data-action="hospital" data-id="${escapeHtml(item.id)}" aria-pressed="${item.id === draft.hospitalId}"><b>${escapeHtml(item.name)}</b><span>${escapeHtml(item.area)} · 의사 ${item.doctors.length}명</span><i aria-hidden="true">›</i></button>`).join('') || '<p class="empty">검색 결과가 없습니다. 다른 병원명, 지역, 진료과를 입력해 주세요.</p>'}</div></section><section class="card"><h2>${escapeHtml(hospital.name)} ${editingId ? '예약 변경' : '예약'}</h2><p class="muted">${escapeHtml(hospital.area)}</p><fieldset><legend>진료 유형</legend>${Object.entries(VISIT_TYPES).map(([value, label]) => `<label class="radio"><input type="radio" name="visitType" value="${value}" ${draft.visitType === value ? 'checked' : ''}> ${label}</label>`).join('')}</fieldset><label class="field">담당의 선택<select id="doctor">${hospital.doctors.map(doctor => `<option value="${escapeHtml(doctor.id)}" ${doctor.id === draft.doctorId ? 'selected' : ''}>${escapeHtml(doctor.name)} (${escapeHtml(doctor.department)})</option>`).join('')}</select></label><label class="field">날짜 선택<input type="date" id="date" min="${today()}" value="${draft.date}"></label><div class="choices">${dates.map(date => `<button data-action="date" data-id="${date}" class="${draft.date === date ? 'primary' : ''}" aria-pressed="${draft.date === date}">${formatDate(date)}</button>`).join('')}</div><h3>시간 선택</h3>${timeChoices()}<h3>선택한 예약 정보</h3>${details({ ...draft, hospitalName: hospital.name })}${button('예약 내용 확인', 'review', '', true, slots.status !== 'ready')}${editingId ? button('변경 그만하기', 'stop-edit') : ''}</section></div>`;
}

function statusBadge(item) {
  if (item.status === 'cancelled') return '예약 취소';
  if (item.status === 'completed') return '진료 완료';
  if (item.status === 'noshow') return '미방문';
  return '지난 예약';
}

function appointmentSection(item) {
  if (item.status !== 'active' || (item.date < today() && !ongoing(item))) {
    return `<section class="card"><h2>${formatDate(item.date)} · ${escapeHtml(item.hospitalName)}</h2>${details(item)}<span class="badge">${statusBadge(item)}</span></section>`;
  }
  const { start, delay } = estimateText(item);
  const locked = isCheckedIn(item);
  const actions = locked ? '' : `<div class="actions">${item.hospitalId ? button('예약 변경', 'edit', item.id, true, busy) : ''}${button('예약 취소', 'cancel', item.id, false, busy)}</div>`;
  return `<section class="card ${tab === 'today' ? 'featured' : ''}"><h2>${formatDate(item.date)} · ${escapeHtml(item.hospitalName)}</h2><div class="metrics appointment-metrics"><div>예상 진료 시각<strong class="large">${start}</strong></div><div>예약 시간<strong>${item.time}</strong></div><div>예상 지연<strong>${delay}</strong></div></div>${queueNote(item)}${liveNote(item)}<div class="columns"><section><h3>예상 시각 안내</h3><p>진료 상황에 따라 예상 시각이 달라질 수 있습니다.</p></section><section><h3>예약 정보</h3>${details(item)}${actions}</section></div></section>`;
}

function myAppointments() {
  const tabs = `<div class="page-head"><h1>내 예약 · 진료 예정</h1>${button('새로고침', 'retry', '', false, load.status === 'loading')}</div><div class="tabs" role="group" aria-label="예약 분류">${[['today', '오늘의 진료'], ['next', '예정된 예약'], ['past', '지난 진료 · 취소']].map(([id, label]) => `<button data-action="tab" data-id="${id}" class="${tab === id ? 'primary' : ''}" aria-pressed="${tab === id}">${label}</button>`).join('')}</div>`;
  const settingsCard = `<section class="card"><h2>알림 설정</h2><p class="muted">진료 시각이 늦어지거나(진료 시각 변경) 내 순서가 가까워지면(진료 임박) 화면에 알림을 띄웁니다. 기준은 병원 설정을 따릅니다.</p>${[['delay', '진료 시각 변경'], ['soon', '진료 임박']].map(([id, label]) => `<label class="row">${label}<input type="checkbox" role="switch" data-setting="${id}" ${settings[id] ? 'checked' : ''}></label>`).join('')}</section>`;
  if (load.status === 'loading') return tabs + loadingCard() + settingsCard;
  if (load.status === 'error') return tabs + errorCard(load.error) + settingsCard;
  const list = appointments.filter(item => tab === 'past'
    ? item.status !== 'active' || (item.date < today() && !ongoing(item))
    : item.status === 'active' && (tab === 'today' ? isToday(item) : item.date > today())).sort(byTime);
  if (tab === 'past') list.reverse();
  return tabs + (list.map(appointmentSection).join('') || empty('해당하는 예약 내역이 없습니다.')) + settingsCard;
}

function render(focus = false) {
  const page = location.hash.slice(1) || 'home';
  main.innerHTML = page === 'search' ? search() : page === 'appointments' ? myAppointments() : home();
  const input = document.querySelector('#query');
  if (input) input.value = query;
  document.querySelectorAll('nav a').forEach(link => {
    if (link.hash === `#${page}`) link.setAttribute('aria-current', 'page');
    else link.removeAttribute('aria-current');
  });
  if (page === 'search') loadSlots();
  if (focus) { main.focus(); window.scrollTo(0, 0); }
}

// ---------- 확인 창 ----------
function showDialog(content) {
  dialog.innerHTML = content;
  if (!dialog.open) dialog.showModal();
}

function reviewDialog(error = '') {
  const confirmText = busy ? '처리 중…' : editingId ? '변경 확정' : '예약 확정';
  return `<h2>예약 내용을 확인해 주세요</h2>${details({ ...draft, hospitalName: hospitalOf(draft.hospitalId).name })}${error ? `<p class="inline-error" role="alert">${escapeHtml(error)}</p>` : ''}<div class="actions">${button('돌아가기', 'close', '', false, busy)}${button(confirmText, 'confirm', '', true, busy)}</div>`;
}

function cancelDialog(item, error = '') {
  return `<h2>예약을 취소할까요?</h2>${details(item)}${error ? `<p class="inline-error" role="alert">${escapeHtml(error)}</p>` : ''}<div class="actions">${button('유지하기', 'close', '', false, busy)}${button(busy ? '처리 중…' : '예약 취소 확정', 'cancel-confirm', item.id, true, busy)}</div>`;
}

dialog.addEventListener('cancel', event => { if (busy) event.preventDefault(); }); // 요청 중 Escape로 닫기 방지

function goAppointments(item) {
  tab = item.date === today() ? 'today' : 'next';
  if (location.hash === '#appointments') render(true);
  else location.hash = 'appointments';
}

// ---------- 예약·변경·취소 ----------
async function confirmBooking() {
  const error = validate(draft, { doctorBooked: slots.items, mine: appointments, hospitals, bookingTimes: slots.bookingTimes ?? [] }, editingId);
  if (error) { showDialog(reviewDialog(error)); return; }
  if (slots.status !== 'ready') { showDialog(reviewDialog('예약 가능 시간을 다시 확인해 주세요.')); return; }
  busy = true;
  showDialog(reviewDialog());
  const wasEditing = editingId;
  const owner = patient.id;
  try {
    if ((await api.patient()).id !== owner || patient?.id !== owner) {
      busy = false; resetPatient(); await loadAppointments(); return;
    }
    const saved = fromApi(wasEditing ? await api.update(wasEditing, draft) : await api.create(draft, patient.id), hospitals);
    if (patient?.id !== owner) { busy = false; return; }
    busy = false;
    editingId = null;
    draft.time = '';
    dialog.close();
    notify(wasEditing ? '예약이 변경되었습니다.' : '예약이 확정되었습니다.');
    goAppointments(saved);
    loadSlots(true);
    await loadAppointments();
  } catch (requestError) {
    busy = false;
    if (patient?.id !== owner) return;
    if (requestError.status === 401 || requestError.status === 403) { await loadAppointments(); return; }
    showDialog(reviewDialog(requestError.message));
    if (requestError.status === 409 || requestError.status === 404) {
      loadSlots(true);
      loadAppointments();
    }
  }
}

async function confirmCancel(item) {
  busy = true;
  showDialog(cancelDialog(item));
  const owner = patient.id;
  try {
    if ((await api.patient()).id !== owner || patient?.id !== owner) {
      busy = false; resetPatient(); await loadAppointments(); return;
    }
    await api.cancel(item.id);
    if (patient?.id !== owner) { busy = false; return; }
    busy = false;
    if (editingId === item.id) { editingId = null; draft.time = ''; }
    dialog.close();
    notify('예약이 취소되었습니다.');
    slots.doctorId = null; // 다음에 예약 화면을 열면 다시 조회
    await loadAppointments();
  } catch (requestError) {
    busy = false;
    if (patient?.id !== owner) return;
    if (requestError.status === 401 || requestError.status === 403) { await loadAppointments(); return; }
    showDialog(cancelDialog(item, requestError.message));
    if (requestError.status === 409 || requestError.status === 404) loadAppointments();
  }
}

// ---------- 이벤트 ----------
document.addEventListener('submit', event => {
  if (event.target.id !== 'search-form') return;
  event.preventDefault();
  query = document.querySelector('#query').value.trim();
  render();
});

document.addEventListener('change', event => {
  const target = event.target;
  if (target.dataset.setting) { settings[target.dataset.setting] = target.checked; saveSettings(); return; }
  if (target.id === 'date') { draft.date = target.value || today(); draft.time = ''; render(); }
  if (target.id === 'doctor') { draft.doctorId = target.value; draft.time = ''; draft.visitType = suggestVisitType(appointments, draft.doctorId); render(); }
  if (target.name === 'visitType') { draft.visitType = target.value; render(); }
});

document.addEventListener('click', event => {
  const target = event.target.closest('[data-action]');
  if (!target || target.disabled) return;
  const { action, id } = target.dataset;
  const item = appointments.find(value => value.id === id);
  switch (action) {
    case 'hospital': {
      const hospital = hospitalOf(id);
      if (!hospital) return;
      draft.hospitalId = id;
      draft.doctorId = hospital.doctors[0].id;
      draft.time = '';
      draft.visitType = suggestVisitType(appointments, draft.doctorId);
      break;
    }
    case 'date': draft.date = id; draft.time = ''; break;
    case 'time': draft.time = id; break;
    case 'tab': tab = id; break;
    case 'retry': loadAppointments(); return;
    case 'retry-slots': loadSlots(true); return;
    case 'view': if (item) goAppointments(item); return;
    case 'edit':
      if (!item?.hospitalId) return;
      editingId = id;
      draft = { hospitalId: item.hospitalId, doctorId: item.doctorId, date: item.date < today() ? today() : item.date, time: item.time, visitType: item.visitType ?? suggestVisitType(appointments, item.doctorId) };
      if (location.hash === '#search') render(true); else location.hash = 'search';
      return;
    case 'stop-edit': editingId = null; draft.time = ''; syncDraft(); break;
    case 'review': {
      const error = validate(draft, { doctorBooked: slots.items, mine: appointments, hospitals, bookingTimes: slots.bookingTimes ?? [] }, editingId);
      if (error) { notify(error); return; }
      showDialog(reviewDialog());
      return;
    }
    case 'close': dialog.close(); return;
    case 'confirm': confirmBooking(); return;
    case 'cancel': showDialog(cancelDialog(item)); return;
    case 'cancel-confirm': confirmCancel(item); return;
    default: return;
  }
  render();
});

window.addEventListener('hashchange', () => {
  if (currentPage() !== 'search' && editingId) { editingId = null; draft.time = ''; }
  render(true); flushPendingRefresh();
});
loadAppointments();
