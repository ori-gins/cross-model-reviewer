import { spawn } from "node:child_process";
import { access, mkdtemp, readFile, rm, stat } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";

const DEFAULT_TIMEOUT_MS = Number(process.env.REVIEW_TIMEOUT_MS) || 180_000;
const HIGH_EFFORT_TIMEOUT_MS = Number(process.env.REVIEW_HIGH_EFFORT_TIMEOUT_MS) || 360_000;

const activeChildren = new Set();

function terminateChild(child) {
  if (!child || child.killed) return;
  try {
    child.kill("SIGTERM");
  } catch {
    // ignore
  }
  const forceTimer = setTimeout(() => {
    try {
      child.kill("SIGKILL");
    } catch {
      // ignore
    }
  }, 3000);
  forceTimer.unref?.();
}

/**
 * Terminate all currently running child processes (e.g., on MCP server shutdown).
 */
export function killAllActiveProcesses() {
  for (const child of activeChildren) {
    terminateChild(child);
  }
  activeChildren.clear();
}

/**
 * Pick an appropriate default timeout based on reasoning effort.
 */
export function resolveTimeoutMs(requestedTimeoutMs, effort = "") {
  if (typeof requestedTimeoutMs === "number" && requestedTimeoutMs > 0) {
    return requestedTimeoutMs;
  }
  const normalized = String(effort || "").trim().toLowerCase();
  if (normalized === "xhigh" || normalized === "max") {
    return Math.max(DEFAULT_TIMEOUT_MS, HIGH_EFFORT_TIMEOUT_MS);
  }
  return DEFAULT_TIMEOUT_MS;
}

async function ensureDirectoryExists(dirPath) {
  try {
    const info = await stat(dirPath);
    if (!info.isDirectory()) {
      return `Working directory "${dirPath}" exists but is not a directory.`;
    }
    return null;
  } catch {
    return `Working directory "${dirPath}" does not exist or is not accessible.`;
  }
}

/**
 * Spawn a child process, optionally pipe stdin, collect stdout/stderr,
 * and enforce hard timeout + AbortSignal cancellation without EPIPE crashes.
 */
export async function runProcess(command, args, options = {}) {
  const {
    cwd = process.cwd(),
    env = process.env,
    stdinText = null,
    timeoutMs = DEFAULT_TIMEOUT_MS,
    signal = null
  } = options;

  const cwdErr = await ensureDirectoryExists(cwd);
  if (cwdErr) {
    return {
      ok: false,
      exitCode: null,
      stdout: "",
      stderr: cwdErr,
      error: cwdErr,
      durationMs: 0
    };
  }

  if (signal?.aborted) {
    return {
      ok: false,
      exitCode: null,
      stdout: "",
      stderr: "",
      error: `Process "${command}" cancelled before start.`,
      cancelled: true,
      durationMs: 0
    };
  }

  return new Promise((resolve) => {
    const start = Date.now();
    let stdout = "";
    let stderr = "";
    let timedOut = false;
    let cancelled = false;
    let settled = false;

    const finish = (result) => {
      if (settled) return;
      settled = true;
      resolve({
        ...result,
        durationMs: Date.now() - start
      });
    };

    let child;
    try {
      child = spawn(command, args, {
        cwd,
        env,
        stdio: ["pipe", "pipe", "pipe"]
      });
    } catch (err) {
      finish({
        ok: false,
        exitCode: null,
        stdout: "",
        stderr: err.message,
        error: `Failed to spawn "${command}": ${err.message}`
      });
      return;
    }

    activeChildren.add(child);

    // Prevent unhandled EPIPE if the child exits before reading all stdin.
    child.stdin.on("error", () => {});

    const onAbort = () => {
      cancelled = true;
      terminateChild(child);
    };
    if (signal) {
      signal.addEventListener("abort", onAbort, { once: true });
    }

    const timer = setTimeout(() => {
      timedOut = true;
      terminateChild(child);
    }, timeoutMs);

    const cleanup = () => {
      clearTimeout(timer);
      activeChildren.delete(child);
      if (signal) {
        signal.removeEventListener("abort", onAbort);
      }
    };

    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk) => {
      stdout += chunk;
    });
    child.stderr.on("data", (chunk) => {
      stderr += chunk;
    });

    child.on("error", (err) => {
      cleanup();
      const hint =
        err.code === "ENOENT"
          ? `Command "${command}" not found in PATH. Please install it or configure its absolute path in mcp_config.json.`
          : err.message;
      finish({
        ok: false,
        exitCode: null,
        stdout,
        stderr,
        error: hint
      });
    });

    child.on("close", (code, exitSignal) => {
      cleanup();

      if (cancelled) {
        finish({
          ok: false,
          exitCode: code,
          stdout,
          stderr,
          cancelled: true,
          error: `Process "${command}" was cancelled by client.`
        });
        return;
      }

      if (timedOut) {
        finish({
          ok: false,
          exitCode: code,
          stdout,
          stderr,
          error: `Process "${command}" timed out after ${timeoutMs}ms.`
        });
        return;
      }

      finish({
        ok: code === 0,
        exitCode: code,
        signal: exitSignal,
        stdout,
        stderr,
        error:
          code === 0
            ? null
            : `Command "${command}" exited with code ${code}${exitSignal ? ` (signal: ${exitSignal})` : ""}.\n${(stderr || stdout).trim()}`
      });
    });

    if (stdinText !== null && stdinText !== undefined) {
      child.stdin.write(stdinText);
    }
    child.stdin.end();
  });
}

async function pathExists(targetPath) {
  try {
    await access(targetPath);
    return true;
  } catch {
    return false;
  }
}

/**
 * Check whether a CLI binary is installed and detect likely auth/config presence.
 */
export async function checkCliHealth(name, bin, versionArgs = ["--version"], authCheck = null) {
  const res = await runProcess(bin, versionArgs, { timeoutMs: 10_000 });
  let authHint = null;
  if (authCheck) {
    authHint = await authCheck();
  }

  if (res.ok) {
    const versionLine = (res.stdout || res.stderr).trim().split(/\r?\n/)[0] || "installed";
    return {
      name,
      bin,
      available: true,
      version: versionLine,
      authHint,
      durationMs: res.durationMs
    };
  }
  return {
    name,
    bin,
    available: false,
    version: null,
    authHint,
    error: res.error,
    durationMs: res.durationMs
  };
}

export async function checkCodexAuthHint() {
  if (process.env.CODEX_API_KEY || process.env.OPENAI_API_KEY) {
    return "API key env detected";
  }
  const codexHome = process.env.CODEX_HOME || join(homedir(), ".codex");
  if (await pathExists(join(codexHome, "auth.json")) || await pathExists(join(codexHome, "config.toml"))) {
    return `Local config found (${codexHome})`;
  }
  return "No local auth detected (run `codex login` or set CODEX_API_KEY)";
}

export async function checkClaudeAuthHint() {
  if (process.env.ANTHROPIC_API_KEY) {
    return "ANTHROPIC_API_KEY env detected";
  }
  const claudeDir = join(homedir(), ".claude");
  const claudeJson = join(homedir(), ".claude.json");
  if ((await pathExists(claudeDir)) || (await pathExists(claudeJson))) {
    return "Local Claude config found (~/.claude)";
  }
  return "No local auth detected (run `claude` to sign in or set ANTHROPIC_API_KEY)";
}

/**
 * Invoke OpenAI Codex CLI in non-interactive read-only review mode (`codex exec`),
 * or continue an existing session (`codex exec resume <sessionId>`).
 */
export async function runCodexReview({
  prompt,
  workingDir = process.cwd(),
  model = process.env.CODEX_MODEL || "",
  reasoningEffort = process.env.CODEX_REASONING_EFFORT || "",
  sessionId = "",
  ephemeral = process.env.CODEX_EPHEMERAL === "true",
  timeoutMs = null,
  signal = null,
  bin = process.env.CODEX_BIN || "codex"
}) {
  const effectiveTimeout = resolveTimeoutMs(timeoutMs, reasoningEffort);
  const tempDir = await mkdtemp(join(tmpdir(), "codex-review-"));
  const outputPath = join(tempDir, "last-message.md");

  try {
    const args = ["exec", "--sandbox", "read-only", "--skip-git-repo-check", "-o", outputPath];

    if (model && model.trim()) {
      args.push("-m", model.trim());
    }

    if (reasoningEffort && reasoningEffort.trim()) {
      args.push("-c", `model_reasoning_effort=${reasoningEffort.trim()}`);
    }

    if (sessionId && sessionId.trim()) {
      args.push("resume", sessionId.trim(), "-");
    } else {
      if (ephemeral) {
        args.push("--ephemeral");
      }
      // Read prompt from stdin via `-` to avoid shell escaping or argv length limits.
      args.push("-");
    }

    const res = await runProcess(bin, args, {
      cwd: workingDir,
      stdinText: prompt,
      timeoutMs: effectiveTimeout,
      signal
    });

    // Best-effort extraction of Codex session ID from stderr/stdout header
    const combinedLog = `${res.stderr}\n${res.stdout}`;
    const sessionMatch = /session\s+id\s*[:=]\s*([a-zA-Z0-9_-]+)/i.exec(combinedLog);
    const detectedSessionId = sessionMatch ? sessionMatch[1] : sessionId || undefined;

    if (!res.ok) {
      return {
        ok: false,
        reviewer: "codex",
        model: model || "default",
        effort: reasoningEffort || "default",
        sessionId: detectedSessionId,
        durationMs: res.durationMs,
        output: "",
        error: res.error
      };
    }

    let finalMessage = "";
    try {
      finalMessage = (await readFile(outputPath, "utf8")).trim();
    } catch {
      // Fallback to stdout if the CLI version didn't write the output file.
    }

    if (!finalMessage) {
      finalMessage = res.stdout.trim();
    }

    if (!finalMessage) {
      return {
        ok: false,
        reviewer: "codex",
        model: model || "default",
        effort: reasoningEffort || "default",
        sessionId: detectedSessionId,
        durationMs: res.durationMs,
        output: "",
        error: "Codex CLI exited 0 but produced empty output."
      };
    }

    return {
      ok: true,
      reviewer: "codex",
      model: model || "default",
      effort: reasoningEffort || "default",
      sessionId: detectedSessionId,
      durationMs: res.durationMs,
      output: finalMessage,
      error: null
    };
  } finally {
    await rm(tempDir, { recursive: true, force: true }).catch(() => {});
  }
}

/**
 * Invoke Claude Code CLI in non-interactive read-only review mode (`claude -p`),
 * or resume an existing session via `--resume <sessionId>`.
 */
export async function runClaudeReview({
  prompt,
  workingDir = process.cwd(),
  model = process.env.CLAUDE_MODEL || "",
  effort = process.env.CLAUDE_EFFORT || "",
  sessionId = "",
  maxTurns = Number(process.env.CLAUDE_MAX_TURNS) || 5,
  allowWorkspaceRead = true,
  bare = process.env.CLAUDE_BARE === "true",
  timeoutMs = null,
  signal = null,
  bin = process.env.CLAUDE_BIN || "claude"
}) {
  const effectiveTimeout = resolveTimeoutMs(timeoutMs, effort);
  const args = [
    "-p",
    "--output-format",
    "json",
    "--permission-mode",
    "dontAsk",
    "--max-turns",
    String(maxTurns)
  ];

  if (bare) {
    args.push("--bare");
  }

  if (allowWorkspaceRead) {
    args.push("--allowedTools", "Read,Grep,Glob");
  } else {
    args.push("--tools", "");
  }

  if (model && model.trim()) {
    args.push("--model", model.trim());
  }

  if (effort && effort.trim()) {
    args.push("--effort", effort.trim());
  }

  if (sessionId && sessionId.trim()) {
    args.push("--resume", sessionId.trim());
  }

  const res = await runProcess(bin, args, {
    cwd: workingDir,
    stdinText: prompt,
    timeoutMs: effectiveTimeout,
    signal
  });

  if (!res.ok) {
    return {
      ok: false,
      reviewer: "claude-code",
      model: model || "default",
      effort: effort || "default",
      sessionId: sessionId || undefined,
      durationMs: res.durationMs,
      output: "",
      error: res.error
    };
  }

  const rawStdout = res.stdout.trim();
  if (!rawStdout) {
    return {
      ok: false,
      reviewer: "claude-code",
      model: model || "default",
      effort: effort || "default",
      sessionId: sessionId || undefined,
      durationMs: res.durationMs,
      output: "",
      error: "Claude Code CLI exited 0 but produced empty output."
    };
  }

  // Parse Claude Code's `--output-format json` payload when available.
  try {
    const parsed = JSON.parse(rawStdout);
    if (parsed.is_error) {
      return {
        ok: false,
        reviewer: "claude-code",
        model: parsed.model || model || "default",
        effort: effort || "default",
        sessionId: parsed.session_id || sessionId || undefined,
        durationMs: res.durationMs,
        costUsd: parsed.total_cost_usd,
        output: "",
        error: parsed.result || `Claude Code returned error subtype: ${parsed.subtype || "unknown"}`
      };
    }

    const text =
      typeof parsed.result === "string"
        ? parsed.result.trim()
        : JSON.stringify(parsed, null, 2);

    return {
      ok: true,
      reviewer: "claude-code",
      model: parsed.model || model || "default",
      effort: effort || "default",
      durationMs: res.durationMs,
      costUsd: parsed.total_cost_usd,
      sessionId: parsed.session_id || sessionId || undefined,
      output: text,
      error: null
    };
  } catch {
    // Fallback if Claude returned plain text
    return {
      ok: true,
      reviewer: "claude-code",
      model: model || "default",
      effort: effort || "default",
      sessionId: sessionId || undefined,
      durationMs: res.durationMs,
      output: rawStdout,
      error: null
    };
  }
}
