import { execFileSync } from "node:child_process";
import { Client } from "pg";
import type { TestProject } from "vitest/node";
import { withDatabase } from "./testDatabase.mts";

export async function setup(project: TestProject) {
  const url = project.config.env.DATABASE_URL;
  if (!url) throw new Error("DATABASE_URL이 필요합니다");
  const name = new URL(url).pathname.slice(1);
  if (!/^mq_test_[0-9a-f]{32}$/.test(name)) throw new Error("잘못된 테스트 DB 이름");

  async function adminQuery(sql: string) {
    const client = new Client({ connectionString: withDatabase(url, "postgres") });
    await client.connect();
    try {
      await client.query(sql);
    } finally {
      await client.end();
    }
  }

  await adminQuery(`CREATE DATABASE ${name}`);
  const cleanup = () => adminQuery(`DROP DATABASE ${name} WITH (FORCE)`);
  try {
    execFileSync("npx", ["--no-install", "prisma", "migrate", "deploy"], {
      env: { ...process.env, DATABASE_URL: url },
      stdio: "pipe",

      // windows에서 npx가 spawn될 때, shell이 false이면 prisma migrate deploy가 실행되지 않고 에러를 발생시킴.
      shell: process.platform === "win32",
    });
    return cleanup;
  } catch (error) {
    await cleanup();
    throw error;
  }
}
