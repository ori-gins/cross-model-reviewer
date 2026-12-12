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
  console.log("codex-cli 0.172.0-mock");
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
  const modelVal = modelIdx !== -1 ? args[modelIdx + 1] : "none";
  const cfgVal = cfgIdx !== -1 ? args[cfgIdx + 1] : "none";
  const review = "### 1. 总体结论 (Overall Verdict)\\n- Verdict: APPROVE_WITH_SUGGESTIONS\\n- Mock Codex reviewed " + stdin.length + " chars. flags=" + modelVal + "|" + cfgVal;
  if (outIdx !== -1 && args[outIdx + 1]) {
    fs.writeFileSync(args[outIdx + 1], review, "utf8");
  }
  console.log("codex exec completed");
});
`;
  await writeFile(codexBin, codexScript, "utf8");
  await chmod(codexBin, 0o755);

  const claudeBin = join(dir, "mock-claude");
  const claudeScript = `#!/usr/bin/env node
const args = process.argv.slice(2);
if (args.includes("--version")) {
  console.log("claude-code 2.1.327-mock");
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
  const modelVal = modelIdx !== -1 ? args[modelIdx + 1] : "claude-sonnet-4-6-mock";
  const effortVal = effortIdx !== -1 ? args[effortIdx + 1] : "none";
  const payload = {
    type: "result",
    subtype: "success",
    is_error: false,
    model: modelVal,
    total_cost_usd: 0.0123,
    session_id: "sess-mock-1",
    result: "### 1. 总体结论 (Overall Verdict)\\n- Verdict: REQUEST_CHANGES\\n- Mock Claude reviewed " + stdin.length + " chars. flags=" + modelVal + "|" + effortVal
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

test("MCP server handshake, tools/list, health check, and parallel review_with_both with model & effort", async () => {
  const mocks = await createMockClis();
  const client = createMcpClient({
    CODEX_BIN: mocks.codexBin,
    CLAUDE_BIN: mocks.claudeBin
  });

  try {
    // 1. Initialize
    const initRes = await client.request("initialize", {
      protocolVersion: "2025-03-26",
      capabilities: {},
      clientInfo: { name: "test-client", version: "1.0.0" }
    });
    assert.equal(initRes.result.protocolVersion, "2025-03-26");
    assert.equal(initRes.result.serverInfo.name, "cross-model-reviewer");

    client.notify("notifications/initialized");

    // 2. Ping
    const pingRes = await client.request("ping");
    assert.deepEqual(pingRes.result, {});

    // 3. List tools
    const listRes = await client.request("tools/list");
    const toolNames = listRes.result.tools.map((t) => t.name);
    assert.deepEqual(toolNames, [
      "review_with_both",
      "review_with_codex",
      "review_with_claude",
      "check_reviewers_health"
    ]);

    // 4. Health check
    const healthRes = await client.request("tools/call", {
      name: "check_reviewers_health",
      arguments: {}
    });
    assert.equal(healthRes.result.isError, false);
    assert.match(healthRes.result.content[0].text, /codex-cli 0\.172\.0-mock/);
    assert.match(healthRes.result.content[0].text, /claude-code 2\.1\.327-mock/);

    // 5. Parallel review_with_both with explicit models and reasoning efforts
    const reviewRes = await client.request("tools/call", {
      name: "review_with_both",
      arguments: {
        content: "export const calc = (x) => x * 2;",
        review_type: "code",
        context: "Doubles a number",
        focus_areas: ["type safety"],
        codex_model: "gpt-6.2-astra",
        codex_reasoning_effort: "xhigh",
        claude_model: "opus",
        claude_effort: "high"
      }
    });
    assert.equal(reviewRes.result.isError, false);
    const text = reviewRes.result.content[0].text;
    assert.match(text, /export const calc = \(x\) => x \* 2;/);
    assert.match(text, /flags=gpt-6\.2-astra\|model_reasoning_effort=xhigh/);
    assert.match(text, /flags=opus\|high/);
    assert.match(text, /思考强度: xhigh/);
    assert.match(text, /思考强度: high/);
    assert.match(text, /\$0\.0123/);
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
    // Still not isError because Claude succeeded
    assert.equal(res.result.isError, false);
    const text = res.result.content[0].text;
    assert.match(text, /OpenAI Codex 审核结果（调用失败）/);
    assert.match(text, /Mock codex auth error/);
    assert.match(text, /Claude Code 审核结果/);
    assert.match(text, /Mock Claude reviewed/);
  } finally {
    await client.close();
    await mocks.cleanup();
  }
});
