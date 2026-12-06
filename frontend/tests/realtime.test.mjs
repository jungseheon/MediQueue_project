import test from 'node:test';
import assert from 'node:assert/strict';
import { today, shiftDate, fromApi, toIso, detectAlerts, isImminent, streamDoctorIds, suggestVisitType, visitTypeLabel, IMMINENT_AHEAD } from '../model.mjs';

const estimate = (overrides = {}) => ({ start: '14:10', delay: 0, position: 5, ahead: 4, called: false, delayed: false, ...overrides });
const kinds = alerts => alerts.map(alert => `${alert.kind}:${alert.title}`);

test('임박: 앞 대기 인원이 기준 이하로 처음 내려갈 때만 알림', () => {
  assert.equal(IMMINENT_AHEAD, 2);
  assert.deepEqual(detectAlerts(estimate({ ahead: 3 }), estimate({ ahead: 2 })).map(a => a.title), ['진료 임박']);
  assert.deepEqual(detectAlerts(estimate({ ahead: 2 }), estimate({ ahead: 1 })), []); // 이미 임박 상태면 반복하지 않음
  assert.match(detectAlerts(estimate({ ahead: 3 }), estimate({ ahead: 0 }))[0].text, /다음 순서/);
  assert.deepEqual(detectAlerts(undefined, estimate({ ahead: 1 })).map(a => a.title), ['진료 임박']); // 화면을 처음 열었을 때
  assert.ok(!isImminent(null));
});

test('호출: 호출되면 임박 대신 호출 알림 한 번', () => {
  assert.deepEqual(kinds(detectAlerts(estimate({ ahead: 1 }), estimate({ ahead: 0, called: true }))), ['soon:진료실 호출']);
  assert.deepEqual(detectAlerts(estimate({ ahead: 0, called: true }), estimate({ ahead: 0, called: true })), []);
});

test('지연: 서버 알림 단계(alertLevel)가 올라갈 때만 알림', () => {
  const first = detectAlerts(estimate(), estimate({ delayed: true, delay: 12, start: '14:22', alertLevel: 1 }));
  assert.deepEqual(kinds(first), ['delay:진료 시각 변경']);
  assert.match(first[0].text, /12분 늦은 14:22/);
  assert.deepEqual(detectAlerts(estimate({ delayed: true, delay: 12, alertLevel: 1 }), estimate({ delayed: true, delay: 15, alertLevel: 1 })), []); // 같은 단계
  assert.deepEqual(kinds(detectAlerts(estimate({ delayed: true, delay: 12, alertLevel: 1 }), estimate({ delayed: true, delay: 17, alertLevel: 2 }))), ['delay:진료 추가 지연']);
  assert.deepEqual(detectAlerts(estimate(), null), []); // 대기 정보가 없어지면(진료 시작) 알림 없음
});

test('지연: 서버에 alertLevel이 없으면 5분 단위로 대신 계산', () => {
  assert.equal(detectAlerts(estimate(), estimate({ delayed: true, delay: 12 })).length, 1);
  assert.deepEqual(detectAlerts(estimate({ delayed: true, delay: 11 }), estimate({ delayed: true, delay: 13 })), []);
  assert.equal(detectAlerts(estimate({ delayed: true, delay: 13 }), estimate({ delayed: true, delay: 15 })).length, 1);
});

test('임박: 서버 isImminent가 있으면 그 값을 따름 (병원 설정 기준)', () => {
  assert.ok(isImminent(estimate({ ahead: 4, imminent: true })));
  assert.ok(!isImminent(estimate({ ahead: 1, imminent: false })));
  assert.deepEqual(detectAlerts(estimate({ ahead: 5, imminent: false }), estimate({ ahead: 4, imminent: true })).map(a => a.title), ['진료 임박']);
});

test('지연과 임박이 동시에 생기면 둘 다', () => {
  assert.deepEqual(kinds(detectAlerts(estimate({ ahead: 3 }), estimate({ ahead: 2, delayed: true, delay: 10, alertLevel: 1 }))), ['soon:진료 임박', 'delay:진료 시각 변경']);
});

const apiAppointment = (overrides = {}) => ({
  id: '100', doctorId: '13', patientId: '4', scheduledAt: toIso(today(), '15:00'), status: 'booked',
  doctor: { id: '13', displayName: '가상 의사 08', department: '정신건강의학과' }, queueEntry: null, ...overrides,
});

test('실시간 구독 대상: 오늘 진행 중인 예약의 의사만, 중복 없이', () => {
  const items = [
    fromApi(apiAppointment()),
    fromApi(apiAppointment({ id: '101', queueEntry: { status: 'checked_in' } })),
    fromApi(apiAppointment({ id: '102', doctorId: '23', scheduledAt: toIso(shiftDate(today(), 1), '14:00') })), // 내일
    fromApi(apiAppointment({ id: '103', doctorId: '4', status: 'cancelled' })),
    fromApi(apiAppointment({ id: '104', doctorId: '2', queueEntry: { status: 'in_progress' } })), // 진료 중
  ];
  assert.deepEqual(streamDoctorIds(items), ['13']);
});

test('초진/재진: 진료 완료 기록이 있는 의사는 재진 제안, 서버 값 표시', () => {
  const mine = [fromApi(apiAppointment({ queueEntry: { status: 'completed' } }))];
  assert.equal(suggestVisitType(mine, '13'), 'follow_up');
  assert.equal(suggestVisitType(mine, '23'), 'first_visit');
  assert.equal(fromApi(apiAppointment({ visitType: 'follow_up' })).visitType, 'follow_up');
  assert.equal(fromApi(apiAppointment()).visitType, null); // 백엔드에 필드가 없을 때
  assert.equal(fromApi(apiAppointment({ visitType: 'weird' })).visitType, null);
  assert.equal(visitTypeLabel('first_visit'), '초진');
});
