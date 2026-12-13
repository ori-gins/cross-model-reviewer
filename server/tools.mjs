import { assembleReviewContext } from "./context.mjs";
import { buildReviewPrompt, formatReviewBundle, formatSingleReviewBlock } from "./prompts.mjs";
import {
  checkClaudeAuthHint,
  checkCliHealth,
  checkCodexAuthHint,
  runClaudeReview,
  runCodexReview
} from "./runners.mjs";

const COMMON_REVIEW_PROPERTIES = {
  content: {
    type: "string",
    description:
      "The original Gemini code, architecture plan, diff, or answer to be reviewed. Optional if `git_diff` or `file_paths` is provided."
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
      "Distilled background requirements, user goals, and key conversation context that led to Gemini's output."
  },
  constraints: {
    type: "array",
    items: { type: "string" },
    description:
      "Hard constraints, non-goals, or already-rejected approaches from the conversation so reviewers do not re-propose them."
  },
  focus_areas: {
    type: "array",
    items: { type: "string" },
    description:
      "Specific areas the reviewers should pay extra attention to (e.g., ['security', 'concurrency', 'error handling'])."
  },
  file_paths: {
    type: "array",
    items: { type: "string" },
    description:
      "Workspace file paths to share with reviewers. Supports optional line ranges like `src/auth.ts:10-120`."
  },
  inline_files: {
    type: "boolean",
    default: true,
    description:
      "If true (default), the MCP server reads `file_paths` directly from disk (with line numbers & secret redaction) and injects them into the review prompt."
  },
  git_diff: {
    type: "string",
    description:
      "Optional local git diff mode to capture directly without copying text: 'unstaged', 'staged', 'head', or a git rev range like 'main..HEAD'."
  },
  include_project_memory: {
    type: "boolean",
    default: true,
    description:
      "Mirror Antigravity hierarchical rule/memory discovery from working_dir up to git repo root (GEMINI.md, AGENTS.md, CLAUDE.md, MEMORY.md, .agents/rules/*.md)."
  },
  include_global_memory: {
    type: "boolean",
    default: true,
    description:
      "Also include global Antigravity rules/memory from ~/.gemini/config/ (GEMINI.md, AGENTS.md, rules/*.md) to maintain parity with Antigravity."
  },
  brain_dir: {
    type: "string",
    description:
      "Optional Antigravity conversation Artifact Directory path (`~/.gemini/jetski/brain/<conversation-id>`). Active `.md` artifacts (plans, specs, task lists) are automatically loaded for context parity."
  },
  conversation_summary: {
    type: "string",
    description:
      "Concise summary of the current Antigravity conversation history (goals, key turns, decisions) so Codex and Claude Code share the same mental model as Antigravity."
  },
  include_git_status: {
    type: "boolean",
    default: true,
    description:
      "Automatically attach current git branch and concise `git status --short` summary."
  },
  memory_paths: {
    type: "array",
    items: { type: "string" },
    description:
      "Explicit paths to additional memory files, ADRs, or design docs to inject into the review."
  },
  log_paths: {
    type: "array",
    items: { type: "string" },
    description:
      "Local external log file paths (test logs, server logs, CI output). Tailed automatically with secret redaction."
  },
  inline_logs: {
    type: "string",
    description:
      "Direct pasted stderr, stack trace, test output, or benchmark results (redacted automatically)."
  },
  log_tail_lines: {
    type: "integer",
    default: 200,
    description: "Max trailing lines to read from each file in `log_paths` (default: 200)."
  },
  max_context_chars: {
    type: "integer",
    default: 60000,
    description: "Total character budget for assembled shared context (memory + logs + diff + files). Default: 60000."
  },
  working_dir: {
    type: "string",
    description:
      "Working directory (project root) for reading memory/files/git diff and read-only repo inspection. Defaults to current working directory."
  },
  language: {
    type: "string",
    enum: ["zh-CN", "en"],
    default: "zh-CN",
    description: "Preferred language for the review output (zh-CN or en)."
  },
  timeout_ms: {
    type: "integer",
    description:
      "Optional per-reviewer timeout in milliseconds (default: 180000; automatically raised to 360000 for xhigh/max effort)."
  }
};

export const TOOL_DEFINITIONS = [
  {
    name: "review_with_both",
    description:
      "Dispatch Gemini's code, architecture plan, git diff, or answer — along with shared project memory, external logs, and workspace files — to BOTH OpenAI Codex CLI and Claude Code CLI in parallel (read-only), returning a structured bundle for Gemini self-evaluation and user approval.",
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
      required: []
    }
  },
  {
    name: "review_with_codex",
    description:
      "Send Gemini's code, plan, diff, or answer (plus shared memory, logs, and files) to OpenAI Codex CLI (read-only sandbox) for independent review.",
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
      required: []
    }
  },
  {
    name: "review_with_claude",
    description:
      "Send Gemini's code, plan, diff, or answer (plus shared memory, logs, and files) to Claude Code CLI (read-only headless mode) for independent review.",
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
          description:
            "Allow Claude Code read-only tools (Read, Grep, Glob). When false, disables all tools (`--tools \"\"`)."
        }
      },
      required: []
    }
  },
  {
    name: "followup_review",
    description:
      "Continue a previous Codex or Claude Code review session (`session_id`) to ask follow-up questions, provide rebuttal evidence, or share newly captured logs/files for re-evaluation.",
    inputSchema: {
      type: "object",
      properties: {
        reviewer: {
          type: "string",
          enum: ["codex", "claude"],
          description: "Which reviewer session to continue: 'codex' or 'claude'."
        },
        session_id: {
          type: "string",
          description: "Session ID returned by a previous review call."
        },
        message: {
          type: "string",
          description: "Follow-up question, rebuttal, or clarification to send to the reviewer."
        },
        log_paths: {
          type: "array",
          items: { type: "string" },
          description: "Optional additional log files to attach to this follow-up."
        },
        inline_logs: {
          type: "string",
          description: "Optional additional inline logs or test output."
        },
        file_paths: {
          type: "array",
          items: { type: "string" },
          description: "Optional additional file snippets (supports `path:start-end`)."
        },
        working_dir: {
          type: "string",
          description: "Working directory (project root)."
        },
        model: {
          type: "string",
          description: "Optional model override."
        },
        effort: {
          type: "string",
          description: "Optional reasoning/thinking effort override."
        },
        timeout_ms: {
          type: "integer",
          description: "Optional timeout in milliseconds."
        }
      },
      required: ["reviewer", "session_id", "message"]
    }
  },
  {
    name: "check_reviewers_health",
    description:
      "Verify that OpenAI Codex CLI (`codex`) and Claude Code CLI (`claude`) are installed, reachable, and check local authentication/config hints.",
    inputSchema: {
      type: "object",
      properties: {},
      required: []
    }
  }
];

function validateReviewTarget(args) {
  const hasContent = typeof args?.content === "string" && args.content.trim().length > 0;
  const hasGitDiff = typeof args?.git_diff === "string" && args.git_diff.trim().length > 0;
  const hasFiles = Array.isArray(args?.file_paths) && args.file_paths.length > 0;

  if (!hasContent && !hasGitDiff && !hasFiles) {
    throw new Error(
      "Must provide at least one review target: non-empty 'content', 'git_diff', or 'file_paths'."
    );
  }
}

async function preparePromptAndContext(args) {
  const workingDir = args.working_dir || process.cwd();
  const assembledContext = await assembleReviewContext({
    workingDir,
    includeProjectMemory: args.include_project_memory !== false,
    includeGlobalMemory: args.include_global_memory !== false,
    memoryPaths: args.memory_paths || [],
    brainDir: args.brain_dir || "",
    conversationSummary: args.conversation_summary || "",
    includeGitStatus: args.include_git_status !== false,
    logPaths: args.log_paths || [],
    inlineLogs: args.inline_logs || "",
    logTailLines: args.log_tail_lines ?? 200,
    gitDiff: args.git_diff || "",
    filePaths: args.file_paths || [],
    inlineFiles: args.inline_files !== false,
    maxContextChars: args.max_context_chars ?? 60_000
  });

  const prompt = buildReviewPrompt({
    content: args.content || "",
    reviewType: args.review_type || (args.git_diff ? "diff" : "code"),
    context: args.context,
    constraints: args.constraints,
    focusAreas: args.focus_areas,
    filePaths: args.file_paths,
    assembledContext,
    language: args.language
  });

  return { workingDir, assembledContext, prompt };
}

export async function handleToolCall(name, args = {}, runtime = {}) {
  const { signal = null } = runtime;

  switch (name) {
    case "check_reviewers_health": {
      const codexBin = process.env.CODEX_BIN || "codex";
      const claudeBin = process.env.CLAUDE_BIN || "claude";
      const [codex, claude] = await Promise.all([
        checkCliHealth("OpenAI Codex CLI", codexBin, ["--version"], checkCodexAuthHint),
        checkCliHealth("Claude Code CLI", claudeBin, ["--version"], checkClaudeAuthHint)
      ]);

      const lines = [
        "# Cross-Model Reviewer Health Check",
        "",
        `- **Codex CLI (\`${codex.bin}\`)**: ${
          codex.available ? `✅ Available (${codex.version})` : `❌ Unavailable — ${codex.error}`
        } | Auth: ${codex.authHint}`,
        `- **Claude Code CLI (\`${claude.bin}\`)**: ${
          claude.available ? `✅ Available (${claude.version})` : `❌ Unavailable — ${claude.error}`
        } | Auth: ${claude.authHint}`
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
      validateReviewTarget(args);
      const { workingDir, assembledContext, prompt } = await preparePromptAndContext(args);

      const codexResult = await runCodexReview({
        prompt,
        workingDir,
        model: args.model,
        reasoningEffort: args.reasoning_effort,
        timeoutMs: args.timeout_ms,
        signal
      });

      const report = formatReviewBundle({
        originalContent: args.content || "",
        reviewType: args.review_type || (args.git_diff ? "diff" : "code"),
        context: args.context,
        manifest: assembledContext.manifest,
        codexResult
      });

      return {
        content: [{ type: "text", text: report }],
        isError: !codexResult.ok
      };
    }

    case "review_with_claude": {
      validateReviewTarget(args);
      const { workingDir, assembledContext, prompt } = await preparePromptAndContext(args);

      const claudeResult = await runClaudeReview({
        prompt,
        workingDir,
        model: args.model,
        effort: args.effort,
        allowWorkspaceRead: args.allow_workspace_read !== false,
        timeoutMs: args.timeout_ms,
        signal
      });

      const report = formatReviewBundle({
        originalContent: args.content || "",
        reviewType: args.review_type || (args.git_diff ? "diff" : "code"),
        context: args.context,
        manifest: assembledContext.manifest,
        claudeResult
      });

      return {
        content: [{ type: "text", text: report }],
        isError: !claudeResult.ok
      };
    }

    case "review_with_both": {
      validateReviewTarget(args);
      const { workingDir, assembledContext, prompt } = await preparePromptAndContext(args);

      const [codexResult, claudeResult] = await Promise.all([
        runCodexReview({
          prompt,
          workingDir,
          model: args.codex_model,
          reasoningEffort: args.codex_reasoning_effort,
          timeoutMs: args.timeout_ms,
          signal
        }),
        runClaudeReview({
          prompt,
          workingDir,
          model: args.claude_model,
          effort: args.claude_effort,
          timeoutMs: args.timeout_ms,
          signal
        })
      ]);

      const report = formatReviewBundle({
        originalContent: args.content || "",
        reviewType: args.review_type || (args.git_diff ? "diff" : "code"),
        context: args.context,
        manifest: assembledContext.manifest,
        codexResult,
        claudeResult
      });

      return {
        content: [{ type: "text", text: report }],
        isError: !codexResult.ok && !claudeResult.ok
      };
    }

    case "followup_review": {
      if (!args.reviewer || !["codex", "claude"].includes(args.reviewer)) {
        throw new Error("Invalid 'reviewer': must be 'codex' or 'claude'.");
      }
      if (!args.session_id || typeof args.session_id !== "string") {
        throw new Error("Missing required 'session_id'.");
      }
      if (!args.message || typeof args.message !== "string" || !args.message.trim()) {
        throw new Error("Missing required non-empty 'message'.");
      }

      const workingDir = args.working_dir || process.cwd();
      const extraContext = await assembleReviewContext({
        workingDir,
        includeProjectMemory: false,
        logPaths: args.log_paths || [],
        inlineLogs: args.inline_logs || "",
        filePaths: args.file_paths || [],
        inlineFiles: true
      });

      const promptParts = [
        "READ-ONLY FOLLOW-UP: Continue your previous review without modifying any files.",
        "",
        args.message.trim()
      ];
      if (extraContext.logsContent) {
        promptParts.push("", "<additional_logs>", extraContext.logsContent, "</additional_logs>");
      }
      if (extraContext.filesContent) {
        promptParts.push("", "<additional_files>", extraContext.filesContent, "</additional_files>");
      }
      const prompt = promptParts.join("\n");

      const result =
        args.reviewer === "codex"
          ? await runCodexReview({
              prompt,
              workingDir,
              model: args.model,
              reasoningEffort: args.effort,
              sessionId: args.session_id,
              timeoutMs: args.timeout_ms,
              signal
            })
          : await runClaudeReview({
              prompt,
              workingDir,
              model: args.model,
              effort: args.effort,
              sessionId: args.session_id,
              timeoutMs: args.timeout_ms,
              signal
            });

      const label = args.reviewer === "codex" ? "OpenAI Codex (Follow-up)" : "Claude Code (Follow-up)";
      return {
        content: [{ type: "text", text: formatSingleReviewBlock(label, result) }],
        isError: !result.ok
      };
    }

    default:
      throw new Error(`Unknown tool: ${name}`);
  }
}
