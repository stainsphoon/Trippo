#!/usr/bin/env node
/**
 * Trippo Live Preview Runner
 * - Runs the local dev server (`npm run dev`)
 * - Polls origin/<current-branch> every 2.5s and fast-forwards on new commits
 * - Lets Vite HMR handle frontend changes seamlessly without restarting Express
 * - Automatically runs `npm install` when package.json changes and restarts the
 *   server when backend files (server.ts, vite.config.ts, server-imported services) change
 */
import { spawn, execFile } from "node:child_process";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);
const POLL_INTERVAL_MS = 2500;
const NPM_CMD = process.platform === "win32" ? "npm.cmd" : "npm";

let serverProc = null;
let isSyncing = false;
let isShuttingDown = false;
let branch = "dev";

async function git(args) {
  const { stdout } = await execFileAsync("git", args, { cwd: process.cwd() });
  return stdout.trim();
}

function startDevServer() {
  if (isShuttingDown) return;
  console.log("[Trippo Live] 개발 서버를 시작합니다...");
  serverProc = spawn(NPM_CMD, ["run", "dev"], {
    cwd: process.cwd(),
    stdio: "inherit",
    env: { ...process.env, DISABLE_HMR: "false" },
  });

  serverProc.on("exit", (code, signal) => {
    serverProc = null;
    if (!isShuttingDown && signal !== "SIGTERM" && code !== 0) {
      console.error(`[Trippo Live] 서버가 종료되었습니다 (code=${code}). 변경사항 감지 시 자동 재시작됩니다.`);
    }
  });
}

async function stopDevServer() {
  if (!serverProc) return;
  const proc = serverProc;
  serverProc = null;
  await new Promise((resolve) => {
    const timer = setTimeout(() => {
      try { proc.kill("SIGKILL"); } catch {}
      resolve();
    }, 3000);
    proc.once("exit", () => {
      clearTimeout(timer);
      resolve();
    });
    try { proc.kill("SIGTERM"); } catch {
      clearTimeout(timer);
      resolve();
    }
  });
}

async function runNpmInstall() {
  console.log("[Trippo Live] package.json 변경 감지 -> npm install 실행 중...");
  await new Promise((resolve, reject) => {
    const proc = spawn(NPM_CMD, ["install"], { cwd: process.cwd(), stdio: "inherit" });
    proc.on("exit", (code) => (code === 0 ? resolve() : reject(new Error(`npm install exited with ${code}`))));
  });
}

function needsServerRestart(changedFiles) {
  return changedFiles.some((file) =>
    file === "server.ts" ||
    file === "vite.config.ts" ||
    file === "package.json" ||
    file === "package-lock.json" ||
    file.startsWith("src/services/") ||
    file.startsWith("src/config/")
  );
}

async function pollAndSync() {
  if (isSyncing || isShuttingDown) return;
  isSyncing = true;
  try {
    await git(["fetch", "origin", branch, "--quiet"]);
    const localSha = await git(["rev-parse", "HEAD"]);
    const remoteSha = await git(["rev-parse", `origin/${branch}`]);

    if (localSha === remoteSha) return;

    const changedRaw = await git(["diff", "--name-only", localSha, remoteSha]);
    const changedFiles = changedRaw ? changedRaw.split("\n").filter(Boolean) : [];

    // Check if local working tree has uncommitted edits to avoid overwriting user changes
    const status = await git(["status", "--porcelain"]);
    if (status) {
      console.warn(`[Trippo Live] 원격에 새 커밋(${remoteSha.slice(0, 7)})이 있지만 로컬에 커밋되지 않은 변경사항이 있어 자동 pull을 건너뛰었습니다.`);
      return;
    }

    await git(["pull", "--ff-only", "origin", branch]);
    const subject = await git(["log", "-1", "--pretty=%s"]);
    console.log(`\n[Trippo Live] 새 변경사항 반영됨 (${remoteSha.slice(0, 7)}): ${subject}`);

    if (changedFiles.includes("package.json") || changedFiles.includes("package-lock.json")) {
      await stopDevServer();
      await runNpmInstall();
      startDevServer();
    } else if (needsServerRestart(changedFiles) || !serverProc) {
      console.log("[Trippo Live] 서버 파일 변경 감지 -> 개발 서버 재시작 중...");
      await stopDevServer();
      startDevServer();
    } else {
      console.log("[Trippo Live] 프론트엔드 변경 감지 -> Vite HMR로 브라우저에 자동 반영됩니다.");
    }
  } catch (err) {
    // Network blips or transient fetch issues should not crash the watcher
    console.warn(`[Trippo Live] 동기화 확인 중 일시적 오류: ${err.message}`);
  } finally {
    isSyncing = false;
  }
}

async function main() {
  try {
    branch = await git(["rev-parse", "--abbrev-ref", "HEAD"]);
  } catch {
    branch = "dev";
  }

  console.log(`[Trippo Live] 브랜치 '${branch}' 자동 동기화 모드 시작 (주기: ${POLL_INTERVAL_MS / 1000}초)`);
  startDevServer();

  const interval = setInterval(pollAndSync, POLL_INTERVAL_MS);

  const shutdown = async () => {
    if (isShuttingDown) return;
    isShuttingDown = true;
    clearInterval(interval);
    console.log("\n[Trippo Live] 종료 중...");
    await stopDevServer();
    process.exit(0);
  };

  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
}

main();
