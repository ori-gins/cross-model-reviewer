# Cross-Model Reviewer（Antigravity Plugin: MCP Server + Skill）

一个零依赖的 **Antigravity 插件（内置 MCP Server + Skill）**，让你在 Antigravity 中直接调用 **OpenAI Codex CLI** 与 **Claude Code CLI** 来独立审核 Gemini 编写的代码、架构方案、Git Diff 或技术回答；随后自动引导 **Gemini 结合原始方案与外部审核意见进行独立自我评估**，并在修改代码前**交由你最终审批**。

---

## 为什么采用「MCP Server + Skill」双层插件架构？

1. **MCP Server（工具层）**：
   - 将本地已登录的 OpenAI Codex CLI（`codex exec --sandbox read-only`）与 Claude Code CLI（`claude -p --output-format json --permission-mode dontAsk --allowedTools Read,Grep,Glob`）封装为标准 MCP 工具，支持**并行调用**与**严格只读沙箱**，不会篡改你的工作区文件。
   - > **技术说明**：Claude Code 官方的 `claude mcp serve` 仅向外暴露文件读写/Shell 工具，并不会调用 Claude 模型自身来审代码；因此本插件通过 `claude -p`（无头模式）和 `codex exec`（非交互只读模式）调用两者的真实推理与只读代码库检索能力。
2. **Antigravity Skill（工作流层 `cross-model-review`）**：
   - 规范 Gemini 在拿到审核意见后的行为：**不盲从、不盲目防卫**，逐条给出 `✅ 采纳 / ⚖️ 部分采纳 / ❌ 不采纳（附依据）` 的自我评估矩阵，并**停在人工审批门禁**等你拍板后再执行改动。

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
[Stage 1] Gemini 按选定模型与思考强度调用 MCP 工具
        ├──▶ OpenAI Codex CLI (`-m <model> -c model_reasoning_effort=<effort>`) ──┐
        └──▶ Claude Code CLI  (`--model <model> --effort <effort>`)             ──┴──▶ 返回原始方案 + 审核意见
        │
        ▼
[Stage 2] Gemini 按 cross-model-review Skill 进行独立自我评估
        • 逐条核验问题真实性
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

### 方式一：一键安装为 Antigravity 插件（推荐，自动配置 MCP + Skill）

```bash
chmod +x install.sh

# 全局安装（对所有项目生效，安装到 ~/.gemini/config/plugins/cross-model-reviewer）
./install.sh --global

# 或仅安装到指定项目工作区（安装到 <your-repo>/.agents/plugins/cross-model-reviewer）
./install.sh --workspace /path/to/your/project
```

安装脚本会自动检测 `node`、`codex`、`claude` 的绝对路径并生成 `mcp_config.json`。安装完成后重新加载 Antigravity 即可。

### 方式二：仅手动配置 `mcp_config.json`

如果你希望手动合并到 `~/.gemini/config/mcp_config.json`：

```json
{
  "mcpServers": {
    "cross-model-reviewer": {
      "command": "node",
      "args": ["/absolute/path/to/cross-model-reviewer/server/index.mjs"],
      "env": {
        "CODEX_BIN": "codex",
        "CLAUDE_BIN": "claude",
        "CODEX_MODEL": "",
        "CLAUDE_MODEL": "",
        "CLAUDE_MAX_TURNS": "5",
        "REVIEW_TIMEOUT_MS": "180000"
      }
    }
  }
}
```

然后把 `skills/cross-model-review` 复制到 `~/.gemini/config/skills/cross-model-review`（或项目的 `.agents/skills/cross-model-review`）。

---

## 提供的 MCP 工具

| 工具名 | 功能说明 |
|---|---|
| `review_with_both` | 并行调用 Codex CLI 和 Claude Code CLI 审核同一份内容，返回「原始 Gemini 内容 + Codex 意见 + Claude Code 意见」结构化汇总 |
| `review_with_codex` | 仅调用 OpenAI Codex CLI 进行只读审核 |
| `review_with_claude` | 仅调用 Claude Code CLI 进行只读审核 |
| `check_reviewers_health` | 检查本地 `codex` 和 `claude` CLI 是否已安装及版本信息 |

---

## 在 Antigravity 中的使用示例

- **环境自检**：
  > 「调用 `check_reviewers_health` 检查 Codex 和 Claude Code 是否可用。」
- **审核刚写的代码**：
  > 「让 Codex 和 Claude Code 一起审核你刚才写的代码，重点看并发安全和边界条件，然后你评估一下他们的意见，整理成对比报告给我确认。」
- **审核架构/技术方案**：
  > 「把你刚才给的架构方案发给 Codex 和 Claude Code 评审，给出三方对比和你的自我评估，等我批准后再开始写代码。」
- **审核单个回答或 Git Diff**：
  > 「用 Claude Code 审核一下刚才这段回答有没有事实漏洞，再把你的复盘发给我看。」

---

## 环境变量配置

| 变量名 | 默认值 | 说明 |
|---|---|---|
| `CODEX_BIN` | `codex` | Codex CLI 可执行文件路径（建议用 `which codex` 的绝对路径） |
| `CLAUDE_BIN` | `claude` | Claude Code CLI 可执行文件路径（建议用 `which claude` 的绝对路径） |
| `CODEX_MODEL` | *(CLI 默认)* | 可选：覆盖 Codex 默认使用的模型（如 `gpt-6.2-astra`、`gpt-6.2-sol`） |
| `CODEX_REASONING_EFFORT` | *(CLI 默认)* | 可选：覆盖 Codex 默认思考强度（`low` / `medium` / `high` / `xhigh`） |
| `CLAUDE_MODEL` | *(CLI 默认)* | 可选：覆盖 Claude Code 默认使用的模型（如 `opus`、`fable`、`sonnet`） |
| `CLAUDE_EFFORT` | *(CLI 默认)* | 可选：覆盖 Claude Code 默认思考强度（`low` / `medium` / `high` / `xhigh` / `max`） |
| `CLAUDE_MAX_TURNS` | `5` | 限制 Claude Code 只读检索的最大轮次 |
| `REVIEW_TIMEOUT_MS` | `180000` | 单个审核器超时时间（毫秒，默认 3 分钟） |

---

## 运行测试

```bash
npm test
```

测试套件使用 Node.js 内置 `node:test` 运行器，通过模拟 `codex` / `claude` CLI 子进程完整验证 MCP JSON-RPC 2.0 握手、工具发现、并行调用、部分失败降级与参数校验。
