---
name: cross-model-review
description: >-
  Use this skill whenever the user asks to have OpenAI Codex and/or Claude Code
  review Gemini's code, architecture plan, git diff, or answer via MCP. Guides
  Gemini to interactively ask the user which reviewer tool(s), top flagship
  model(s), and reasoning effort to use, dispatch the read-only review, perform
  independent self-evaluation, and present a comparison report for user approval.
---

# Cross-Model Review Workflow (Gemini + Codex + Claude Code)

This skill orchestrates an independent multi-model audit loop in Antigravity:
**User picks reviewer tool(s), flagship model(s) & thinking effort -> Codex / Claude Code review (read-only) -> Gemini critically self-evaluates -> User approves before any changes are applied.**

---

## Core Principles

1. **Interactive Model & Tool Selection First**: Before invoking any review MCP tool, ALWAYS ask the user (via `ask_question`) to choose the reviewer tool(s) and flagship model + reasoning effort, **unless** the user already explicitly specified the tool, model, and effort in their prompt.
2. **Read-Only External Audit**: External reviewers (`codex` and `claude`) only inspect and critique; they never edit workspace files.
3. **Independent Critical Evaluation (No Sycophancy, No Defensiveness)**: When receiving feedback from Codex and Claude Code, Gemini MUST evaluate each point strictly on technical merit and codebase evidence — never blindly accept every critique, and never dismiss valid bugs to defend the original draft.
4. **Human-in-the-Loop Gate**: NEVER modify code or finalize a revised architecture plan until the user has reviewed the comparison report and explicitly approved which changes to adopt.

---

## Step-by-Step Procedure

### Stage 0: Interactive Pre-Review Configuration (`ask_question`)

Unless the user already specified all three (reviewer tool, model, and thinking effort), call `ask_question` **once** with the following concise multiple-choice questions (do NOT add a manual "Other" option — the Antigravity UI automatically provides a write-in "Other" field for custom models/efforts):

1. **审核工具选择** (`question`: `"请选择本次审核使用的工具："`):
   - `(Recommended) Codex + Claude Code 并行审核`
   - `仅使用 OpenAI Codex`
   - `仅使用 Claude Code`

2. **Codex 旗舰模型与思考强度** (`question`: `"若使用 Codex，请选择旗舰模型与思考强度（其他模型请直接选 Other 手动填写，如 gpt-6.1-sol / medium）："`):
   - `(Recommended) gpt-6.2-sol（high 思考强度 — 旗舰主力）`
   - `gpt-6.2-astra（high 思考强度 — 最强旗舰）`
   - `gpt-6.2-astra（xhigh 思考强度 — 极致深度）`
   - `gpt-6.2-sol（xhigh 思考强度 — 高深度）`

3. **Claude Code 旗舰模型与思考强度** (`question`: `"若使用 Claude Code，请选择旗舰模型与思考强度（其他模型请直接选 Other 手动填写，如 sonnet / medium）："`):
   - `(Recommended) opus（Claude Opus 5.5，high 思考强度 — 旗舰主力）`
   - `fable（Claude Fable 5.2，high 思考强度 — 顶级深度推理）`
   - `opus（Claude Opus 5.5，xhigh 思考强度 — 极致深度）`
   - `fable（Claude Fable 5.2，xhigh 思考强度 — 最强深度）`

**Parsing user selections**:
- Ignore the Codex model choice if the user selected `仅使用 Claude Code`; ignore the Claude model choice if the user selected `仅使用 OpenAI Codex`.
- If the user wrote a custom value in the UI's `Other` box (e.g., `gpt-6.1-sol / medium`, `sonnet high`, or `my-custom-model`), parse `<model>` and optional `<effort>` (`low` | `medium` | `high` | `xhigh` | `max`) and pass them directly to the MCP tool.

---

### Stage 1: Snapshot & Dispatch

1. **Identify the target artifact** requested by the user:
   - Recent code written by Gemini, a specific file/function, a `git diff`, an architecture/design plan, or a previous technical answer.
   - Determine `review_type`: `"code"` | `"plan"` | `"diff"` | `"answer"`.
2. **Collect essential context**:
   - Summarize the original user goal/constraints in `context`.
   - Include relevant workspace `file_paths` and `working_dir` so Codex and Claude Code can inspect surrounding code read-only if needed.
   - Include any user-requested `focus_areas` (e.g., security, concurrency, performance, edge cases).
3. **Invoke the selected MCP tool with the chosen model & effort**:
   - Both selected -> `review_with_both` with `codex_model`, `codex_reasoning_effort`, `claude_model`, `claude_effort`.
   - Only Codex -> `review_with_codex` with `model`, `reasoning_effort`.
   - Only Claude Code -> `review_with_claude` with `model`, `effort`.
   - If a reviewer fails due to missing CLI or auth issues, report the error clearly (optionally run `check_reviewers_health` for diagnostics) and continue evaluating whichever reviewer succeeded.

---

### Stage 2: Gemini Independent Self-Evaluation

Once the MCP tool returns the raw review bundle (Original Gemini Artifact + Codex Review and/or Claude Code Review):

1. **Verify claims against reality**: If Codex or Claude Code cites a potential bug, API behavior, or missing edge case in the codebase, verify it against the actual files/specs before judging.
2. **Classify every substantive point** from the reviewer(s) into one of three verdicts:
   - **✅ 采纳 (Accept)**: Genuine bug, security risk, overlooked edge case, or clearly better design.
   - **⚖️ 部分采纳 / 权衡 (Partial / Trade-off)**: Valid concern, but the suggested fix needs adaptation to fit project constraints or avoid over-engineering.
   - **❌ 不采纳 (Reject)**: False positive, misunderstanding of project context, or unnecessary churn — MUST state concrete reasoning/evidence.
3. **Synthesize Consensus vs. Disagreement**:
   - Highlight where **Codex and Claude Code both agree** (high-signal findings).
   - Highlight where **Codex, Claude Code, and Gemini disagree**, explaining the engineering trade-offs clearly.

---

### Stage 3: Present Structured Report & Wait for User Approval

Present the final review report using the template below (for large reviews or long code/plan comparisons, write it as a Markdown Artifact and link the user to it; for concise reviews, output directly in chat):

```markdown
# 跨模型审核与自我评估报告

> 本次审核配置：Codex（`model` / `effort`）| Claude Code（`model` / `effort`）

## 1. 原始 Gemini 方案 / 代码摘要
- 核心思路与关键实现（保留原始要点，便于对比）

## 2. OpenAI Codex 审核意见与替代方案（如已启用）
- **总体结论**: `APPROVE` / `APPROVE_WITH_SUGGESTIONS` / `REQUEST_CHANGES`
- **关键问题（按 P0/P1/P2）**: ...
- **Codex 提出的替代/改进方案**: ...

## 3. Claude Code 审核意见与替代方案（如已启用）
- **总体结论**: `APPROVE` / `APPROVE_WITH_SUGGESTIONS` / `REQUEST_CHANGES`
- **关键问题（按 P0/P1/P2）**: ...
- **Claude Code 提出的替代/改进方案**: ...

## 4. Gemini 独立自我评估（共识与分歧矩阵）

| # | 议题 / 发现 | 来源 | 严重度 | Gemini 评估 | 理由与依据 |
|---|------------|------|--------|------------|-----------|
| 1 | ... | Codex + Claude | P0 | ✅ 采纳 | ... |
| 2 | ... | Claude | P1 | ⚖️ 部分采纳 | ... |
| 3 | ... | Codex | P2 | ❌ 不采纳 | ... |

### Gemini 综合推荐方案
- 结合原始方案与已采纳建议后，给出推荐的最终修订方向（列出具体改动清单）。

## 5. 请您审核与决策（Approval Gate）
请选择您希望执行的方向（在您确认前不会修改任何代码）：
1. **按 Gemini 综合推荐方案落地**（采纳上述 ✅ 与 ⚖️ 项）
2. **仅修复 P0/P1 严重问题**，保持原始架构不变
3. **优先采用 Codex 的方案** / **优先采用 Claude Code 的方案**
4. **自定义选择**：请指定要采纳的编号（如“采纳 #1、#2，忽略 #3”）或补充其他要求
```

**STOP here and wait for the user's decision.** Only after the user approves should Gemini apply the agreed edits or finalize the plan.
