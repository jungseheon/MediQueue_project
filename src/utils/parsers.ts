import { AppointmentStatus, QueueStatus } from "@prisma/client";
import { ApiError } from "../errors/apiError";

const MAX_BIGINT = 9223372036854775807n;

export function parseId(value: unknown, field: string): bigint {
  const text =
    typeof value === "number" && Number.isSafeInteger(value)
      ? String(value)
      : value;

  // PostgreSQL BIGINT 최댓값을 넘는 ID는 DB 오류(500) 대신 400으로 처리
  if (typeof text !== "string" || text.length > 19 || !/^[1-9]\d*$/.test(text) || BigInt(text) > MAX_BIGINT) {
    throw new ApiError(400, `${field} must be a positive integer`);
  }

  return BigInt(text);
}

export function parseDate(value: unknown, field: string): Date {
  const invalid = () => new ApiError(400, `${field} must be an ISO date-time with a time zone`);
  if (typeof value !== "string") throw invalid();
  const input = value.trim();
  const match = /^(\d{4}-\d{2}-\d{2})T(?:[01]\d|2[0-3]):[0-5]\d(?::[0-5]\d(?:\.\d{1,9})?)?(?:Z|[+-](?:[01]\d|2[0-3]):[0-5]\d)$/i.exec(input);
  if (!match) throw invalid();
  const calendarDate = new Date(match[1] + "T00:00:00Z");
  const date = new Date(input);
  if (!Number.isFinite(date.getTime()) || calendarDate.toISOString().slice(0, 10) !== match[1]) throw invalid();
  return date;
}

export function parseStatus(value: unknown): AppointmentStatus {
  if (typeof value === "string") {
    const upper = value.toUpperCase();
    if (upper === "BOOKED" || upper === "CANCELLED") {
      return upper as AppointmentStatus;
    }
  }
  throw new ApiError(400, "status must be 'booked' or 'cancelled'");
}

const VALID_QUEUE_STATUSES: QueueStatus[] = [
  "BOOKED",
  "CHECKED_IN",
  "CANCELLED",
  "DISAPPEARED",
  "IN_PROGRESS",
  "COMPLETED",
  "NO_SHOW",
];

export function parseQueueStatus(value: unknown): QueueStatus {
  if (typeof value === "string") {
    const upper = value.toUpperCase() as QueueStatus;
    if (VALID_QUEUE_STATUSES.includes(upper)) {
      return upper;
    }
  }
  throw new ApiError(
    400,
    `status must be one of: ${VALID_QUEUE_STATUSES.map((s) => s.toLowerCase()).join(", ")}`,
  );
}

// 정수 문자열 또는 안전한 정수를 받아 [min, max] 범위의 정수로 검증
export function parseIntInRange(value: unknown, field: string, min: number, max: number): number {
  const number = typeof value === "string" && /^-?\d+$/.test(value) ? Number(value) : value;
  if (typeof number !== "number" || !Number.isInteger(number) || number < min || number > max) {
    throw new ApiError(400, `${field} must be an integer between ${min} and ${max}`);
  }
  return number;
}

export function parseBody(value: unknown): Record<string, unknown> {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    throw new ApiError(400, "Request body must be a JSON object");
  }
  return value as Record<string, unknown>;
}

// 이름·진료과 같은 문자열 입력: 앞뒤 공백을 지우고, 비어 있거나 너무 길면 400
export function parseText(value: unknown, field: string, maxLength = 50): string {
  if (typeof value !== "string" || value.trim() === "" || value.trim().length > maxLength) {
    throw new ApiError(400, `${field} must be a non-empty string of at most ${maxLength} characters`);
  }
  return value.trim();
}

const VALID_VISIT_TYPES = ["first_visit", "follow_up"] as const;
export type VisitType = (typeof VALID_VISIT_TYPES)[number];

export function parseVisitType(value: unknown): VisitType {
  if (typeof value === "string" && VALID_VISIT_TYPES.includes(value as VisitType)) {
    return value as VisitType;
  }
  throw new ApiError(400, "올바르지 않은 진료 유형입니다.");
}