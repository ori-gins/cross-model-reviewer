import { createHash } from "node:crypto";
import { access, readdir, readFile, realpath, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import { runProcess } from "./runners.mjs";

const DEFAULT_MAX_CONTEXT_CHARS = 60_000;
const DEFAULT_LOG_TAIL_LINES = 200;

const HIERARCHICAL_MEMORY_FILES = [
  "GEMINI.md",
  "AGENTS.md",
  "CLAUDE.md",
  "MEMORY.md",
  ".agents/MEMORY.md"
];

const RULE_SUBDIRS = [".agents/rules", ".agent/rules"];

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

async function dirExists(dirPath) {
  try {
    await access(dirPath);
    const s = await stat(dirPath);
    return s.isDirectory();
  } catch {
    return false;
  }
}

async function canonicalPath(filePath) {
  try {
    return await realpath(filePath);
  } catch {
    return resolve(filePath);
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
 * Walk upward from `startDir` to find the nearest `.git` repository root.
 * Returns null if not inside a git repository.
 */
export async function findGitRoot(startDir) {
  let current = resolve(startDir);
  while (true) {
    try {
      await access(join(current, ".git"));
      return current;
    } catch {
      const parent = dirname(current);
      if (parent === current) return null;
      current = parent;
    }
  }
}

/**
 * Collect ancestor directories from `workingDir` up to `repoRoot` (inclusive),
 * ordered from closest (workingDir) to furthest (repoRoot), mirroring Antigravity's
 * hierarchical discovery order.
 */
async function getHierarchyDirs(workingDir) {
  const start = resolve(workingDir);
  const gitRoot = await findGitRoot(start);
  if (!gitRoot) return [start];

  const dirs = [];
  let current = start;
  while (true) {
    dirs.push(current);
    if (current === gitRoot) break;
    const parent = dirname(current);
    if (parent === current) break;
    current = parent;
  }
  return dirs;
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
 * Mirror Antigravity's hierarchical rule & memory discovery:
 * 1. Walk from `workingDir` up to the git repo root for GEMINI.md, AGENTS.md,
 *    CLAUDE.md, MEMORY.md, and `.agents/rules/*.md` / `.agent/rules/*.md`.
 * 2. Optionally include global Antigravity config (`~/.gemini/config/`).
 * 3. Include any explicit `memoryPaths`.
 * All files are deduplicated by canonical realpath.
 */
export async function collectProjectMemory({
  workingDir,
  includeProjectMemory = true,
  includeGlobalMemory = true,
  globalConfigDir = join(homedir(), ".gemini", "config"),
  memoryPaths = [],
  budgetChars = 15_000
}) {
  const candidatePaths = [];
  const seen = new Set();

  const addCandidate = async (absPath, label) => {
    const canon = await canonicalPath(absPath);
    if (seen.has(canon)) return;
    seen.add(canon);
    candidatePaths.push({ absPath: canon, label });
  };

  if (includeProjectMemory) {
    const hierarchyDirs = await getHierarchyDirs(workingDir);
    const baseForLabel = hierarchyDirs[hierarchyDirs.length - 1] || workingDir;

    for (const dir of hierarchyDirs) {
      for (const rel of HIERARCHICAL_MEMORY_FILES) {
        const full = join(dir, rel);
        if (await fileExists(full)) {
          const display = relative(baseForLabel, full) || rel;
          await addCandidate(full, display);
        }
      }

      for (const ruleSubdir of RULE_SUBDIRS) {
        const rulesDir = join(dir, ruleSubdir);
        try {
          const entries = await readdir(rulesDir, { withFileTypes: true });
          for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
            if (entry.isFile() && entry.name.endsWith(".md")) {
              const full = join(rulesDir, entry.name);
              const display = relative(baseForLabel, full) || `${ruleSubdir}/${entry.name}`;
              await addCandidate(full, display);
            }
          }
        } catch {
          // Directory doesn't exist — fine
        }
      }
    }
  }

  if (includeGlobalMemory && globalConfigDir && (await dirExists(globalConfigDir))) {
    for (const fileName of ["GEMINI.md", "AGENTS.md", "MEMORY.md"]) {
      const full = join(globalConfigDir, fileName);
      if (await fileExists(full)) {
        await addCandidate(full, `global:${fileName}`);
      }
    }
    const globalRulesDir = join(globalConfigDir, "rules");
    try {
      const entries = await readdir(globalRulesDir, { withFileTypes: true });
      for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
        if (entry.isFile() && entry.name.endsWith(".md")) {
          await addCandidate(join(globalRulesDir, entry.name), `global:rules/${entry.name}`);
        }
      }
    } catch {
      // No global rules dir
    }
  }

  for (const p of memoryPaths) {
    if (typeof p !== "string" || !p.trim()) continue;
    const abs = resolveUserPath(workingDir, p.trim());
    const rel = relative(workingDir, abs);
    const label = rel && !rel.startsWith("..") ? rel : abs;
    await addCandidate(abs, label);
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
 * Load active Markdown artifacts from an Antigravity conversation Brain directory
 * (e.g., implementation plans, specs, task lists), ignoring `.system_generated/`,
 * `scratch/`, hidden files, and non-markdown files.
 */
export async function collectBrainArtifacts({ brainDir = "", budgetChars = 12_000 }) {
  if (!brainDir || !brainDir.trim()) {
    return { content: "", manifest: [] };
  }

  const absBrain = resolve(brainDir.trim());
  if (!(await dirExists(absBrain))) {
    return { content: "", manifest: [`brain_dir:${brainDir} (not found)`] };
  }

  let entries;
  try {
    entries = await readdir(absBrain, { withFileTypes: true });
  } catch {
    return { content: "", manifest: [`brain_dir:${brainDir} (unreadable)`] };
  }

  const mdFiles = entries
    .filter((e) => e.isFile() && e.name.endsWith(".md") && !e.name.startsWith("."))
    .sort((a, b) => a.name.localeCompare(b.name));

  const blocks = [];
  const manifestEntries = [];
  let remaining = budgetChars;

  for (const entry of mdFiles) {
    if (remaining <= 200) {
      manifestEntries.push(`brain/${entry.name} (skipped: budget reached)`);
      break;
    }
    const full = join(absBrain, entry.name);
    const raw = redactSecrets(await readFile(full, "utf8"));
    if (!raw.trim()) continue;
    const { text, truncated } = truncateText(raw.trim(), remaining, "head");
    remaining -= text.length;
    blocks.push(`<brain_artifact name="${entry.name}">\n${text}\n</brain_artifact>`);
    manifestEntries.push(`brain/${entry.name} (${text.length} chars${truncated ? ", truncated" : ""})`);
  }

  return {
    content: blocks.join("\n\n"),
    manifest: manifestEntries
  };
}

/**
 * Collect concise git branch + working tree status so external reviewers see the
 * exact repository state (branch, modified/untracked files) just like Antigravity.
 */
export async function collectGitStatus({ workingDir, includeGitStatus = true }) {
  if (!includeGitStatus) {
    return { content: "", manifest: [] };
  }
  const gitRoot = await findGitRoot(workingDir);
  if (!gitRoot) {
    return { content: "", manifest: [] };
  }

  const [branchRes, statusRes] = await Promise.all([
    runProcess("git", ["rev-parse", "--abbrev-ref", "HEAD"], { cwd: workingDir, timeoutMs: 8_000 }),
    runProcess("git", ["status", "--short"], { cwd: workingDir, timeoutMs: 8_000 })
  ]);

  if (!branchRes.ok && !statusRes.ok) {
    return { content: "", manifest: [] };
  }

  const branch = branchRes.ok ? branchRes.stdout.trim() : "unknown";
  const statusLines = statusRes.ok
    ? statusRes.stdout.trim().split(/\r?\n/).filter(Boolean)
    : [];
  const preview = statusLines.slice(0, 60).join("\n");
  const suffix =
    statusLines.length > 60 ? `\n...(${statusLines.length - 60} more files)` : "";

  const content = [
    `Branch: ${branch}`,
    `Repo Root: ${gitRoot}`,
    statusLines.length > 0 ? `Changed Files (${statusLines.length}):\n${preview}${suffix}` : "Working tree clean."
  ].join("\n");

  return {
    content,
    manifest: [`branch:${branch} (${statusLines.length} changed files)`]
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
 * Assemble a single Antigravity-aligned shared context snapshot (hierarchical
 * rules/memory, Brain artifacts, git status, external logs, git diff, and files)
 * with a deterministic SHA-256 fingerprint proving exact parity across reviewers.
 */
export async function assembleReviewContext({
  workingDir = process.cwd(),
  includeProjectMemory = true,
  includeGlobalMemory = true,
  globalConfigDir = join(homedir(), ".gemini", "config"),
  memoryPaths = [],
  brainDir = "",
  conversationSummary = "",
  includeGitStatus = true,
  logPaths = [],
  inlineLogs = "",
  logTailLines = DEFAULT_LOG_TAIL_LINES,
  gitDiff = "",
  filePaths = [],
  inlineFiles = true,
  maxContextChars = DEFAULT_MAX_CONTEXT_CHARS
}) {
  const totalBudget = Math.max(4_000, Number(maxContextChars) || DEFAULT_MAX_CONTEXT_CHARS);
  const memoryBudget = Math.floor(totalBudget * 0.22);
  const brainBudget = Math.floor(totalBudget * 0.18);
  const logBudget = Math.floor(totalBudget * 0.20);
  const diffBudget = Math.floor(totalBudget * 0.20);
  const filesBudget = Math.floor(totalBudget * 0.20);

  const [memory, brain, gitStatus, logs, diff, files] = await Promise.all([
    collectProjectMemory({
      workingDir,
      includeProjectMemory,
      includeGlobalMemory,
      globalConfigDir,
      memoryPaths,
      budgetChars: memoryBudget
    }),
    collectBrainArtifacts({
      brainDir,
      budgetChars: brainBudget
    }),
    collectGitStatus({
      workingDir,
      includeGitStatus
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

  const cleanedSummary = conversationSummary && conversationSummary.trim()
    ? redactSecrets(conversationSummary.trim())
    : "";

  const snapshotPayload = [
    memory.content,
    brain.content,
    cleanedSummary,
    gitStatus.content,
    logs.content,
    diff.content,
    files.content
  ].join("\n---\n");

  const snapshotHash = createHash("sha256").update(snapshotPayload).digest("hex").slice(0, 12);

  const parityWarnings = [];
  if (!cleanedSummary) {
    parityWarnings.push("未传入 conversation_summary（外部审核器可能缺少对话历史中的隐式决策背景）");
  }
  if (!brainDir) {
    parityWarnings.push("未传入 brain_dir（若本次对话有 Antigravity 方案/任务 Artifact，建议传入以保持一致）");
  }

  return {
    memoryContent: memory.content,
    brainContent: brain.content,
    conversationSummary: cleanedSummary,
    gitStatusContent: gitStatus.content,
    logsContent: logs.content,
    diffContent: diff.content,
    filesContent: files.content,
    snapshotHash,
    manifest: {
      snapshotHash,
      memory: memory.manifest,
      brain: brain.manifest,
      conversationSummary: cleanedSummary ? [`conversation_summary (${cleanedSummary.length} chars)`] : [],
      gitStatus: gitStatus.manifest,
      logs: logs.manifest,
      diff: diff.manifest,
      files: files.manifest,
      parityWarnings
    }
  };
}
