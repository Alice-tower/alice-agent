import { spawn } from "node:child_process";
import { dirname } from "node:path";
import type { ScheduledTaskRun } from "../api/scheduled-tasks.ts";

const outputLimit = 16 * 1024;
const timeoutMs = 5 * 60_000;
const scriptEnvNames = ["PATH", "HOME", "LANG", "LC_ALL", "TZ", "TMPDIR", "TEMP", "TMP", "USERPROFILE", "SystemRoot", "PATHEXT"];
type ScriptResult = {
  status: "completed" | "failed" | "interrupted";
  started: boolean;
  output: ScheduledTaskRun["scriptResult"];
  reason: ScheduledTaskRun["reason"];
};

function outputBuffer() {
  const chunks: Buffer[] = [];
  let size = 0;
  let truncated = false;
  return {
    append(chunk: Buffer) {
      const kept = Math.min(chunk.length, outputLimit - size);
      if (kept > 0) {
        chunks.push(Buffer.from(chunk.subarray(0, kept)));
        size += kept;
      }
      truncated ||= kept < chunk.length;
    },
    text: () => Buffer.concat(chunks, size).toString("utf8"),
    truncated: () => truncated,
  };
}

export function executeScript(path: string, signal: AbortSignal): Promise<ScriptResult> {
  const interruption = { code: "interrupted", message: "后端停止，脚本执行中断。" };
  if (signal.aborted) return Promise.resolve({ status: "interrupted", started: false, output: null, reason: interruption });
  const env = Object.fromEntries(scriptEnvNames.map(name => [name, process.env[name]]));
  const ownGroup = process.platform !== "win32";
  const child = spawn(path, [], {
    cwd: dirname(path), env, shell: false, detached: ownGroup, windowsHide: true, stdio: ["ignore", "pipe", "pipe"],
  });
  const stdout = outputBuffer();
  const stderr = outputBuffer();
  child.stdout.on("data", (chunk: Buffer) => stdout.append(chunk));
  child.stderr.on("data", (chunk: Buffer) => stderr.append(chunk));

  return new Promise(resolve => {
    let started = false;
    let launchFailed = false;
    let finished = false;
    let termination: "timeout" | "shutdown" | undefined;
    let forceStop: ReturnType<typeof setTimeout> | undefined;
    const send = (signal: NodeJS.Signals | 0): boolean => {
      if (child.pid === undefined) return false;
      try {
        return ownGroup ? process.kill(-child.pid, signal) : child.kill(signal);
      } catch (error) {
        if (error instanceof Error && "code" in error && error.code === "ESRCH") return false;
        console.error("Could not send a signal to a scheduled script.");
        return true; // The process group may still exist.
      }
    };
    const terminate = (cause: typeof termination) => {
      if (termination) return;
      termination = cause;
      send("SIGTERM");
      forceStop = setTimeout(() => {
        send("SIGKILL");
        // A descendant can still hold an inherited output pipe open.
        child.stdout.destroy();
        child.stderr.destroy();
        child.unref();
        finish(child.exitCode);
      }, 1_000);
    };
    const shutdown = () => terminate("shutdown");
    const timeout = setTimeout(() => terminate("timeout"), timeoutMs).unref();
    signal.addEventListener("abort", shutdown, { once: true });
    child.once("spawn", () => { started = true; });
    child.on("error", () => { if (!started) launchFailed = true; });
    const finish = (exitCode: number | null) => {
      if (finished) return;
      finished = true;
      clearTimeout(timeout);
      clearTimeout(forceStop);
      signal.removeEventListener("abort", shutdown);
      const output = started ? {
        exitCode, stdout: stdout.text(), stderr: stderr.text(), truncated: stdout.truncated() || stderr.truncated(),
      } : null;
      if (termination === "shutdown") resolve({ status: "interrupted", started, output, reason: interruption });
      else if (termination === "timeout") resolve({
        status: "failed", started, output, reason: { code: "script-timeout", message: "脚本超过 5 分钟执行时限。" },
      });
      else if (launchFailed) resolve({
        status: "failed", started, output, reason: { code: "script-start", message: "无法启动脚本，请检查路径与执行权限。" },
      });
      else if (exitCode !== 0) resolve({
        status: "failed", started, output, reason: {
          code: "script-exit", message: exitCode === null ? "脚本被信号终止。" : "脚本以非零状态退出。",
        },
      });
      else resolve({ status: "completed", started, output, reason: null });
    };
    child.once("close", exitCode => {
      // Closing the leader's pipes does not mean its process group has exited.
      if (termination && ownGroup && send(0)) return;
      finish(exitCode);
    });
  });
}
