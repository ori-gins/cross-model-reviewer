# Cross-Model Reviewer v2.0（Antigravity Plugin: MCP Server + Skill）

一个零依赖的 **Antigravity 插件（内置 MCP Server + Skill）**，让你在 Antigravity 中直接调用 **OpenAI Codex CLI** 与 **Claude Code CLI** 来独立审核 Gemini 编写的代码、架构方案、Git Diff 或技术回答；内置**四维上下文共享引擎（Memory + 外部日志 + 本地 Diff/代码 + 对话约束）**、自动密钥脱敏、多轮追问辩论（`followup_review`）与请求取消机制，并引导 Gemini 完成独立自我评估后交由你最终审批。

---

## 核心能力：Antigravity 上下文一致性引擎（Context Parity）

跨模型评审最常见的问题是**上下文漂移**：Antigravity 能看到层级 `GEMINI.md` / `.agents/rules/`、全局规则、对话 Brain Artifact 和完整对话历史，而 Codex 默认只看 `AGENTS.md`、Claude Code 默认只看 `CLAUDE.md`。

本插件在 `server/context.mjs` 中复刻了 **Antigravity 的上下文发现机制**，在派发前装配出一份**完全一致的上下文快照（带 SHA-256 `snapshotHash` 校验指纹）**同时注入给 Codex 与 Claude Code：

| 上下文层 | 参数 | 与 Antigravity 对齐机制 |
|---|---|---|
| **1. 层级规则与全局记忆** | `include_project_memory`（默认 `true`）<br>`include_global_memory`（默认 `true`）<br>`memory_paths` | 从 `working_dir` **向上递归至 Git 仓库根目录**自动收集 `GEMINI.md`、`AGENTS.md`、`CLAUDE.md`、`MEMORY.md`、`.agents/rules/*.md`，并合并 `~/.gemini/config/` 全局规则（按规范路径去重） |
| **2. Antigravity Brain Artifacts** | `brain_dir` | 自动加载当前 Antigravity 对话目录（`~/.gemini/jetski/brain/<conversation-id>`）下的活跃 `.md` 方案/任务 Artifact（自动忽略 `scratch/` 和 `.system_generated/`） |
| **3. 对话历史摘要与约束** | `conversation_summary`、`context`、`constraints` | 把当前 Antigravity 对话的目标、关键决策和**已否决方案**同步给外部模型，避免重复建议 |
| **4. 外部日志与运行态证据** | `log_paths`、`inline_logs`、`log_tail_lines`（默认 `200`） | 本地直读测试/服务端/CI 日志，**自动尾部截断** + **自动密钥脱敏**（遮蔽 API Key / Bearer / GitHub Token） |
| **5. Git 状态、Diff 与精确行号代码** | `include_git_status`（默认 `true`）<br>`git_diff`、`file_paths`（支持 `src/auth.ts:10-120`） | 自动附带当前分支与 `git status --short`，本地直读 Git Diff 与带行号代码片段；输出 **Context Parity Manifest** 与 `snapshotHash` |

---

## 整体流程

```text
用户指定待审内容（Gemini 写的代码 / 方案 / Diff / 回答）
        │
        ▼
[Stage 0] 交互式询问配置（Antigravity 弹窗选择）
        • 选择工具：Codex / Claude Code / Codex + Claude Code 并行
        • 选择旗舰模型与思考强度（仅列出最强组合，其他模型可在 Other 手动填写）
        │
        ▼
[Stage 1] 装配四维共享上下文（Memory + Logs + Git Diff/Files + Constraints）并派发
        ├──▶ OpenAI Codex CLI (`-m <model> -c model_reasoning_effort=<effort>`) ──┐
        └──▶ Claude Code CLI  (`--model <model> --effort <effort>`)             ──┴──▶ 返回 Context Manifest + 审核意见 + Session ID
        │
        ▼
[Stage 2] Gemini 按 cross-model-review Skill 进行独立自我评估
        • 核验代码与日志事实，必要时调用 followup_review 针对争议点多轮追问
        • 标注 ✅ 采纳 / ⚖️ 部分采纳 / ❌ 不采纳（附理由）
        • 提炼三方共识与核心分歧
        │
        ▼
[Stage 3] 输出三方对比报告 + 综合建议 ──▶ 交由用户审核决策（Human-in-the-Loop）
```

---

## 前置依赖

- **Node.js >= 18**（零外部 npm 依赖，无需 `npm install`）
- **OpenAI Codex CLI**（至少安装两者之一即可使用）：
  ```bash
  npm install -g @openai/codex
  codex login
  ```
- **Claude Code CLI**：
  ```bash
  npm install -g @anthropic-ai/claude-code
  claude   # 首次运行完成登录
  ```

---

## 快速安装

```bash
chmod +x install.sh

# 全局安装（对所有项目生效，安装到 ~/.gemini/config/plugins/cross-model-reviewer）
./install.sh --global

# 或仅安装到指定项目工作区（安装到 <your-repo>/.agents/plugins/cross-model-reviewer）
./install.sh --workspace /path/to/your/project
```

安装脚本会通过 Node `JSON.stringify` 安全生成带绝对路径的 `mcp_config.json`，安装完成后重载 Antigravity 即可。

---

## 提供的 5 个 MCP 工具

| 工具名 | 功能说明 |
|---|---|
| `review_with_both` | 并行调用 Codex CLI 和 Claude Code CLI 审核同一份内容（自动注入 Memory / 日志 / Diff / 文件上下文） |
| `review_with_codex` | 仅调用 OpenAI Codex CLI 进行只读审核 |
| `review_with_claude` | 仅调用 Claude Code CLI 进行只读审核 |
| `followup_review` | 基于上一轮返回的 `session_id` 继续追问/反驳 Codex 或 Claude Code，可附带新日志或代码片段 |
| `check_reviewers_health` | 检查本地 `codex` / `claude` CLI 版本及本地登录凭证提示 |

---

## 环境变量配置

| 变量名 | 默认值 | 说明 |
|---|---|---|
| `CODEX_BIN` | `codex` | Codex CLI 可执行文件路径 |
| `CLAUDE_BIN` | `claude` | Claude Code CLI 可执行文件路径 |
| `CODEX_MODEL` | *(CLI 默认)* | 可选：覆盖 Codex 默认模型（如 `gpt-6.2-astra`、`gpt-6.2-sol`） |
| `CODEX_REASONING_EFFORT` | *(CLI 默认)* | 可选：覆盖 Codex 默认思考强度（`low` / `medium` / `high` / `xhigh`） |
| `CODEX_EPHEMERAL` | `false` | 设为 `true` 时为一次性审核追加 `--ephemeral`，避免写入 `~/.codex/sessions` |
| `CLAUDE_MODEL` | *(CLI 默认)* | 可选：覆盖 Claude Code 默认模型（如 `opus`、`fable`、`sonnet`） |
| `CLAUDE_EFFORT` | *(CLI 默认)* | 可选：覆盖 Claude Code 默认思考强度（`low` / `medium` / `high` / `xhigh` / `max`） |
| `CLAUDE_BARE` | `false` | 设为 `true` 时追加 `--bare`，跳过本机 Claude Hooks/MCP 加载以加速启动并防止递归 |
| `CLAUDE_MAX_TURNS` | `5` | 限制 Claude Code 只读检索的最大轮次 |
| `REVIEW_TIMEOUT_MS` | `180000` | 普通强度超时（毫秒，默认 3 分钟） |
| `REVIEW_HIGH_EFFORT_TIMEOUT_MS` | `360000` | `xhigh` / `max` 强度默认超时（毫秒，默认 6 分钟） |

---

## 运行测试

```bash
npm test
```

使用 Node.js 内置 `node:test` 运行器，全面覆盖上下文装配（Memory 自动发现、日志尾部截断与密钥脱敏、行号文件切片、Git Diff）、XML 防围栏冲突、MCP 协议握手、多轮 `followup_review`、错误目录提示与 `notifications/cancelled` 进程清理。
