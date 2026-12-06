import { once } from "node:events";
import { randomBytes } from "node:crypto";
import { spawn } from "node:child_process";
import { createInterface } from "node:readline";
import { afterAll, expect, it } from "vitest";
import { prisma } from "../../src/prisma";
import { createDoctor } from "../helpers";

afterAll(() => prisma.$disconnect());

it("운영 서버에서 양쪽 화면을 제공하고 SSE 구독 중에도 정상 종료한다", async () => {
  const secret = randomBytes(32).toString("hex");
  const doctor = await createDoctor();
  const child = spawn(process.execPath, ["--import", "tsx", "src/server.ts"], {
    env: { ...process.env, NODE_ENV: "production", HOST: "127.0.0.1", PORT: "0", AUTH_PROXY_SECRET: secret },
    stdio: ["ignore", "pipe", "inherit", "ipc"],
  });
  const exit = once(child, "exit");
  const deadline = AbortSignal.timeout(8000);
  const stop = () => child.kill("SIGKILL");
  deadline.addEventListener("abort", stop, { once: true });
  try {
    let origin = "";
    for await (const line of createInterface({ input: child.stdout })) {
      const match = /listening on port (\d+)$/.exec(line);
      if (match) {
        origin = "http://127.0.0.1:" + match[1];
        break;
      }
    }
    expect(origin).toBeTruthy();
    for (const path of ["/", "/app.js", "/api.mjs", "/hospital/dashboard.html", "/hospital/js/api.js", "/health"]) {
      const response = await fetch(origin + path, { signal: deadline });
      expect(response.status).toBe(200);
      expect(await response.text()).toBeTruthy();
    }
    expect((await fetch(origin + "/api/appointments", { signal: deadline })).status).toBe(401);
    const stream = await fetch(origin + "/api/doctors/" + doctor.id + "/stream", {
      headers: { "X-MediQueue-Secret": secret, "X-MediQueue-Role": "staff" },
      signal: deadline,
    });
    expect(stream.headers.get("content-type")).toMatch(/text\/event-stream/);
    const reader = stream.body!.getReader();
    const connected = await reader.read();
    expect(new TextDecoder().decode(connected.value)).toContain("CONNECTED");
    if (process.platform === "win32") {
      child.send("shutdown");
    } else {
      child.kill("SIGTERM");
    }
    expect((await reader.read()).done).toBe(true);
    expect(await exit).toEqual([0, null]);
  } finally {
    deadline.removeEventListener("abort", stop);
    if (child.exitCode === null && child.signalCode === null) stop();
    await exit;
  }
}, 10000);
