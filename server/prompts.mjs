/**
 * Structured prompt builders and response formatters for cross-model review.
 */

const REVIEW_TYPE_GUIDANCE = {
  code: [
    "Focus on correctness, edge cases, concurrency/async hazards, error handling, security vulnerabilities, performance bottlenecks, maintainability, and adherence to project conventions.",
    "If you propose fixes, provide concrete, minimal, drop-in code snippets."
  ].join("\n"),
  plan: [
    "Focus on architectural soundness, hidden assumptions, scalability, failure modes, migration/rollback risks, complexity trade-offs, and missing requirements.",
    "If you see a cleaner or safer design, outline the alternative architecture clearly."
  ].join("\n"),
  diff: [
    "Focus on regressions, unintended side effects, backward compatibility, missing tests, and subtle bugs introduced by the diff.",
    "Cite specific files and line numbers whenever possible."
  ].join("\n"),
  answer: [
    "Focus on factual accuracy, logical rigor, completeness, blind spots, and practical applicability.",
    "Highlight any claims that are questionable, outdated, or missing critical caveats."
  ].join("\n")
};

/**
 * Build a standardized review prompt sent to Codex CLI or Claude Code CLI.
 */
export function buildReviewPrompt({
  content,
  reviewType = "code",
  context = "",
  focusAreas = [],
  filePaths = [],
  language = "zh-CN"
}) {
  const normalizedType = REVIEW_TYPE_GUIDANCE[reviewType] ? reviewType : "code";
  const typeGuidance = REVIEW_TYPE_GUIDANCE[normalizedType];

  const sections = [
    "You are an independent, rigorous senior staff engineer acting as an external reviewer.",
    "Another AI assistant (Gemini) produced the artifact below. Your job is to critically audit it and provide actionable, honest feedback.",
    "",
    "STRICT CONSTRAINTS:",
    "- READ-ONLY AUDIT: Do NOT modify, create, or delete any files in the workspace. Do NOT run destructive commands.",
    "- Be concrete and evidence-based. Avoid vague praise or generic nitpicks.",
    `- Write your review in ${language === "en" ? "English" : "Simplified Chinese (简体中文)"} (technical terms and code identifiers may remain in English).`,
    "",
    `REVIEW TYPE: ${normalizedType}`,
    typeGuidance
  ];

  if (context && context.trim()) {
    sections.push("", "USER REQUIREMENT / BACKGROUND CONTEXT:", context.trim());
  }

  if (Array.isArray(focusAreas) && focusAreas.length > 0) {
    sections.push(
      "",
      "SPECIFIC FOCUS AREAS REQUESTED BY THE USER:",
      ...focusAreas.map((area) => `- ${area}`)
    );
  }

  if (Array.isArray(filePaths) && filePaths.length > 0) {
    sections.push(
      "",
      "RELATED WORKSPACE FILES (you may inspect these read-only for additional context):",
      ...filePaths.map((p) => `- ${p}`)
    );
  }

  sections.push(
    "",
    "REQUIRED OUTPUT FORMAT (use these exact Markdown headings):",
    "### 1. 总体结论 (Overall Verdict)",
    "- Verdict: one of `APPROVE` | `APPROVE_WITH_SUGGESTIONS` | `REQUEST_CHANGES`",
    "- 1-3 sentence executive summary.",
    "",
    "### 2. 关键问题与风险 (Issues & Risks)",
    "- Group by severity: `[P0 严重]` (must fix: bugs, security, data loss, broken logic), `[P1 重要]` (design flaws, edge cases, perf), `[P2 建议]` (clarity, style, minor improvements).",
    "- For each issue, explain WHY it is a problem and HOW to fix it.",
    "- If no issues exist in a severity tier, omit that tier.",
    "",
    "### 3. 亮点与可取之处 (Strengths)",
    "- Briefly list what the original Gemini artifact got right.",
    "",
    "### 4. 替代或改进方案 (Alternative / Improved Proposal)",
    "- Provide a concrete improved implementation, diff, or alternative design if you recommend changes. Otherwise state '无需替代方案，仅需按上述建议微调。'",
    "",
    "---",
    "ORIGINAL GEMINI ARTIFACT TO REVIEW:",
    "```",
    content,
    "```"
  );

  return sections.join("\n");
}

/**
 * Format a single reviewer result into Markdown.
 */
export function formatSingleReviewBlock(reviewerLabel, result) {
  const durationSec = ((result.durationMs ?? 0) / 1000).toFixed(1);
  const metaParts = [`耗时: ${durationSec}s`];
  if (result.model) metaParts.push(`模型: ${result.model}`);
  if (result.effort) metaParts.push(`思考强度: ${result.effort}`);
  if (typeof result.costUsd === "number") {
    metaParts.push(`费用: $${result.costUsd.toFixed(4)}`);
  }

  if (!result.ok) {
    return [
      `## ${reviewerLabel} 审核结果（调用失败）`,
      `> 状态: FAILED | ${metaParts.join(" | ")}`,
      "",
      "```text",
      result.error || "Unknown error",
      "```"
    ].join("\n");
  }

  return [
    `## ${reviewerLabel} 审核结果`,
    `> 状态: OK | ${metaParts.join(" | ")}`,
    "",
    result.output.trim()
  ].join("\n");
}

/**
 * Combine the original Gemini artifact with Codex and/or Claude Code reviews
 * into a structured handoff bundle for Gemini's self-evaluation & user sign-off.
 */
export function formatReviewBundle({
  originalContent,
  reviewType = "code",
  context = "",
  codexResult = null,
  claudeResult = null
}) {
  const parts = [
    "# 跨模型审核原始汇总 (Cross-Model Review Bundle)",
    "",
    `- **审核类型**: \`${reviewType}\``
  ];

  if (context && context.trim()) {
    parts.push(`- **背景上下文**: ${context.trim()}`);
  }

  parts.push(
    "",
    "---",
    "",
    "## 原始 Gemini 方案 / 代码 / 回答",
    "```",
    originalContent,
    "```"
  );

  if (codexResult) {
    parts.push("", "---", "", formatSingleReviewBlock("OpenAI Codex", codexResult));
  }

  if (claudeResult) {
    parts.push("", "---", "", formatSingleReviewBlock("Claude Code", claudeResult));
  }

  parts.push(
    "",
    "---",
    "",
    "## 下一步指令（给 Gemini 的自我评估与用户审批流程）",
    "请 Gemini 严格按照以下流程向用户呈现最终审核报告，**在用户明确确认之前不要直接修改代码**：",
    "1. **保留原始对比**：清晰列出「原始 Gemini 方案」「Codex 意见/方案」「Claude Code 意见/方案」。",
    "2. **Gemini 独立自我评估**：逐条审视 Codex 和 Claude Code 的意见（不要盲从，也不要盲目防卫），每条明确标注：",
    "   - ✅ **采纳**：确有漏洞/边界问题/更优设计，说明采纳理由；",
    "   - ⚖️ **部分采纳 / 权衡**：有一定道理但需结合项目约束折中处理；",
    "   - ❌ **不采纳（反驳）**：误报、上下文理解偏差或过度设计，给出具体依据。",
    "3. **共识与分歧总结**：提炼三方共识点和核心分歧点，并给出 Gemini 的最终综合推荐方案。",
    "4. **交由用户审批（Human-in-the-Loop）**：明确请用户决定采用哪套方案或勾选要采纳的修改项后再执行落地。"
  );

  return parts.join("\n");
}
