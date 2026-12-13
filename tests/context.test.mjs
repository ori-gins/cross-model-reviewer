import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  assembleReviewContext,
  collectBrainArtifacts,
  collectExternalLogs,
  collectFileSnippets,
  collectProjectMemory,
  parseFileSpec,
  redactSecrets
} from "../server/context.mjs";

test("redactSecrets masks API keys, GitHub tokens, Bearer headers, and env secrets", () => {
  const input = [
    "OPENAI_API_KEY=sk-proj-1234567890abcdefghijklmnop",
    "Authorization: Bearer eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.payload.sig",
    "token=ghp_1234567890abcdefghij1234567890",
    "DB_PASSWORD=supersecretpassword123"
  ].join("\n");

  const redacted = redactSecrets(input);
  assert.doesNotMatch(redacted, /sk-proj-1234567890/);
  assert.doesNotMatch(redacted, /eyJhbGciOiJIUzI1Ni/);
  assert.doesNotMatch(redacted, /ghp_1234567890/);
  assert.doesNotMatch(redacted, /supersecretpassword123/);
  assert.match(redacted, /\[REDACTED/);
});

test("parseFileSpec parses plain paths, single lines, and line ranges", () => {
  assert.deepEqual(parseFileSpec("src/app.ts"), {
    path: "src/app.ts",
    startLine: null,
    endLine: null
  });
  assert.deepEqual(parseFileSpec("src/app.ts:42"), {
    path: "src/app.ts",
    startLine: 42,
    endLine: 42
  });
  assert.deepEqual(parseFileSpec("src/app.ts:10-25"), {
    path: "src/app.ts",
    startLine: 10,
    endLine: 25
  });
});

test("collectProjectMemory auto-discovers GEMINI.md, .agents/rules/*.md, and custom memoryPaths", async () => {
  const dir = await mkdtemp(join(tmpdir(), "ctx-mem-"));
  try {
    await writeFile(join(dir, "GEMINI.md"), "# Project Rules\nUse strict ESM.", "utf8");
    await mkdir(join(dir, ".agents", "rules"), { recursive: true });
    await writeFile(join(dir, ".agents", "rules", "security.md"), "Never log tokens.", "utf8");
    await writeFile(join(dir, "adr-001.md"), "Decision: use SQLite WAL mode.", "utf8");

    const res = await collectProjectMemory({
      workingDir: dir,
      includeProjectMemory: true,
      memoryPaths: ["adr-001.md"]
    });

    assert.match(res.content, /Use strict ESM\./);
    assert.match(res.content, /Never log tokens\./);
    assert.match(res.content, /Decision: use SQLite WAL mode\./);
    assert.equal(res.manifest.length, 3);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("collectExternalLogs tails large log files and redacts secrets", async () => {
  const dir = await mkdtemp(join(tmpdir(), "ctx-logs-"));
  try {
    const lines = Array.from({ length: 50 }, (_, i) =>
      i === 49 ? `line 50 error: Bearer secretTokenValue1234567890abcdef` : `line ${i + 1} ok`
    );
    const logPath = join(dir, "app.log");
    await writeFile(logPath, lines.join("\n"), "utf8");

    const res = await collectExternalLogs({
      workingDir: dir,
      logPaths: ["app.log"],
      inlineLogs: "AssertionError: expected 200 got 500",
      logTailLines: 5
    });

    assert.match(res.content, /showing last 5 of 50 lines/);
    assert.doesNotMatch(res.content, /line 1 ok/);
    assert.match(res.content, /line 46 ok/);
    assert.doesNotMatch(res.content, /secretTokenValue1234567890abcdef/);
    assert.match(res.content, /\[REDACTED_TOKEN\]/);
    assert.match(res.content, /AssertionError: expected 200 got 500/);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("collectFileSnippets extracts line-numbered ranges and assembleReviewContext builds manifest", async () => {
  const dir = await mkdtemp(join(tmpdir(), "ctx-files-"));
  try {
    await writeFile(join(dir, "sample.js"), "a\nb\nc\nd\ne\n", "utf8");
    const snippets = await collectFileSnippets({
      workingDir: dir,
      filePaths: ["sample.js:2-4"]
    });
    assert.match(snippets.content, /2: b\n3: c\n4: d/);
    assert.doesNotMatch(snippets.content, /1: a/);

    const assembled = await assembleReviewContext({
      workingDir: dir,
      includeProjectMemory: false,
      includeGlobalMemory: false,
      filePaths: ["sample.js:2-4"],
      inlineLogs: "ERR_TIMEOUT"
    });
    assert.equal(assembled.manifest.files.length, 1);
    assert.equal(assembled.manifest.logs.length, 1);
    assert.equal(assembled.snapshotHash.length, 12);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("collectProjectMemory walks upward to git root and includes global config rules", async () => {
  const repoRoot = await mkdtemp(join(tmpdir(), "ctx-hier-"));
  const globalDir = await mkdtemp(join(tmpdir(), "ctx-global-"));
  try {
    await mkdir(join(repoRoot, ".git"), { recursive: true });
    await writeFile(join(repoRoot, "GEMINI.md"), "Root GEMINI rule", "utf8");
    const subDir = join(repoRoot, "packages", "api");
    await mkdir(join(subDir, ".agents", "rules"), { recursive: true });
    await writeFile(join(subDir, "AGENTS.md"), "Subdir AGENTS rule", "utf8");
    await writeFile(join(subDir, ".agents", "rules", "api.md"), "API rule", "utf8");

    await mkdir(join(globalDir, "rules"), { recursive: true });
    await writeFile(join(globalDir, "GEMINI.md"), "Global GEMINI rule", "utf8");
    await writeFile(join(globalDir, "rules", "style.md"), "Global style rule", "utf8");

    const res = await collectProjectMemory({
      workingDir: subDir,
      includeProjectMemory: true,
      includeGlobalMemory: true,
      globalConfigDir: globalDir
    });

    assert.match(res.content, /Subdir AGENTS rule/);
    assert.match(res.content, /API rule/);
    assert.match(res.content, /Root GEMINI rule/);
    assert.match(res.content, /Global GEMINI rule/);
    assert.match(res.content, /Global style rule/);
    assert.equal(res.manifest.length, 5);
  } finally {
    await rm(repoRoot, { recursive: true, force: true });
    await rm(globalDir, { recursive: true, force: true });
  }
});

test("collectBrainArtifacts loads active markdown artifacts and ignores scratch/system dirs", async () => {
  const brainDir = await mkdtemp(join(tmpdir(), "ctx-brain-"));
  try {
    await writeFile(join(brainDir, "implementation_plan.md"), "# Plan\nUse WAL mode.", "utf8");
    await writeFile(join(brainDir, "repo.url.json"), '{"url":"https://example.com"}', "utf8");
    await mkdir(join(brainDir, "scratch"), { recursive: true });
    await writeFile(join(brainDir, "scratch", "temp.md"), "Ignore scratch", "utf8");
    await mkdir(join(brainDir, ".system_generated"), { recursive: true });
    await writeFile(join(brainDir, ".system_generated", "log.md"), "Ignore system", "utf8");

    const res = await collectBrainArtifacts({ brainDir });
    assert.match(res.content, /Use WAL mode\./);
    assert.doesNotMatch(res.content, /Ignore scratch/);
    assert.doesNotMatch(res.content, /Ignore system/);
    assert.equal(res.manifest.length, 1);
  } finally {
    await rm(brainDir, { recursive: true, force: true });
  }
});
