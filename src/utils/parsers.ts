import { AppointmentStatus, QueueStatus } from "@prisma/client";
import { ApiError } from "../errors/apiError";

const MAX_BIGINT = 9223372036854775807n;

export function parseId(value: unknown, field: string): bigint {
  const text =
    typeof value === "number" && Number.isSafeInteger(value)
      ? String(value)
      : value;

  // PostgreSQL BIGINT 최댓값을 넘는 ID는 DB 오류(500) 대신 400으로 처리
  if (typeof text !== "string" || !/^[1-9]\d*$/.test(text) || BigInt(text) > MAX_BIGINT) {
    throw new ApiError(400, `${field} must be a positive integer`);
  }

  return BigInt(text);
}

const ISO_DATETIME_WITH_TZ_REGEX =
  /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2})(?:\.\d{1,9})?)?(?:Z|[+-](?:[01]\d|2[0-3]):[0-5]\d)$/;

export function parseDate(value: unknown, field: string): Date {
  if (typeof value !== "string" || value.trim() === "") {
    throw new ApiError(400, `${field} must be a valid ISO 8601 date string with timezone`);
  }

  const trimmed = value.trim();
  const match = ISO_DATETIME_WITH_TZ_REGEX.exec(trimmed);
  if (!match) {
    throw new ApiError(
      400,
      `${field} must be a valid ISO 8601 date string with timezone (e.g. 2026-11-10T09:30:00+09:00)`,
    );
  }

  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const hour = Number(match[4]);
  const minute = Number(match[5]);
  const second = match[6] ? Number(match[6]) : 0;

  if (month < 1 || month > 12 || day < 1 || day > 31 || hour > 23 || minute > 59 || second > 59) {
    throw new ApiError(400, `${field} contains an invalid calendar date or time`);
  }

  // 2026-02-30처럼 JS Date가 다음 달로 자동 보정하는 날짜 차단
  const utcCheck = new Date(Date.UTC(year, month - 1, day));
  if (
    utcCheck.getUTCFullYear() !== year ||
    utcCheck.getUTCMonth() !== month - 1 ||
    utcCheck.getUTCDate() !== day
  ) {
    throw new ApiError(400, `${field} is not a valid calendar date`);
  }

  const date = new Date(trimmed);
  if (Number.isNaN(date.getTime())) {
    throw new ApiError(400, `${field} must be a valid date string`);
  }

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
