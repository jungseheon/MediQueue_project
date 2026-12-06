import { sseService } from "./services/sseService";
import { protectedMode } from "./middleware/access";
import app from "./app";
import { prisma } from "./prisma";
import { closeStaleEntries, processNoShows } from "./services/noShowProcessor";

const port = Number(process.env.PORT ?? 3000);

let pendingNoShows: Promise<number | void> | undefined;
function runNoShows() {
  if (pendingNoShows) return;
  // 지난날 미정리 대기표를 먼저 닫고 노쇼를 처리한다
  pendingNoShows = closeStaleEntries().then(() => processNoShows()).catch((error: unknown) => {
    console.error("Failed to process appointment no-shows", error);
  }).finally(() => { pendingNoShows = undefined; });
}

const noShowTimer = setInterval(runNoShows, 30_000);
runNoShows();

const server = app.listen(port, protectedMode ? (process.env.HOST ?? "127.0.0.1") : "127.0.0.1", () => {
  const address = server.address();
  if (address && typeof address !== "string") console.log(`MediQueue API listening on port ${address.port}`);
});

let stopping = false;
function shutdown() {
  if (stopping) return;
  stopping = true;
  clearInterval(noShowTimer);
  const deadline = setTimeout(() => process.exit(1), 15_000);
  deadline.unref();
  server.close(() => {
    void Promise.resolve(pendingNoShows).then(() => prisma.$disconnect()).then(() => process.exit(0));
  });
  sseService.closeAll();
}

for (const signal of ["SIGINT", "SIGTERM"] as const) {
  process.on(signal, shutdown);
}

if (process.send) {
  process.on("message", (message) => {
    if (message === "shutdown") shutdown();
  });
}
