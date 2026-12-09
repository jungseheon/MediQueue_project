// 진료실 대기열 대시보드
// 사용 API: GET /api/appointments, GET /api/doctors, GET /api/doctors/:id/queue, GET /api/doctors/:id/stream(SSE),
//          GET /api/doctors/:id/service-time-stats(초진·재진 EWMA), PATCH /api/queue-entries/:id/status, POST /api/queue-entries/:id/(call|disappear|return)

const state = {
  appointments: [],
  doctorId: null,
  queue: [], // GET /api/doctors/:id/queue 의 queue
  generatedAt: null,
  tab: "queue", // queue | today
  showAll: false, // 모바일 "더 보기"
  stream: null, // 선택한 의사의 SSE 연결
  stats: null, // GET /api/doctors/:id/service-time-stats (초진·재진 EWMA)
};

const $ = (id) => document.getElementById(id);
const MOBILE_PREVIEW = 4;

function apptById(id) {
  return state.appointments.find((a) => a.id === id);
}

function doctorAppointments() {
  return state.appointments.filter((a) => a.doctorId === state.doctorId);
}

function currentPatient() {
  return doctorAppointments().find((a) => a.queueEntry && a.queueEntry.status === "in_progress");
}

// 대기열 항목 + 예약 정보 (환자 이름, 호출 시각)
function queueRows() {
  return state.queue.map((q) => {
    const appt = apptById(q.appointmentId);
    return { ...q, appt };
  });
}

function nextVisit(rows) {
  return rows.find(row => row.calledAt) ?? rows.find(row => row.status === "checked_in");
}

let isLoading = false;
let pendingReload = false;

// 데이터 불러오기 (중복 호출 시 진행 중인 요청 완료 후 1회만 추가 동기화)
async function load() {
  if (isLoading) {
    pendingReload = true;
    return;
  }

  isLoading = true;
  let requestedDoctorId = state.doctorId;
  try {
    const [appointments, doctors] = await Promise.all([Api.getAppointments(), Api.getDoctors()]);
    const selected = fillDoctorSelect($("doctorSelect"), doctors, state.doctorId);
    if (selected !== state.doctorId) {
      state.doctorId = selected;
      state.stats = null;
      state.queue = [];
      state.appointments = [];
      state.generatedAt = null;
      render();
      subscribe();
    }
    if (state.doctorId) {
      requestedDoctorId = state.doctorId;
      const [data, stats] = await Promise.all([
        Api.getQueue(requestedDoctorId),
        // EWMA를 못 불러와도 대기열은 계속 보여준다
        Api.getStats(requestedDoctorId).catch(() => null),
      ]);

      // 응답 대기 중 다른 진료실로 바뀐 경우 오래된 응답은 화면에 반영하지 않는다
      if (requestedDoctorId !== state.doctorId) {
        return;
      }

      state.queue = data.queue;
      state.generatedAt = data.generatedAt;
      state.stats = stats;
    } else {
      state.queue = [];
      state.generatedAt = null;
      state.stats = null;
    }
    state.appointments = appointments;
    render();
  } catch (e) {
    if (requestedDoctorId === state.doctorId) {
      alert("데이터를 불러오지 못했습니다: " + e.message);
    }
  } finally {
    isLoading = false;
    if (pendingReload) {
      pendingReload = false;
      load();
    }
  }
}

// 선택한 의사의 대기열이 바뀌거나(체크인·진료 시작/완료·부재·복귀) 환자가 호출·재연결되면 바로 다시 불러온다
function subscribe() {
  if (state.stream) state.stream.close();
  state.stream = state.doctorId ? Api.subscribeQueue(state.doctorId) : null;
  if (!state.stream) return;

  state.stream.onmessage = (e) => {
    let event;
    try {
      event = JSON.parse(e.data);
    } catch {
      return;
    }

    if (event.type === "CONNECTED" || event.type === "PATIENT_CALLED") {
      load();
      return;
    }

    // 진료 완료로 EWMA가 바뀌어도 load()에서 service-time-stats를 다시 불러온다
    if (event.type === "QUEUE_UPDATED") load();
  };
}

// ---------- 화면 그리기 ----------
function render() {
  const now = state.generatedAt ? new Date(state.generatedAt) : new Date();
  $("headDate").textContent = `${fmtDateLabel(dateKey(now))} 진료 · ${fmtTime(now)} 기준`;

  renderCurrent();
  renderStats();
  renderList();
}

function renderCurrent() {
  const cur = currentPatient();
  const rows = queueRows();

  if (cur) {
    // 예약 시각보다 늦게 시작했으면 몇 분 늦었는지 함께 표시
    const startDelay = Math.round((new Date(cur.queueEntry.startedAt) - new Date(cur.scheduledAt)) / 60000);
    $("curName").textContent = `#${cur.id} · ${patientName(cur)}`;
    $("curMeta").innerHTML =
      (dateKey(cur.queueEntry.startedAt) !== dateKey(new Date()) ? "전날 시작한 진료 · 종료 여부를 확인하세요. " : "") +
      `예약 ${fmtTime(cur.scheduledAt)} · 진료 시작 ${fmtTime(cur.queueEntry.startedAt)}` +
      (startDelay > 0 ? ` · <span class="bold">예약보다 +${startDelay}분 지연</span>` : "");
  } else {
    $("curName").textContent = "진료 중인 환자 없음";
    $("curMeta").textContent = "";
  }
  updateElapsed();

  // 버튼 활성화 조건
  $("btnStart").disabled = !!cur || !nextVisit(rows);
  $("btnComplete").disabled = !cur;
  $("btnCall").disabled = rows.length === 0 || rows.some(r => r.calledAt);
  $("btnDisappear").disabled = !rows.some((r) => r.calledAt);
}

function updateElapsed() {
  const cur = currentPatient();
  if (!cur || !cur.queueEntry.startedAt) {
    $("curElapsed").textContent = "--:--";
    $("curExpected").textContent = "";
    $("curOver").hidden = true;
    return;
  }
  const sec = Math.max(0, Math.floor((Date.now() - new Date(cur.queueEntry.startedAt)) / 1000));
  const mm = String(Math.floor(sec / 60)).padStart(2, "0");
  const ss = String(sec % 60).padStart(2, "0");
  $("curElapsed").textContent = `${mm}:${ss}`;

  // 예상 진료시간: 의사별 초진/재진 EWMA (백엔드 대기열 계산과 같은 값, 표본이 없으면 설정 기본시간)
  const first = isFirstVisit(cur, state.appointments);
  if (!state.stats) {
    $("curExpected").textContent = "";
    $("curOver").hidden = true;
    return;
  }
  const expected = (first ? state.stats.firstVisit : state.stats.followUp).ewmaMinutes;
  $("curExpected").textContent = `예상 ${expected}분 (${first ? "초진" : "재진"})`;

  // 예상보다 길어지면 초과 시간 표시
  const over = Math.floor(sec / 60 - expected);
  $("curOver").hidden = over <= 0;
  $("curOver").textContent = `+${over}분 초과`;
}

function renderStats() {
  const today = dateKey(new Date());
  const done = doctorAppointments().filter(
    (a) => a.queueEntry && a.queueEntry.status === "completed" && a.queueEntry.completedAt && dateKey(a.queueEntry.completedAt) === today,
  ).length;
  const delays = state.queue.map((q) => q.delayMinutes);
  const avgDelay = delays.length ? Math.round(delays.reduce((s, v) => s + v, 0) / delays.length) : 0;

  $("statWaiting").textContent = `${state.queue.length}명`;
  $("statDone").textContent = `${done}명`;
  $("statEwma").textContent = fmtEwma(state.stats);
  $("statDelay").textContent = `+${avgDelay}분`;
}

// 지연 알림 단계(alertLevel)는 백엔드가 설정의 delayThreshold·reNotifyThreshold로 계산한다
function delayCell(it) {
  if (it.delay == null) return "—";
  if (it.alertLevel > 0) return `<span class="bold">${delayText(it.delay)} · 지연</span>`;
  return delayText(it.delay);
}

function actionButtons(status, queueEntryId) {
  const blocked = state.queue.some(row => row.calledAt) ? "disabled" : "";
  if (status === "disappeared")
    return `<button class="btn sm" data-act="call" data-id="${queueEntryId}" ${blocked}>호출</button><button class="btn sm" data-act="return" data-id="${queueEntryId}">복귀</button>`;
  if (status === "checked_in") return `<button class="btn sm" data-act="call" data-id="${queueEntryId}" ${blocked}>호출</button>`;
  return "";
}

// 목록에 보여줄 행 (실시간 대기 / 오늘 전체)
function listItems() {
  if (state.tab === "queue") {
    return queueRows().map((r, i) => ({
      order: i + 1,
      name: patientName(r.appt),
      apptId: r.appointmentId,
      scheduledAt: r.scheduledAt,
      estimated: r.estimatedStartTime,
      delay: r.delayMinutes,
      alertLevel: r.alertLevel,
      arrival: r.status === "disappeared" ? "부재" : r.calledAt ? "도착 · 호출됨" : "도착",
      status: r.status,
      queueEntryId: r.id,
    }));
  }

  // 오늘 전체: 선택한 의사의 오늘 예약 전부
  const today = dateKey(new Date());
  const estimates = new Map(state.queue.map((q) => [q.appointmentId, q]));
  return doctorAppointments()
    .filter((a) => dateKey(a.scheduledAt) === today)
    .map((a) => {
      const st = viewStatus(a);
      const est = estimates.get(a.id);
      return {
        order: a.queueEntry && a.queueEntry.queuePosition ? a.queueEntry.queuePosition : "—",
        name: patientName(a),
        apptId: a.id,
        scheduledAt: a.scheduledAt,
        estimated: est ? est.estimatedStartTime : a.queueEntry && a.queueEntry.startedAt,
        delay: est ? est.delayMinutes : null,
        alertLevel: est ? est.alertLevel : 0,
        arrival: st === "booked" ? "미도착" : QUEUE_STATUS_LABEL[st],
        status: st,
        queueEntryId: a.queueEntry && a.queueEntry.id,
      };
    });
}

function renderList() {
  const items = listItems();
  const title = state.tab === "queue" ? "실시간 대기 환자" : "오늘 전체 환자";
  $("listTitle").textContent = window.innerWidth <= 768 ? `${title} (${items.length})` : `${title} 목록`;

  // PC 표
  $("tableBody").innerHTML = items.length
    ? items
        .map(
          (it) => `<tr>
        <td>${it.order}</td>
        <td>#${it.apptId} · ${escapeHtml(it.name)}</td>
        <td>${fmtTime(it.scheduledAt)}</td>
        <td>${fmtTime(it.estimated)}</td>
        <td>${delayCell(it)}</td>
        <td>${it.arrival}</td>
        <td class="right">${actionButtons(it.status, it.queueEntryId)}</td>
      </tr>`,
        )
        .join("")
    : `<tr><td colspan="7" class="empty">대기 중인 환자가 없습니다.</td></tr>`;

  // 모바일 카드
  const visible = state.showAll ? items : items.slice(0, MOBILE_PREVIEW);
  let html = visible
    .map(
      (it) => `<div class="m-item"><div class="row">
        <span class="num">${it.order}</span>
        <div style="flex:1">
          <div class="title">#${it.apptId} · ${escapeHtml(it.name)}</div>
          <div class="desc">예약 ${fmtTime(it.scheduledAt)} → 예상 ${fmtTime(it.estimated)} · ${
            it.alertLevel > 0 ? `<b>${delayText(it.delay)} 지연</b>` : it.delay != null ? delayText(it.delay) : ""
          } · ${it.arrival}</div>
        </div>
        ${actionButtons(it.status, it.queueEntryId)}
      </div></div>`,
    )
    .join("");
  if (!items.length) html = `<div class="empty">대기 중인 환자가 없습니다.</div>`;
  if (!state.showAll && items.length > MOBILE_PREVIEW) {
    html += `<button class="btn more-btn" id="moreBtn">${items.length - MOBILE_PREVIEW}명 더 보기</button>`;
  }
  $("mobileList").innerHTML = html;
}

// 상태 변경 버튼
async function run(action) {
  try {
    await action();
  } catch (e) {
    alert(e.message);
  }
  await load();
}

// 호출된 환자가 우선이며, 호출 전에는 현장에 있는 첫 대기자를 선택한다.
$("btnStart").onclick = () =>
  run(async () => {
    const target = nextVisit(queueRows());
    if (!target) return;
    await Api.setQueueStatus(target.id, "in_progress");
  });

// 진료 완료: EWMA 갱신 + 남은 대기자 예상시간 재계산(백엔드). 바뀐 EWMA는 run()의 load()에서 다시 불러온다
$("btnComplete").onclick = () =>
  run(async () => {
    await Api.setQueueStatus(currentPatient().queueEntry.id, "completed");
  });

// 다음 환자 호출: 아직 호출하지 않은 첫 대기 환자
$("btnCall").onclick = () =>
  run(async () => {
    const rows = queueRows();
    const target = rows.find((r) => r.status === "checked_in" && !r.calledAt) || rows[0];
    const result = await Api.call(target.id);
    alert(result.callMessage);
  });

// 부재 처리: 호출된 환자 중 첫 번째 (기본 2칸 뒤로)
$("btnDisappear").onclick = () =>
  run(async () => {
    const target = queueRows().find((r) => r.calledAt);
    if (!confirm(`${patientName(target.appt)} 환자를 부재 처리할까요? (순번 2칸 뒤로)`)) return;
    const result = await Api.disappear(target.id);
    alert(result.message);
  });

// 목록의 호출 / 복귀 버튼
document.addEventListener("click", (e) => {
  const btn = e.target.closest("[data-act]");
  if (btn) {
    const id = btn.dataset.id;
    if (btn.dataset.act === "call") run(async () => alert((await Api.call(id)).callMessage));
    if (btn.dataset.act === "return") run(async () => alert((await Api.returnToQueue(id)).message));
  }
  if (e.target.id === "moreBtn") {
    state.showAll = true;
    renderList();
  }
});

// 탭 전환
document.querySelectorAll("[data-tab]").forEach((btn) => {
  btn.onclick = () => {
    state.tab = btn.dataset.tab;
    document.querySelectorAll("[data-tab]").forEach((b) => b.classList.toggle("active", b === btn));
    renderList();
  };
});

// 진료실 변경
$("doctorSelect").onchange = (e) => {
  state.doctorId = e.target.value;
  state.queue = [];
  state.generatedAt = null;
  state.stats = null;
  state.showAll = false;
  localStorage.setItem("mq.doctorId", state.doctorId);
  render();
  subscribe();
  load();
};

window.addEventListener("resize", renderList);
setInterval(updateElapsed, 1000);
//SSE 연결 끊김이나 이벤트 누락에 대비해 주기적으로 동기화
setInterval(load, 30000);
load();

// SSE 연결이 일시적으로 끊겼을 때를 대비한 백업 동기화
window.addEventListener("beforeunload", () => {
  if (state.stream) state.stream.close();
});
