import { spawn } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const rootDir = path.resolve(__dirname, "..");
const workerEntry = path.resolve(rootDir, "wa-worker", "src", "server.js");

const isWindows = process.platform === "win32";
const npmCmd = isWindows ? "npm.cmd" : "npm";

console.log("Starting Giggs Next.js dev server + WhatsApp OTP worker...");

const nextProc = spawn(npmCmd, ["run", "dev"], {
  cwd: rootDir,
  stdio: "inherit",
  shell: isWindows,
  env: { ...process.env },
});

const workerProc = spawn(process.execPath, [workerEntry], {
  cwd: rootDir,
  stdio: "inherit",
  shell: false,
  env: { ...process.env },
});

function terminateChild(proc) {
  if (!proc || proc.killed) return;
  try {
    if (isWindows && proc.pid) {
      spawn("taskkill", ["/pid", String(proc.pid), "/f", "/t"]);
    } else {
      proc.kill("SIGINT");
    }
  } catch {
    // Ignore child kill errors
  }
}

function cleanup(code = 0) {
  terminateChild(nextProc);
  terminateChild(workerProc);
  process.exit(code);
}

process.on("SIGINT", () => cleanup(0));
process.on("SIGTERM", () => cleanup(0));
process.on("exit", () => cleanup(0));

nextProc.on("exit", (code) => {
  if (code && code !== 0) {
    console.error(`[next] Next.js exited with code ${code}`);
  }
});

workerProc.on("exit", (code) => {
  if (code && code !== 0) {
    console.error(`[wa-worker] WhatsApp worker exited with code ${code}`);
  }
});
