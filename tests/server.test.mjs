import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { chmod, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const __dirname = dirname(fileURLToPath(import.meta.url));
const SERVER_PATH = resolve(__dirname, "../server/index.mjs");

/**
 * Helper to create a lightweight MCP stdio client connected to our server.
 */
function createMcpClient(envOverrides = {}) {
  const child = spawn(process.execPath, [SERVER_PATH], {
    env: { ...process.env, ...envOverrides },
    stdio: ["pipe", "pipe", "pipe"]
  });

  let buffer = "";
  const pending = new Map();
  let stderr = "";

  child.stderr.setEncoding("utf8");
  child.stderr.on("data", (chunk) => {
    stderr += chunk;
  });

  child.stdout.setEncoding("utf8");
  child.stdout.on("data", (chunk) => {
    buffer += chunk;
    let idx;
    while ((idx = buffer.indexOf("\n")) !== -1) {
      const line = buffer.slice(0, idx).trim();
      buffer = buffer.slice(idx + 1);
      if (!line) continue;
      const msg = JSON.parse(line);
      if (msg.id !== undefined && pending.has(msg.id)) {
        const { resolve: res } = pending.get(msg.id);
        pending.delete(msg.id);
        res(msg);
      }
    }
  });

  let nextId = 1;

  return {
    request(method, params = {}) {
      const id = nextId++;
      return new Promise((res, rej) => {
        const timeout = setTimeout(() => {
          pending.delete(id);
          rej(new Error(`Timeout waiting for response to ${method}. stderr: ${stderr}`));
        }, 10_000);
        pending.set(id, {
          resolve: (msg) => {
            clearTimeout(timeout);
            res(msg);
          }
        });
        child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
      });
    },
    notify(method, params = {}) {
      child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", method, params })}\n`);
    },
    async close() {
      child.stdin.end();
      await new Promise((res) => child.once("close", res));
    }
  };
}

/**
 * Create executable mock CLI scripts for `codex` and `claude`.
 */
async function createMockClis({ codexFail = false, claudeFail = false } = {}) {
  const dir = await mkdtemp(join(tmpdir(), "mock-clis-"));

  const codexBin = join(dir, "mock-codex");
  const codexScript = `#!/usr/bin/env node
const fs = require("node:fs");
const args = process.argv.slice(2);
if (args.includes("--version")) {
  console.log("codex-cli 0.174.0-mock");
  process.exit(0);
}
if (${codexFail ? "true" : "false"}) {
  console.error("Mock codex auth error");
  process.exit(1);
}
let stdin = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (c) => (stdin += c));
process.stdin.on("end", () => {
  const outIdx = args.indexOf("-o");
  const modelIdx = args.indexOf("-m");
  const cfgIdx = args.indexOf("-c");
  const resumeIdx = args.indexOf("resume");
  const modelVal = modelIdx !== -1 ? args[modelIdx + 1] : "none";
  const cfgVal = cfgIdx !== -1 ? args[cfgIdx + 1] : "none";
  const resumeVal = resumeIdx !== -1 ? args[resumeIdx + 1] : "none";
  const hasMemory = stdin.includes("<project_memory>");
  const hasLogs = stdin.includes("<external_logs>");
  const review = "### 1. 总体结论\\n- Verdict: APPROVE_WITH_SUGGESTIONS\\n- flags=" + modelVal + "|" + cfgVal + "|resume=" + resumeVal + "|mem=" + hasMemory + "|logs=" + hasLogs;
  if (outIdx !== -1 && args[outIdx + 1]) {
    fs.writeFileSync(args[outIdx + 1], review, "utf8");
  }
  console.error("session id: codex-sess-99");
  console.log("codex exec completed");
});
`;
  await writeFile(codexBin, codexScript, "utf8");
  await chmod(codexBin, 0o755);

  const claudeBin = join(dir, "mock-claude");
  const claudeScript = `#!/usr/bin/env node
const args = process.argv.slice(2);
if (args.includes("--version")) {
  console.log("claude-code 2.1.340-mock");
  process.exit(0);
}
if (${claudeFail ? "true" : "false"}) {
  console.error("Mock claude failure");
  process.exit(1);
}
let stdin = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (c) => (stdin += c));
process.stdin.on("end", () => {
  const modelIdx = args.indexOf("--model");
  const effortIdx = args.indexOf("--effort");
  const resumeIdx = args.indexOf("--resume");
  const modelVal = modelIdx !== -1 ? args[modelIdx + 1] : "claude-opus-5-5-mock";
  const effortVal = effortIdx !== -1 ? args[effortIdx + 1] : "none";
  const resumeVal = resumeIdx !== -1 ? args[resumeIdx + 1] : "none";
  const hasMemory = stdin.includes("<project_memory>");
  const hasLogs = stdin.includes("<external_logs>");
  const payload = {
    type: "result",
    subtype: "success",
    is_error: false,
    model: modelVal,
    total_cost_usd: 0.0123,
    session_id: resumeVal !== "none" ? resumeVal : "claude-sess-77",
    result: "### 1. 总体结论\\n- Verdict: REQUEST_CHANGES\\n- flags=" + modelVal + "|" + effortVal + "|resume=" + resumeVal + "|mem=" + hasMemory + "|logs=" + hasLogs
  };
  console.log(JSON.stringify(payload));
});
`;
  await writeFile(claudeBin, claudeScript, "utf8");
  await chmod(claudeBin, 0o755);

  return {
    dir,
    codexBin,
    claudeBin,
    cleanup: () => rm(dir, { recursive: true, force: true })
  };
}

test("MCP v2.0 handshake, shared memory/logs context injection, and followup_review", async () => {
  const mocks = await createMockClis();
  const workDir = await mkdtemp(join(tmpdir(), "mock-ws-"));
  await writeFile(join(workDir, "GEMINI.md"), "# Rule\nAlways use strict mode.", "utf8");
  await writeFile(join(workDir, "test.log"), "FAIL auth.test.js: expected 200 got 401\n", "utf8");

  const client = createMcpClient({
    CODEX_BIN: mocks.codexBin,
    CLAUDE_BIN: mocks.claudeBin
  });

  try {
    // 1. Initialize
    const initRes = await client.request("initialize", {
      protocolVersion: "2025-03-26",
      capabilities: {},
      clientInfo: { name: "test-client", version: "2.0.0" }
    });
    assert.equal(initRes.result.serverInfo.version, "2.0.0");
    client.notify("notifications/initialized");

    // 2. List tools (includes followup_review)
    const listRes = await client.request("tools/list");
    const toolNames = listRes.result.tools.map((t) => t.name);
    assert.deepEqual(toolNames, [
      "review_with_both",
      "review_with_codex",
      "review_with_claude",
      "followup_review",
      "check_reviewers_health"
    ]);

    // 3. Health check includes version and auth hint
    const healthRes = await client.request("tools/call", {
      name: "check_reviewers_health",
      arguments: {}
    });
    assert.equal(healthRes.result.isError, false);
    assert.match(healthRes.result.content[0].text, /codex-cli 0\.174\.0-mock/);
    assert.match(healthRes.result.content[0].text, /Auth:/);

    // 4. Parallel review_with_both with memory + logs + model + effort
    const reviewRes = await client.request("tools/call", {
      name: "review_with_both",
      arguments: {
        content: "export const calc = (x) => x * 2;",
        review_type: "code",
        working_dir: workDir,
        include_project_memory: true,
        log_paths: ["test.log"],
        constraints: ["Do not add Redis"],
        codex_model: "gpt-6.2-astra",
        codex_reasoning_effort: "xhigh",
        claude_model: "opus",
        claude_effort: "high"
      }
    });
    assert.equal(reviewRes.result.isError, false);
    const text = reviewRes.result.content[0].text;
    assert.match(text, /GEMINI\.md/);
    assert.match(text, /test\.log/);
    assert.match(text, /flags=gpt-6\.2-astra\|model_reasoning_effort=xhigh\|resume=none\|mem=true\|logs=true/);
    assert.match(text, /flags=opus\|high\|resume=none\|mem=true\|logs=true/);
    assert.match(text, /codex-sess-99/);
    assert.match(text, /claude-sess-77/);

    // 5. Multi-turn followup_review with session_id
    const followupRes = await client.request("tools/call", {
      name: "followup_review",
      arguments: {
        reviewer: "claude",
        session_id: "claude-sess-77",
        message: "Auth check is handled in middleware.ts, please re-evaluate.",
        working_dir: workDir
      }
    });
    assert.equal(followupRes.result.isError, false);
    assert.match(followupRes.result.content[0].text, /resume=claude-sess-77/);
  } finally {
    await client.close();
    await mocks.cleanup();
    await rm(workDir, { recursive: true, force: true });
  }
});

test("review_with_codex reports clear error when working_dir does not exist", async () => {
  const mocks = await createMockClis();
  const client = createMcpClient({
    CODEX_BIN: mocks.codexBin,
    CLAUDE_BIN: mocks.claudeBin
  });

  try {
    await client.request("initialize", { protocolVersion: "2025-03-26" });
    const res = await client.request("tools/call", {
      name: "review_with_codex",
      arguments: {
        content: "const x = 1;",
        working_dir: "/path/that/definitely/does/not/exist-xyz"
      }
    });
    assert.equal(res.result.isError, true);
    assert.match(res.result.content[0].text, /Working directory.*does not exist/);
  } finally {
    await client.close();
    await mocks.cleanup();
  }
});

test("review_with_both degrades gracefully when one reviewer fails", async () => {
  const mocks = await createMockClis({ codexFail: true, claudeFail: false });
  const client = createMcpClient({
    CODEX_BIN: mocks.codexBin,
    CLAUDE_BIN: mocks.claudeBin
  });

  try {
    await client.request("initialize", { protocolVersion: "2025-03-26" });
    const res = await client.request("tools/call", {
      name: "review_with_both",
      arguments: {
        content: "Plan: use SQLite for caching.",
        review_type: "plan"
      }
    });
    assert.equal(res.result.isError, false);
    const text = res.result.content[0].text;
    assert.match(text, /OpenAI Codex 审核结果（调用失败）/);
    assert.match(text, /Mock codex auth error/);
    assert.match(text, /Claude Code 审核结果/);
  } finally {
    await client.close();
    await mocks.cleanup();
  }
});
