/**
 * Structured prompt builders and response formatters for cross-model review.
 * Uses XML delimiters instead of Markdown fences so code blocks inside Gemini's
 * artifact or logs never break prompt structure.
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
 * Build a standardized review prompt sent to Codex CLI or Claude Code CLI,
 * enriched with shared project memory, external logs, git diff, and workspace files.
 */
export function buildReviewPrompt({
  content = "",
  reviewType = "code",
  context = "",
  constraints = [],
  focusAreas = [],
  filePaths = [],
  assembledContext = null,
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
    "- Be concrete and evidence-based. Respect the project memory/rules and explicit user constraints provided below; do not suggest already-rejected alternatives unless you identify a fatal flaw.",
    `- Write your review in ${language === "en" ? "English" : "Simplified Chinese (简体中文)"} (technical terms and code identifiers may remain in English).`,
    "",
    `REVIEW TYPE: ${normalizedType}`,
    typeGuidance
  ];

  if (context && context.trim()) {
    sections.push("", "<user_context>", context.trim(), "</user_context>");
  }

  if (Array.isArray(constraints) && constraints.length > 0) {
    sections.push(
      "",
      "<constraints_and_rejected_alternatives>",
      ...constraints.map((c) => `- ${c}`),
      "</constraints_and_rejected_alternatives>"
    );
  }

  if (Array.isArray(focusAreas) && focusAreas.length > 0) {
    sections.push(
      "",
      "<focus_areas>",
      ...focusAreas.map((area) => `- ${area}`),
      "</focus_areas>"
    );
  }

  if (assembledContext?.conversationSummary) {
    sections.push(
      "",
      "<conversation_summary>",
      assembledContext.conversationSummary,
      "</conversation_summary>"
    );
  }

  if (assembledContext?.memoryContent) {
    sections.push(
      "",
      "<project_memory>",
      assembledContext.memoryContent,
      "</project_memory>"
    );
  }

  if (assembledContext?.brainContent) {
    sections.push(
      "",
      "<antigravity_brain_artifacts>",
      assembledContext.brainContent,
      "</antigravity_brain_artifacts>"
    );
  }

  if (assembledContext?.gitStatusContent) {
    sections.push(
      "",
      "<git_status>",
      assembledContext.gitStatusContent,
      "</git_status>"
    );
  }

  if (assembledContext?.logsContent) {
    sections.push(
      "",
      "<external_logs>",
      assembledContext.logsContent,
      "</external_logs>"
    );
  }

  if (assembledContext?.diffContent) {
    sections.push(
      "",
      "<git_diff>",
      assembledContext.diffContent,
      "</git_diff>"
    );
  }

  if (assembledContext?.filesContent) {
    sections.push(
      "",
      "<workspace_files>",
      assembledContext.filesContent,
      "</workspace_files>"
    );
  } else if (Array.isArray(filePaths) && filePaths.length > 0) {
    sections.push(
      "",
      "<related_file_paths>",
      "You may inspect these files read-only in the workspace for additional context:",
      ...filePaths.map((p) => `- ${p}`),
      "</related_file_paths>"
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
    "- For each issue, explain WHY it is a problem and HOW to fix it (cite file/line or log evidence when available).",
    "- If no issues exist in a severity tier, omit that tier.",
    "",
    "### 3. 亮点与可取之处 (Strengths)",
    "- Briefly list what the original Gemini artifact got right.",
    "",
    "### 4. 替代或改进方案 (Alternative / Improved Proposal)",
    "- Provide a concrete improved implementation, diff, or alternative design if you recommend changes. Otherwise state '无需替代方案，仅需按上述建议微调。'"
  );

  if (content && content.trim()) {
    sections.push("", "<gemini_artifact>", content.trim(), "</gemini_artifact>");
  }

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
  if (result.sessionId) metaParts.push(`Session: \`${result.sessionId}\``);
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

function formatContextManifest(manifest) {
  if (!manifest) return "";
  const lines = [];
  if (manifest.snapshotHash) {
    lines.push(`- **Context Snapshot Hash**: \`${manifest.snapshotHash}\`（Codex 与 Claude Code 接收到完全一致的上下文快照）`);
  }
  if (manifest.memory?.length) lines.push(`- **Hierarchical Rules & Memory**: ${manifest.memory.join(", ")}`);
  if (manifest.brain?.length) lines.push(`- **Antigravity Brain Artifacts**: ${manifest.brain.join(", ")}`);
  if (manifest.conversationSummary?.length) {
    lines.push(`- **Conversation Summary**: ${manifest.conversationSummary.join(", ")}`);
  }
  if (manifest.gitStatus?.length) lines.push(`- **Git Status**: ${manifest.gitStatus.join(", ")}`);
  if (manifest.logs?.length) lines.push(`- **External Logs**: ${manifest.logs.join(", ")}`);
  if (manifest.diff?.length) lines.push(`- **Git Diff**: ${manifest.diff.join(", ")}`);
  if (manifest.files?.length) lines.push(`- **Workspace Files**: ${manifest.files.join(", ")}`);
  if (manifest.parityWarnings?.length) {
    lines.push(`- **一致性提示**: ${manifest.parityWarnings.join("；")}`);
  }
  if (lines.length === 0) return "";
  return ["### 上下文一致性清单 (Antigravity Context Parity Manifest)", ...lines].join("\n");
}

/**
 * Combine the original Gemini artifact with Codex and/or Claude Code reviews
 * into a structured handoff bundle for Gemini's self-evaluation & user sign-off.
 */
export function formatReviewBundle({
  originalContent = "",
  reviewType = "code",
  context = "",
  manifest = null,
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

  const manifestBlock = formatContextManifest(manifest);
  if (manifestBlock) {
    parts.push("", manifestBlock);
  }

  if (originalContent && originalContent.trim()) {
    parts.push(
      "",
      "---",
      "",
      "## 原始 Gemini 方案 / 代码 / 回答",
      "<gemini_artifact>",
      originalContent.trim(),
      "</gemini_artifact>"
    );
  }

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
    "1. **保留原始对比**：清晰列出「原始 Gemini 方案」「Codex 意见/方案」「Claude Code 意见/方案」，并注明本次已共享的上下文清单（Memory/日志/Diff/文件）。",
    "2. **Gemini 独立自我评估**：逐条审视 Codex 和 Claude Code 的意见（不要盲从，也不要盲目防卫），每条明确标注：",
    "   - ✅ **采纳**：确有漏洞/边界问题/更优设计，说明采纳理由；",
    "   - ⚖️ **部分采纳 / 权衡**：有一定道理但需结合项目约束折中处理；",
    "   - ❌ **不采纳（反驳）**：误报、上下文理解偏差或过度设计，给出具体依据（如需进一步辩论，可用返回的 Session ID 调用 `followup_review`）。",
    "3. **共识与分歧总结**：提炼三方共识点和核心分歧点，并给出 Gemini 的最终综合推荐方案。",
    "4. **交由用户审批（Human-in-the-Loop）**：明确请用户决定采用哪套方案或勾选要采纳的修改项后再执行落地。"
  );

  return parts.join("\n");
}
