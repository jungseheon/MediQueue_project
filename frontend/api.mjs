// 백엔드 API 호출과 오류 안내 (docs/api.md 기준)
import { toIso } from './model.mjs';

const statusMessages = {
  401: '로그인이 필요합니다.',
  403: '이 작업을 수행할 권한이 없습니다.',
  400: '입력한 예약 정보를 다시 확인해 주세요.',
  404: '예약 정보를 찾을 수 없습니다. 새로고침 후 다시 확인해 주세요.',
  409: '선택한 시간이 마감되었거나 예약 상태가 변경되었습니다. 예약 정보를 다시 확인해 주세요.',
};

export class ApiError extends Error {
  constructor(message, status = 0) {
    super(message);
    this.status = status;
  }
}

async function request(path, options = {}) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 8000);
  try {
    const response = await fetch(path, {
      ...options,
      headers: { 'Content-Type': 'application/json', 'X-Requested-With': 'MediQueue' },
      signal: controller.signal,
    });
    if (!response.ok) {
      throw new ApiError(statusMessages[response.status] ?? '서버 오류가 발생했습니다. 잠시 후 다시 시도해 주세요.', response.status);
    }
    return (await response.json()).data;
  } catch (error) {
    if (error instanceof ApiError) throw error;
    const message = error.name === 'AbortError'
      ? '서버 응답이 늦어지고 있습니다. 잠시 후 다시 시도해 주세요.'
      : '서버에 연결할 수 없습니다. 백엔드 실행 여부와 네트워크를 확인해 주세요.';
    throw new ApiError(message);
  } finally {
    clearTimeout(timer);
  }
}

const json = (method, data) => ({ method, body: JSON.stringify(data) });

export const api = {
  doctors: () => request('/api/doctors'),
  patient: () => request('/api/patients/me'),
  myAppointments: patientId => request(`/api/appointments?patientId=${patientId}`),
  doctorBooked: (doctorId, date) => request(`/api/doctors/${doctorId}/booked-slots?date=${date}`),
  create: ({ doctorId, date, time }, patientId) => request('/api/appointments', json('POST', { doctorId, patientId, scheduledAt: toIso(date, time) })),
  update: (id, { doctorId, date, time }) => request(`/api/appointments/${id}`, json('PATCH', { doctorId, scheduledAt: toIso(date, time) })),
  cancel: id => request(`/api/appointments/${id}`, { method: 'DELETE' }),
  wait: id => request(`/api/appointments/${id}/wait`),
};
