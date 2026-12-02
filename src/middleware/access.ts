import "dotenv/config";
import { createHash, timingSafeEqual } from "node:crypto";
import type { RequestHandler, Response } from "express";
import { ApiError } from "../errors/apiError";
import { parseId } from "../utils/parsers";

const localDemo = process.argv.includes("--demo") || process.env.NODE_ENV === "test";
export const protectedMode = !localDemo || !!process.env.AUTH_PROXY_SECRET || process.env.NODE_ENV === "production";
const secret = process.env.AUTH_PROXY_SECRET ?? "";
if (protectedMode && Buffer.byteLength(secret) < 32) {
  throw new Error("AUTH_PROXY_SECRET must be at least 32 bytes");
}

const digest = (value: string) => createHash("sha256").update(value).digest();
const expected = digest(secret);

// 인증 프록시가 로그인 세션에서 결정한 역할과 환자 번호를 전달한다.
export const authenticate: RequestHandler = (req, res, next) => {
  res.set("Cache-Control", "private, no-store");
  if (!protectedMode) {
    const origin = req.get("origin");
    const host = req.get("host");
    if (!host || !/^(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$/.test(host) || (origin && origin !== "http://" + host)) {
      throw new ApiError(403, "Local demo access only");
    }
  } else {
    if (!timingSafeEqual(digest(req.get("X-MediQueue-Secret") ?? ""), expected)) {
      throw new ApiError(401, "Authentication required");
    }
    const role = req.get("X-MediQueue-Role");
    if (role === "patient") {
      res.locals.patientId = parseId(req.get("X-MediQueue-Patient"), "authenticated patient");
    } else if (role !== "staff") {
      throw new ApiError(403, "Unknown role");
    }
    if (!["GET", "HEAD", "OPTIONS"].includes(req.method) && req.get("X-Requested-With") !== "MediQueue") {
      throw new ApiError(403, "Missing request header");
    }
  }
  next();
};

export function patientScope(res: Response): bigint | undefined {
  return res.locals.patientId;
}

export const staffOnly: RequestHandler = (_req, res, next) => {
  if (patientScope(res) !== undefined) throw new ApiError(403, "Staff access required");
  next();
};
