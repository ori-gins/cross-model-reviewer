# Cross-Model Reviewer v2.0（Antigravity Plugin: MCP Server + Skill）

一个零依赖的 **Antigravity 插件（内置 MCP Server + Skill）**，让你在 Antigravity 中直接调用 **OpenAI Codex CLI** 与 **Claude Code CLI** 来独立审核 Gemini 编写的代码、架构方案、Git Diff 或技术回答；内置**四维上下文共享引擎（Memory + 外部日志 + 本地 Diff/代码 + 对话约束）**、自动密钥脱敏、多轮追问辩论（`followup_review`）与请求取消机制，并引导 Gemini 完成独立自我评估后交由你最终审批。

---

## 核心能力：四维上下文共享引擎

跨模型评审质量高低，核心取决于 Codex 和 Claude Code 能否拿到**合适、充足、不噪杂、不泄密**的上下文。本插件在 MCP Server 内置了 `server/context.mjs` 上下文装配管线：

| 上下文维度 | 参数 | 机制与优势 |
|---|---|---|
| **1. 项目记忆与架构规范 (Memory)** | `include_project_memory`（默认 `true`）<br>`memory_paths` | 自动发现并注入工作区中的 `GEMINI.md`、`AGENTS.md`、`CLAUDE.md`、`MEMORY.md`、`.agents/rules/*.md`；支持额外传入 Antigravity Brain Artifact、ADR、设计文档路径 |
| **2. 外部日志与运行态证据 (Logs)** | `log_paths`<br>`inline_logs`<br>`log_tail_lines`（默认 `200`） | 直接从磁盘读取测试日志 / 服务端日志 / CI 日志，**自动尾部截断**避免几 MB 日志撑爆上下文，并自动对常见 API Key / Bearer Token / GitHub Token **脱敏** |
| **3. 本地代码与变更 (Diff & Files)** | `git_diff`（`unstaged` / `staged` / `head` / `main..HEAD`）<br>`file_paths`（支持 `src/auth.ts:10-120` 精确行号） | 由 MCP Server 直接从磁盘读取带行号的代码片段与 Git Diff，**无需 Gemini 复制粘贴大段代码**，省 Token 且防截断；同时保留外部 CLI 对工作区的只读探索能力 |
| **4. 对话约束与预算控制 (Constraints & Budget)** | `context`、`constraints`<br>`max_context_chars`（默认 `60000`） | 传递对话中的硬性约束与**已否决方案**防止重复建议；所有注入内容使用 **XML 标签隔离**（避免 Markdown 代码块冲突），并在报告中输出 **Context Manifest（已共享上下文清单）** |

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
