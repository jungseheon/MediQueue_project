import { randomBytes, randomUUID } from "node:crypto";
import { defineConfig } from "vitest/config";
import "dotenv/config";
import { withDatabase } from "./tests/testDatabase.mts";

function databaseProject(browser?: "chromium" | "webkit") {
  const name = "mq_test_" + randomUUID().replaceAll("-", "");
  return {
    test: {
      name: browser ?? "integration",
      include: [browser ? "tests/browser/**/*.test.ts" : "tests/integration/**/*.test.ts"],
      globalSetup: ["./tests/globalSetup.ts"],
      env: {
        DATABASE_URL: process.env.DATABASE_URL ? withDatabase(process.env.DATABASE_URL, name) : "",
        AUTH_PROXY_SECRET: browser ? randomBytes(32).toString("hex") : "",
        CLINIC_BOOKING_TIMES: browser ? "18:00,18:30" : "13:30,14:30",
        ...(browser ? { MQ_TEST_BROWSER: browser } : {}),
      },
    },
  };
}

export default defineConfig(({ mode }) => ({
  test: {
    fileParallelism: false,
    projects: mode === "browser"
      ? [databaseProject("chromium"), databaseProject("webkit")]
      : [{ test: { name: "unit", include: ["tests/unit/**/*.test.ts"] } }, databaseProject()],
  },
}));
