import { access, readdir, readFile, stat } from "node:fs/promises";
import { isAbsolute, join, relative, resolve } from "node:path";
import { runProcess } from "./runners.mjs";

const DEFAULT_MAX_CONTEXT_CHARS = 60_000;
const DEFAULT_LOG_TAIL_LINES = 200;

const AUTO_MEMORY_FILES = [
  "GEMINI.md",
  "AGENTS.md",
  "CLAUDE.md",
  "MEMORY.md",
  ".agents/MEMORY.md"
];

/**
 * Redact common secrets/credentials from logs or injected files before
 * transmitting them to external reviewer CLIs.
 */
export function redactSecrets(text) {
  if (!text || typeof text !== "string") return "";
  return text
    // OpenAI / Anthropic / Stripe-like keys
    .replace(/\b(sk-[a-zA-Z0-9_-]{16,})\b/g, "[REDACTED_API_KEY]")
    .replace(/\b(sk-ant-[a-zA-Z0-9_-]{16,})\b/g, "[REDACTED_ANTHROPIC_KEY]")
    // GitHub tokens
    .replace(/\b(gh[pousr]_[a-zA-Z0-9]{20,})\b/g, "[REDACTED_GITHUB_TOKEN]")
    // Google API keys
    .replace(/\b(AIza[0-9A-Za-z_-]{30,})\b/g, "[REDACTED_GOOGLE_KEY]")
    // AWS access key IDs
    .replace(/\b(AKIA[0-9A-Z]{16})\b/g, "[REDACTED_AWS_KEY]")
    // Bearer / Basic auth headers
    .replace(/(Authorization\s*:\s*Bearer\s+)[^\s"'`]+/gi, "$1[REDACTED_TOKEN]")
    .replace(/(Bearer\s+)[A-Za-z0-9._-]{20,}/g, "$1[REDACTED_TOKEN]")
    // Common KEY=VALUE env lines
    .replace(
      /\b([A-Z0-9_]*(?:API_KEY|SECRET|TOKEN|PASSWORD|PRIVATE_KEY)[A-Z0-9_]*\s*[:=]\s*["']?)([^\s"'`\r\n]{8,})(["']?)/gi,
      "$1[REDACTED]$3"
    );
}

function resolveUserPath(workingDir, inputPath) {
  return isAbsolute(inputPath) ? inputPath : resolve(workingDir, inputPath);
}

async function fileExists(filePath) {
  try {
    await access(filePath);
    const s = await stat(filePath);
    return s.isFile();
  } catch {
    return false;
  }
}

function truncateText(text, maxChars, mode = "head") {
  if (text.length <= maxChars) {
    return { text, truncated: false };
  }
  if (mode === "tail") {
    return {
      text: `...[truncated ${text.length - maxChars} leading chars]...\n` + text.slice(-maxChars),
      truncated: true
    };
  }
  return {
    text: text.slice(0, maxChars) + `\n...[truncated ${text.length - maxChars} trailing chars]...`,
    truncated: true
  };
}

/**
 * Parse a file path that may include an optional `:start-end` line range
 * (e.g. `src/auth.ts:10-120` or `src/auth.ts:42`).
 */
export function parseFileSpec(spec) {
  const match = /^(.*?):(\d+)(?:-(\d+))?$/.exec(spec.trim());
  if (!match) {
    return { path: spec.trim(), startLine: null, endLine: null };
  }
  const startLine = Math.max(1, Number(match[2]));
  const endLine = match[3] ? Math.max(startLine, Number(match[3])) : startLine;
  return { path: match[1], startLine, endLine };
}

/**
 * Auto-discover project memory & rule files (GEMINI.md, AGENTS.md, CLAUDE.md,
 * .agents/rules/*.md) plus any explicit `memoryPaths`.
 */
export async function collectProjectMemory({
  workingDir,
  includeProjectMemory = true,
  memoryPaths = [],
  budgetChars = 15_000
}) {
  const candidatePaths = [];
  const seen = new Set();

  const addCandidate = (absPath, label) => {
    const normalized = resolve(absPath);
    if (seen.has(normalized)) return;
    seen.add(normalized);
    candidatePaths.push({ absPath: normalized, label });
  };

  if (includeProjectMemory) {
    for (const rel of AUTO_MEMORY_FILES) {
      const full = join(workingDir, rel);
      if (await fileExists(full)) {
        addCandidate(full, rel);
      }
    }

    // Discover .agents/rules/*.md
    const rulesDir = join(workingDir, ".agents", "rules");
    try {
      const entries = await readdir(rulesDir, { withFileTypes: true });
      for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
        if (entry.isFile() && entry.name.endsWith(".md")) {
          addCandidate(join(rulesDir, entry.name), `.agents/rules/${entry.name}`);
        }
      }
    } catch {
      // Directory doesn't exist — fine
    }
  }

  for (const p of memoryPaths) {
    if (typeof p !== "string" || !p.trim()) continue;
    const abs = resolveUserPath(workingDir, p.trim());
    const rel = relative(workingDir, abs);
    const label = rel && !rel.startsWith("..") ? rel : abs;
    addCandidate(abs, label);
  }

  const blocks = [];
  const manifestEntries = [];
  let remaining = budgetChars;

  for (const { absPath, label } of candidatePaths) {
    if (remaining <= 200) {
      manifestEntries.push(`${label} (skipped: budget reached)`);
      break;
    }
    if (!(await fileExists(absPath))) {
      manifestEntries.push(`${label} (not found)`);
      continue;
    }

    const raw = redactSecrets(await readFile(absPath, "utf8"));
    const { text, truncated } = truncateText(raw.trim(), remaining, "head");
    remaining -= text.length;
    blocks.push(`<memory_file path="${label}">\n${text}\n</memory_file>`);
    manifestEntries.push(`${label} (${text.length} chars${truncated ? ", truncated" : ""})`);
  }

  return {
    content: blocks.join("\n\n"),
    manifest: manifestEntries
  };
}

/**
 * Collect external logs from local files (with smart tailing) and inline snippets,
 * with automatic secret redaction.
 */
export async function collectExternalLogs({
  workingDir,
  logPaths = [],
  inlineLogs = "",
  logTailLines = DEFAULT_LOG_TAIL_LINES,
  budgetChars = 15_000
}) {
  const blocks = [];
  const manifestEntries = [];
  let remaining = budgetChars;

  if (inlineLogs && inlineLogs.trim()) {
    const cleaned = redactSecrets(inlineLogs.trim());
    const { text, truncated } = truncateText(cleaned, remaining, "tail");
    remaining -= text.length;
    blocks.push(`<inline_log>\n${text}\n</inline_log>`);
    manifestEntries.push(`inline_logs (${text.length} chars${truncated ? ", truncated" : ""})`);
  }

  for (const p of logPaths) {
    if (typeof p !== "string" || !p.trim()) continue;
    if (remaining <= 200) {
      manifestEntries.push(`${p} (skipped: budget reached)`);
      break;
    }
    const abs = resolveUserPath(workingDir, p.trim());
    if (!(await fileExists(abs))) {
      manifestEntries.push(`${p} (not found)`);
      continue;
    }

    const raw = await readFile(abs, "utf8");
    const allLines = raw.split(/\r?\n/);
    const totalLines = allLines.length;
    const sliced =
      logTailLines > 0 && totalLines > logTailLines
        ? allLines.slice(-logTailLines)
        : allLines;
    const headerNote =
      totalLines > sliced.length
        ? `[showing last ${sliced.length} of ${totalLines} lines]\n`
        : "";

    const cleaned = redactSecrets(headerNote + sliced.join("\n"));
    const { text, truncated } = truncateText(cleaned, remaining, "tail");
    remaining -= text.length;

    blocks.push(`<log_file path="${p.trim()}">\n${text}\n</log_file>`);
    manifestEntries.push(
      `${p.trim()} (last ${sliced.length}/${totalLines} lines, ${text.length} chars${truncated ? ", truncated" : ""})`
    );
  }

  return {
    content: blocks.join("\n\n"),
    manifest: manifestEntries
  };
}

/**
 * Capture git diff locally from `workingDir` without Gemini copying huge diffs.
 */
export async function collectGitDiff({
  workingDir,
  gitDiff = "",
  budgetChars = 20_000
}) {
  if (!gitDiff || !gitDiff.trim()) {
    return { content: "", manifest: [] };
  }

  const mode = gitDiff.trim();
  let diffArgs;
  if (mode === "unstaged") {
    diffArgs = ["diff"];
  } else if (mode === "staged") {
    diffArgs = ["diff", "--cached"];
  } else if (mode === "head" || mode === "HEAD") {
    diffArgs = ["diff", "HEAD"];
  } else {
    // Support explicit rev range like `main..HEAD` or commit hash
    diffArgs = ["diff", mode];
  }

  const [statRes, diffRes] = await Promise.all([
    runProcess("git", [...diffArgs, "--stat"], { cwd: workingDir, timeoutMs: 15_000 }),
    runProcess("git", diffArgs, { cwd: workingDir, timeoutMs: 15_000 })
  ]);

  if (!diffRes.ok) {
    return {
      content: "",
      manifest: [`git_diff:${mode} (failed: ${diffRes.error?.split("\n")[0] || "unknown"})`]
    };
  }

  const rawDiff = diffRes.stdout.trim();
  if (!rawDiff) {
    return {
      content: "",
      manifest: [`git_diff:${mode} (empty)`]
    };
  }

  const statHeader = statRes.ok && statRes.stdout.trim() ? `${statRes.stdout.trim()}\n\n` : "";
  const cleaned = redactSecrets(statHeader + rawDiff);
  const { text, truncated } = truncateText(cleaned, budgetChars, "head");

  return {
    content: text,
    manifest: [`git_diff:${mode} (${text.length} chars${truncated ? ", truncated" : ""})`]
  };
}

/**
 * Read explicit workspace files (with optional `:start-end` line ranges) and
 * prepend line numbers so reviewers can cite exact lines.
 */
export async function collectFileSnippets({
  workingDir,
  filePaths = [],
  budgetChars = 20_000
}) {
  const blocks = [];
  const manifestEntries = [];
  let remaining = budgetChars;

  for (const spec of filePaths) {
    if (typeof spec !== "string" || !spec.trim()) continue;
    if (remaining <= 200) {
      manifestEntries.push(`${spec} (skipped: budget reached)`);
      break;
    }

    const { path: rawPath, startLine, endLine } = parseFileSpec(spec);
    const abs = resolveUserPath(workingDir, rawPath);
    if (!(await fileExists(abs))) {
      manifestEntries.push(`${spec} (not found)`);
      continue;
    }

    const raw = await readFile(abs, "utf8");
    const lines = raw.split(/\r?\n/);
    const startIdx = startLine ? Math.min(lines.length, startLine) - 1 : 0;
    const endIdx = endLine ? Math.min(lines.length, endLine) : lines.length;

    const numbered = lines
      .slice(startIdx, endIdx)
      .map((line, i) => `${startIdx + i + 1}: ${line}`)
      .join("\n");

    const cleaned = redactSecrets(numbered);
    const { text, truncated } = truncateText(cleaned, remaining, "head");
    remaining -= text.length;

    const rangeAttr = startLine ? ` lines="${startLine}-${endLine}"` : "";
    blocks.push(`<workspace_file path="${rawPath}"${rangeAttr}>\n${text}\n</workspace_file>`);
    manifestEntries.push(`${spec} (${text.length} chars${truncated ? ", truncated" : ""})`);
  }

  return {
    content: blocks.join("\n\n"),
    manifest: manifestEntries
  };
}

/**
 * Assemble all shared context (project memory, external logs, git diff,
 * workspace file snippets) under a unified character budget.
 */
export async function assembleReviewContext({
  workingDir = process.cwd(),
  includeProjectMemory = true,
  memoryPaths = [],
  logPaths = [],
  inlineLogs = "",
  logTailLines = DEFAULT_LOG_TAIL_LINES,
  gitDiff = "",
  filePaths = [],
  inlineFiles = true,
  maxContextChars = DEFAULT_MAX_CONTEXT_CHARS
}) {
  const totalBudget = Math.max(4_000, Number(maxContextChars) || DEFAULT_MAX_CONTEXT_CHARS);
  const memoryBudget = Math.floor(totalBudget * 0.25);
  const logBudget = Math.floor(totalBudget * 0.25);
  const diffBudget = Math.floor(totalBudget * 0.25);
  const filesBudget = Math.floor(totalBudget * 0.25);

  const [memory, logs, diff, files] = await Promise.all([
    collectProjectMemory({
      workingDir,
      includeProjectMemory,
      memoryPaths,
      budgetChars: memoryBudget
    }),
    collectExternalLogs({
      workingDir,
      logPaths,
      inlineLogs,
      logTailLines,
      budgetChars: logBudget
    }),
    collectGitDiff({
      workingDir,
      gitDiff,
      budgetChars: diffBudget
    }),
    inlineFiles && Array.isArray(filePaths) && filePaths.length > 0
      ? collectFileSnippets({
          workingDir,
          filePaths,
          budgetChars: filesBudget
        })
      : Promise.resolve({ content: "", manifest: [] })
  ]);

  return {
    memoryContent: memory.content,
    logsContent: logs.content,
    diffContent: diff.content,
    filesContent: files.content,
    manifest: {
      memory: memory.manifest,
      logs: logs.manifest,
      diff: diff.manifest,
      files: files.manifest
    }
  };
}
