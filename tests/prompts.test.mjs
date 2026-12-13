import assert from "node:assert/strict";
import test from "node:test";
import { buildReviewPrompt, formatReviewBundle } from "../server/prompts.mjs";

test("buildReviewPrompt uses XML tags so embedded Markdown fences never break prompt structure", () => {
  const prompt = buildReviewPrompt({
    content: "Here is a plan:\n```js\nfunction add(a, b) { return a + b; }\n```",
    reviewType: "plan",
    context: "Utility for billing totals",
    constraints: ["Must not introduce external npm packages"],
    focusAreas: ["floating point precision", "input validation"],
    assembledContext: {
      memoryContent: '<memory_file path="GEMINI.md">\nUse ESM.\n</memory_file>',
      logsContent: "<inline_log>\nTypeError: NaN\n</inline_log>",
      diffContent: "diff --git a/a.js b/a.js",
      filesContent: '<workspace_file path="src/billing.js">\n1: export const x = 1;\n</workspace_file>'
    },
    language: "zh-CN"
  });

  assert.match(prompt, /READ-ONLY AUDIT/);
  assert.match(prompt, /<constraints_and_rejected_alternatives>/);
  assert.match(prompt, /Must not introduce external npm packages/);
  assert.match(prompt, /<project_memory>/);
  assert.match(prompt, /<external_logs>/);
  assert.match(prompt, /<git_diff>/);
  assert.match(prompt, /<workspace_files>/);
  assert.match(prompt, /<gemini_artifact>/);
  assert.match(prompt, /```js/);
});

test("formatReviewBundle renders Context Manifest, session IDs, and partial failure gracefully", () => {
  const bundle = formatReviewBundle({
    originalContent: "Gemini architecture plan v1",
    reviewType: "plan",
    context: "Design event bus",
    manifest: {
      snapshotHash: "abc123def456",
      memory: ["GEMINI.md (120 chars)"],
      logs: ["app.log (last 20/100 lines, 500 chars)"],
      diff: [],
      files: ["src/bus.js:1-40 (300 chars)"]
    },
    codexResult: {
      ok: true,
      model: "gpt-6.2-astra",
      effort: "high",
      sessionId: "codex-sess-42",
      durationMs: 1200,
      output: "### 1. 总体结论\n- Verdict: APPROVE_WITH_SUGGESTIONS"
    },
    claudeResult: {
      ok: false,
      model: "opus",
      effort: "high",
      durationMs: 300,
      output: "",
      error: "Command claude not found"
    }
  });

  assert.match(bundle, /上下文一致性清单/);
  assert.match(bundle, /abc123def456/);
  assert.match(bundle, /GEMINI\.md \(120 chars\)/);
  assert.match(bundle, /codex-sess-42/);
  assert.match(bundle, /Gemini architecture plan v1/);
  assert.match(bundle, /OpenAI Codex 审核结果/);
  assert.match(bundle, /Claude Code 审核结果（调用失败）/);
  assert.match(bundle, /followup_review/);
});
