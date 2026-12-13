---
name: cross-model-review
description: >-
  Use this skill whenever the user asks to have OpenAI Codex and/or Claude Code
  review Gemini's code, architecture plan, git diff, or answer via MCP. Guides
  Gemini to interactively ask the user which reviewer tool(s), top flagship
  model(s), and reasoning effort to use, assemble rich shared context (project
  memory, external logs, git diff, line-ranged files, and conversation
  constraints), dispatch the read-only review, perform independent
  self-evaluation (with optional multi-turn followup_review), and present a
  comparison report for user approval.
---

# Cross-Model Review Workflow (Gemini + Codex + Claude Code)

This skill orchestrates an independent multi-model audit loop in Antigravity:
**User picks tool(s), flagship model(s) & effort -> Gemini assembles rich shared context (Memory + Logs + Diff/Files + Constraints) -> Codex / Claude Code review (read-only) -> Gemini critically self-evaluates -> User approves before any changes are applied.**

---

## Core Principles

1. **Interactive Model & Tool Selection First**: Before invoking any review MCP tool, ALWAYS ask the user (via `ask_question`) to choose the reviewer tool(s) and flagship model + reasoning effort, **unless** the user already explicitly specified the tool, model, and effort in their prompt.
2. **High-Signal Context Sharing (No Starvation, No Blind Dumping)**: Codex and Claude Code cannot see your Antigravity conversation history, Brain artifacts, or terminal logs unless you share them. Always assemble the 4 context pillars in Stage 1 so external reviewers have complete, accurate evidence.
3. **Read-Only External Audit**: External reviewers (`codex` and `claude`) only inspect and critique; they never edit workspace files.
4. **Independent Critical Evaluation (No Sycophancy, No Defensiveness)**: Evaluate every external critique strictly on technical merit and codebase evidence — never blindly accept false positives, and never dismiss valid bugs.
5. **Human-in-the-Loop Gate**: NEVER modify code or finalize a revised architecture plan until the user has reviewed the comparison report and explicitly approved which changes to adopt.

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

### Stage 1: Assemble Shared Context & Dispatch

Before calling the MCP tool, deliberately assemble **all 4 context pillars** (the MCP server handles disk reading, secret redaction, line numbering, log tailing, and character budgeting automatically):

1. **待审标的与代码上下文 (Artifact + Code / Git Diff)**:
   - For code changes in a git repo: pass `git_diff` (`"unstaged"`, `"staged"`, `"head"`, or `"main..HEAD"`) and/or `file_paths` (supports exact line ranges like `["src/auth.ts:10-120", "src/types.ts"]`) so the MCP server reads them directly from disk without burning output tokens.
   - For architecture plans, answers, or unsaved snippets: pass the text in `content`.
   - Always pass `working_dir` (absolute project root path).
2. **项目记忆与规范 (Project Memory & Rules)**:
   - Keep `include_project_memory: true` (default) so `GEMINI.md`, `AGENTS.md`, `CLAUDE.md`, `MEMORY.md`, and `.agents/rules/*.md` are automatically injected.
   - If relevant Antigravity Brain artifacts, ADRs, or design docs exist on disk, pass their paths in `memory_paths`.
3. **外部日志与运行态证据 (External Logs & Test Output)**:
   - When reviewing a bug fix, test failure, CI error, or performance change, pass local log file paths via `log_paths` (automatically tailed to last `log_tail_lines` lines with secret redaction) and/or recent terminal stderr/stack traces via `inline_logs`.
4. **对话背景与隐式约束 (Conversation Context & Constraints)**:
   - Distill the user's goal in `context`.
   - List hard constraints, non-goals, and **already-rejected alternatives** from the chat in `constraints` so Codex/Claude don't waste feedback re-suggesting them.

**Invoke the selected MCP tool**:
- Both selected -> `review_with_both` with `codex_model`, `codex_reasoning_effort`, `claude_model`, `claude_effort`.
- Only Codex -> `review_with_codex` with `model`, `reasoning_effort`.
- Only Claude Code -> `review_with_claude` with `model`, `effort`.
- If a reviewer fails due to missing CLI or auth issues, report the error clearly (optionally run `check_reviewers_health` for diagnostics) and continue evaluating whichever reviewer succeeded.

---

### Stage 2: Gemini Independent Self-Evaluation (& Optional Follow-up Debate)

Once the MCP tool returns the raw review bundle (Context Manifest + Original Gemini Artifact + Codex/Claude Reviews + Session IDs):

1. **Verify claims against reality**: Check any cited bug, API behavior, or log clue against actual codebase files before judging.
2. **Optional Multi-Turn Follow-up (`followup_review`)**: If a reviewer raised a critical P0/P1 concern based on a misunderstanding of another module or missing log, you may call `followup_review` with its returned `session_id` and additional `file_paths`/`log_paths` to get a converged second-round opinion before presenting to the user.
3. **Classify every substantive point** into one of three verdicts:
   - **✅ 采纳 (Accept)**: Genuine bug, security risk, overlooked edge case, or clearly better design.
   - **⚖️ 部分采纳 / 权衡 (Partial / Trade-off)**: Valid concern, but the suggested fix needs adaptation to fit project constraints or avoid over-engineering.
   - **❌ 不采纳 (Reject)**: False positive, misunderstanding of project context, or unnecessary churn — MUST state concrete reasoning/evidence.
4. **Synthesize Consensus vs. Disagreement**: Highlight where Codex and Claude Code agree (high-signal) vs. where the three models disagree.

---

### Stage 3: Present Structured Report & Wait for User Approval

Present the final review report using the template below (for large reviews, write it as a Markdown Artifact and link the user to it; for concise reviews, output directly in chat):

```markdown
# 跨模型审核与自我评估报告

> 本次审核配置：Codex（`model` / `effort`）| Claude Code（`model` / `effort`）
> 已共享上下文：Memory（...）| Logs（...）| Git Diff / Files（...）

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
4. **自定义选择**：请指定要采纳的编号（如“采纳 #1、#2，忽略 #3”），或要求我用 `followup_review` 针对某条意见继续追问外部审核器
```

**STOP here and wait for the user's decision.** Only after the user approves should Gemini apply the agreed edits or finalize the plan.
