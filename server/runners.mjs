import { spawn } from "node:child_process";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

const DEFAULT_TIMEOUT_MS = Number(process.env.REVIEW_TIMEOUT_MS) || 180_000;

/**
 * Spawn a child process, optionally pipe stdin, collect stdout/stderr,
 * and enforce a hard timeout with SIGTERM -> SIGKILL escalation.
 */
export function runProcess(command, args, options = {}) {
  const {
    cwd = process.cwd(),
    env = process.env,
    stdinText = null,
    timeoutMs = DEFAULT_TIMEOUT_MS
  } = options;

  return new Promise((resolve) => {
    const start = Date.now();
    let stdout = "";
    let stderr = "";
    let timedOut = false;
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

    let killTimer = null;
    const timer = setTimeout(() => {
      timedOut = true;
      try {
        child.kill("SIGTERM");
      } catch {
        // ignore
      }
      killTimer = setTimeout(() => {
        try {
          child.kill("SIGKILL");
        } catch {
          // ignore
        }
      }, 3000);
    }, timeoutMs);

    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk) => {
      stdout += chunk;
    });
    child.stderr.on("data", (chunk) => {
      stderr += chunk;
    });

    child.on("error", (err) => {
      clearTimeout(timer);
      if (killTimer) clearTimeout(killTimer);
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

    child.on("close", (code, signal) => {
      clearTimeout(timer);
      if (killTimer) clearTimeout(killTimer);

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
        signal,
        stdout,
        stderr,
        error:
          code === 0
            ? null
            : `Command "${command}" exited with code ${code}${signal ? ` (signal: ${signal})` : ""}.\n${(stderr || stdout).trim()}`
      });
    });

    if (stdinText !== null && stdinText !== undefined) {
      child.stdin.write(stdinText);
    }
    child.stdin.end();
  });
}

/**
 * Check whether a CLI binary is installed and executable.
 */
export async function checkCliHealth(name, bin, versionArgs = ["--version"]) {
  const res = await runProcess(bin, versionArgs, { timeoutMs: 10_000 });
  if (res.ok) {
    const versionLine = (res.stdout || res.stderr).trim().split(/\r?\n/)[0] || "installed";
    return {
      name,
      bin,
      available: true,
      version: versionLine,
      durationMs: res.durationMs
    };
  }
  return {
    name,
    bin,
    available: false,
    version: null,
    error: res.error,
    durationMs: res.durationMs
  };
}

/**
 * Invoke OpenAI Codex CLI in non-interactive read-only review mode (`codex exec`).
 */
export async function runCodexReview({
  prompt,
  workingDir = process.cwd(),
  model = process.env.CODEX_MODEL || "",
  reasoningEffort = process.env.CODEX_REASONING_EFFORT || "",
  timeoutMs = DEFAULT_TIMEOUT_MS,
  bin = process.env.CODEX_BIN || "codex"
}) {
  const tempDir = await mkdtemp(join(tmpdir(), "codex-review-"));
  const outputPath = join(tempDir, "last-message.md");

  try {
    const args = [
      "exec",
      "--sandbox",
      "read-only",
      "--skip-git-repo-check",
      "-o",
      outputPath
    ];

    if (model && model.trim()) {
      args.push("-m", model.trim());
    }

    if (reasoningEffort && reasoningEffort.trim()) {
      args.push("-c", `model_reasoning_effort=${reasoningEffort.trim()}`);
    }

    // Read prompt from stdin via `-` to avoid shell escaping or argv length limits.
    args.push("-");

    const res = await runProcess(bin, args, {
      cwd: workingDir,
      stdinText: prompt,
      timeoutMs
    });

    if (!res.ok) {
      return {
        ok: false,
        reviewer: "codex",
        model: model || "default",
        effort: reasoningEffort || "default",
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
      durationMs: res.durationMs,
      output: finalMessage,
      error: null
    };
  } finally {
    await rm(tempDir, { recursive: true, force: true }).catch(() => {});
  }
}

/**
 * Invoke Claude Code CLI in non-interactive read-only review mode (`claude -p`).
 */
export async function runClaudeReview({
  prompt,
  workingDir = process.cwd(),
  model = process.env.CLAUDE_MODEL || "",
  effort = process.env.CLAUDE_EFFORT || "",
  maxTurns = Number(process.env.CLAUDE_MAX_TURNS) || 5,
  allowWorkspaceRead = true,
  timeoutMs = DEFAULT_TIMEOUT_MS,
  bin = process.env.CLAUDE_BIN || "claude"
}) {
  const args = [
    "-p",
    "--output-format",
    "json",
    "--permission-mode",
    "dontAsk",
    "--max-turns",
    String(maxTurns)
  ];

  if (allowWorkspaceRead) {
    args.push("--allowedTools", "Read,Grep,Glob");
  }

  if (model && model.trim()) {
    args.push("--model", model.trim());
  }

  if (effort && effort.trim()) {
    args.push("--effort", effort.trim());
  }

  const res = await runProcess(bin, args, {
    cwd: workingDir,
    stdinText: prompt,
    timeoutMs
  });

  if (!res.ok) {
    return {
      ok: false,
      reviewer: "claude-code",
      model: model || "default",
      effort: effort || "default",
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
      sessionId: parsed.session_id,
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
      durationMs: res.durationMs,
      output: rawStdout,
      error: null
    };
  }
}
