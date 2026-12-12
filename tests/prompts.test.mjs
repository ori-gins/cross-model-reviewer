import assert from "node:assert/strict";
import test from "node:test";
import { buildReviewPrompt, formatReviewBundle } from "../server/prompts.mjs";

test("buildReviewPrompt includes review type, context, focus areas, files, and original artifact", () => {
  const prompt = buildReviewPrompt({
    content: "function add(a, b) { return a + b; }",
    reviewType: "code",
    context: "Utility for billing totals",
    focusAreas: ["floating point precision", "input validation"],
    filePaths: ["src/billing.js"],
    language: "zh-CN"
  });

  assert.match(prompt, /READ-ONLY AUDIT/);
  assert.match(prompt, /REVIEW TYPE: code/);
  assert.match(prompt, /Utility for billing totals/);
  assert.match(prompt, /- floating point precision/);
  assert.match(prompt, /- src\/billing\.js/);
  assert.match(prompt, /function add\(a, b\)/);
  assert.match(prompt, /Simplified Chinese/);
});

test("formatReviewBundle combines original Gemini content with Codex and Claude reviews", () => {
  const bundle = formatReviewBundle({
    originalContent: "Gemini architecture plan v1",
    reviewType: "plan",
    context: "Design event bus",
    codexResult: {
      ok: true,
      model: "gpt-5.3-codex",
      durationMs: 1200,
      output: "### 1. 总体结论\n- Verdict: APPROVE_WITH_SUGGESTIONS"
    },
    claudeResult: {
      ok: false,
      model: "default",
      durationMs: 300,
      output: "",
      error: "Command claude not found"
    }
  });

  assert.match(bundle, /Gemini architecture plan v1/);
  assert.match(bundle, /OpenAI Codex 审核结果/);
  assert.match(bundle, /APPROVE_WITH_SUGGESTIONS/);
  assert.match(bundle, /Claude Code 审核结果（调用失败）/);
  assert.match(bundle, /Command claude not found/);
  assert.match(bundle, /Gemini 独立自我评估/);
  assert.match(bundle, /交由用户审批/);
});
