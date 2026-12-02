import { randomUUID } from "node:crypto";
import { defineConfig } from "vitest/config";
import "dotenv/config";
import { withDatabase } from "./tests/testDatabase.mts";

const name = "mq_test_" + randomUUID().replaceAll("-", "");

export default defineConfig({
  test: {
    fileParallelism: false,
    projects: [
      { test: { name: "unit", include: ["tests/unit/**/*.test.ts"] } },
      {
        test: {
          name: "integration",
          include: ["tests/integration/**/*.test.ts"],
          globalSetup: ["./tests/globalSetup.ts"],
          env: {
            AUTH_PROXY_SECRET: "",
            CLINIC_BOOKING_TIMES: "13:30,14:30",
            DATABASE_URL: process.env.DATABASE_URL ? withDatabase(process.env.DATABASE_URL, name) : "",
          },
        },
      },
    ],
  },
});
