import { buildReviewPrompt, formatReviewBundle } from "./prompts.mjs";
import { checkCliHealth, runClaudeReview, runCodexReview } from "./runners.mjs";

const COMMON_REVIEW_PROPERTIES = {
  content: {
    type: "string",
    description:
      "The original Gemini code, architecture plan, diff, or answer to be reviewed."
  },
  review_type: {
    type: "string",
    enum: ["code", "plan", "diff", "answer"],
    default: "code",
    description: "Type of artifact being reviewed: code, plan, diff, or answer."
  },
  context: {
    type: "string",
    description:
      "Optional background requirements, constraints, or user question that led to Gemini's output."
  },
  focus_areas: {
    type: "array",
    items: { type: "string" },
    description:
      "Optional specific areas the reviewers should pay extra attention to (e.g., ['security', 'concurrency', 'error handling'])."
  },
  file_paths: {
    type: "array",
    items: { type: "string" },
    description:
      "Optional workspace file paths that Codex / Claude Code may inspect read-only for additional context."
  },
  working_dir: {
    type: "string",
    description:
      "Optional working directory (project root) for read-only repository inspection. Defaults to current working directory."
  },
  language: {
    type: "string",
    enum: ["zh-CN", "en"],
    default: "zh-CN",
    description: "Preferred language for the review output (zh-CN or en)."
  },
  timeout_ms: {
    type: "integer",
    description: "Optional per-reviewer timeout in milliseconds (default: 180000)."
  }
};

export const TOOL_DEFINITIONS = [
  {
    name: "review_with_both",
    description:
      "Dispatch Gemini's code, architecture plan, diff, or answer to BOTH OpenAI Codex CLI and Claude Code CLI in parallel (read-only), and return a structured bundle containing the original Gemini proposal alongside both reviews for Gemini self-evaluation and user approval.",
    inputSchema: {
      type: "object",
      properties: {
        ...COMMON_REVIEW_PROPERTIES,
        codex_model: {
          type: "string",
          description:
            "Optional model override for Codex CLI (e.g., gpt-6.2-astra, gpt-6.2-sol, or any custom model ID)."
        },
        codex_reasoning_effort: {
          type: "string",
          description:
            "Optional reasoning effort for Codex CLI (e.g., low, medium, high, xhigh)."
        },
        claude_model: {
          type: "string",
          description:
            "Optional model override for Claude Code CLI (e.g., opus, fable, sonnet, or any custom model ID)."
        },
        claude_effort: {
          type: "string",
          description:
            "Optional thinking effort level for Claude Code CLI (e.g., low, medium, high, xhigh, max)."
        }
      },
      required: ["content"]
    }
  },
  {
    name: "review_with_codex",
    description:
      "Send Gemini's code, plan, diff, or answer to OpenAI Codex CLI (read-only sandbox) for independent review and return the original content + Codex feedback for Gemini self-evaluation.",
    inputSchema: {
      type: "object",
      properties: {
        ...COMMON_REVIEW_PROPERTIES,
        model: {
          type: "string",
          description:
            "Optional model override for Codex CLI (e.g., gpt-6.2-astra, gpt-6.2-sol, or custom model ID)."
        },
        reasoning_effort: {
          type: "string",
          description:
            "Optional reasoning effort for Codex CLI (e.g., low, medium, high, xhigh)."
        }
      },
      required: ["content"]
    }
  },
  {
    name: "review_with_claude",
    description:
      "Send Gemini's code, plan, diff, or answer to Claude Code CLI (read-only headless mode) for independent review and return the original content + Claude Code feedback for Gemini self-evaluation.",
    inputSchema: {
      type: "object",
      properties: {
        ...COMMON_REVIEW_PROPERTIES,
        model: {
          type: "string",
          description:
            "Optional model override for Claude Code CLI (e.g., opus, fable, sonnet, or custom model ID)."
        },
        effort: {
          type: "string",
          description:
            "Optional thinking effort level for Claude Code CLI (e.g., low, medium, high, xhigh, max)."
        },
        allow_workspace_read: {
          type: "boolean",
          default: true,
          description: "Allow Claude Code read-only tools (Read, Grep, Glob) to inspect workspace files."
        }
      },
      required: ["content"]
    }
  },
  {
    name: "check_reviewers_health",
    description:
      "Verify that OpenAI Codex CLI (`codex`) and Claude Code CLI (`claude`) are installed and reachable in the current environment.",
    inputSchema: {
      type: "object",
      properties: {},
      required: []
    }
  }
];

function validateContent(args) {
  if (!args || typeof args.content !== "string" || !args.content.trim()) {
    throw new Error("Missing required non-empty string argument: 'content'.");
  }
}

export async function handleToolCall(name, args = {}) {
  switch (name) {
    case "check_reviewers_health": {
      const codexBin = process.env.CODEX_BIN || "codex";
      const claudeBin = process.env.CLAUDE_BIN || "claude";
      const [codex, claude] = await Promise.all([
        checkCliHealth("OpenAI Codex CLI", codexBin, ["--version"]),
        checkCliHealth("Claude Code CLI", claudeBin, ["--version"])
      ]);

      const lines = [
        "# Cross-Model Reviewer Health Check",
        "",
        `- **Codex CLI (\`${codex.bin}\`)**: ${codex.available ? `✅ Available (${codex.version})` : `❌ Unavailable — ${codex.error}`}`,
        `- **Claude Code CLI (\`${claude.bin}\`)**: ${claude.available ? `✅ Available (${claude.version})` : `❌ Unavailable — ${claude.error}`}`
      ];

      if (!codex.available || !claude.available) {
        lines.push(
          "",
          "## 修复建议",
          !codex.available
            ? "- 安装 Codex CLI: `npm install -g @openai/codex` 并运行 `codex login`"
            : null,
          !claude.available
            ? "- 安装 Claude Code CLI: `npm install -g @anthropic-ai/claude-code` 并运行 `claude` 完成登录"
            : null,
          "- 若可执行文件不在默认 PATH 中，请在 `mcp_config.json` 的 `env` 中配置 `CODEX_BIN` / `CLAUDE_BIN` 为绝对路径（可通过 `which codex` / `which claude` 查看）。"
        );
      }

      return {
        content: [{ type: "text", text: lines.filter(Boolean).join("\n") }],
        isError: false
      };
    }

    case "review_with_codex": {
      validateContent(args);
      const prompt = buildReviewPrompt({
        content: args.content,
        reviewType: args.review_type,
        context: args.context,
        focusAreas: args.focus_areas,
        filePaths: args.file_paths,
        language: args.language
      });

      const codexResult = await runCodexReview({
        prompt,
        workingDir: args.working_dir || process.cwd(),
        model: args.model,
        reasoningEffort: args.reasoning_effort,
        timeoutMs: args.timeout_ms
      });

      const report = formatReviewBundle({
        originalContent: args.content,
        reviewType: args.review_type || "code",
        context: args.context,
        codexResult
      });

      return {
        content: [{ type: "text", text: report }],
        isError: !codexResult.ok
      };
    }

    case "review_with_claude": {
      validateContent(args);
      const prompt = buildReviewPrompt({
        content: args.content,
        reviewType: args.review_type,
        context: args.context,
        focusAreas: args.focus_areas,
        filePaths: args.file_paths,
        language: args.language
      });

      const claudeResult = await runClaudeReview({
        prompt,
        workingDir: args.working_dir || process.cwd(),
        model: args.model,
        effort: args.effort,
        allowWorkspaceRead: args.allow_workspace_read !== false,
        timeoutMs: args.timeout_ms
      });

      const report = formatReviewBundle({
        originalContent: args.content,
        reviewType: args.review_type || "code",
        context: args.context,
        claudeResult
      });

      return {
        content: [{ type: "text", text: report }],
        isError: !claudeResult.ok
      };
    }

    case "review_with_both": {
      validateContent(args);
      const prompt = buildReviewPrompt({
        content: args.content,
        reviewType: args.review_type,
        context: args.context,
        focusAreas: args.focus_areas,
        filePaths: args.file_paths,
        language: args.language
      });

      const workingDir = args.working_dir || process.cwd();
      const [codexResult, claudeResult] = await Promise.all([
        runCodexReview({
          prompt,
          workingDir,
          model: args.codex_model,
          reasoningEffort: args.codex_reasoning_effort,
          timeoutMs: args.timeout_ms
        }),
        runClaudeReview({
          prompt,
          workingDir,
          model: args.claude_model,
          effort: args.claude_effort,
          timeoutMs: args.timeout_ms
        })
      ]);

      const report = formatReviewBundle({
        originalContent: args.content,
        reviewType: args.review_type || "code",
        context: args.context,
        codexResult,
        claudeResult
      });

      return {
        content: [{ type: "text", text: report }],
        isError: !codexResult.ok && !claudeResult.ok
      };
    }

    default:
      throw new Error(`Unknown tool: ${name}`);
  }
}
