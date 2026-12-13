#!/usr/bin/env node
/**
 * Zero-dependency MCP Stdio Server for Cross-Model Review (Codex + Claude Code).
 * Speaks JSON-RPC 2.0 over newline-delimited stdin/stdout per MCP 2024-11-05 & 2025-03-26 specs.
 * Supports request cancellation (`notifications/cancelled`) and progress notifications.
 */

import { realpathSync } from "node:fs";
import { resolve } from "node:path";
import { createInterface } from "node:readline";
import { pathToFileURL } from "node:url";
import { killAllActiveProcesses } from "./runners.mjs";
import { TOOL_DEFINITIONS, handleToolCall } from "./tools.mjs";

const SERVER_INFO = {
  name: "cross-model-reviewer",
  version: "2.0.0"
};

const SUPPORTED_PROTOCOL_VERSIONS = new Set(["2024-11-05", "2025-03-26", "2025-06-18"]);
const DEFAULT_PROTOCOL_VERSION = "2025-03-26";

// Track in-flight requests so `notifications/cancelled` can abort child processes immediately.
const inFlightControllers = new Map();

function sendMessage(msg) {
  process.stdout.write(`${JSON.stringify(msg)}\n`);
}

function sendResult(id, result) {
  sendMessage({ jsonrpc: "2.0", id, result });
}

function sendError(id, code, message, data) {
  const error = { code, message };
  if (data !== undefined) error.data = data;
  sendMessage({ jsonrpc: "2.0", id, error });
}

function sendProgress(progressToken, progress, total, message) {
  if (progressToken === undefined || progressToken === null) return;
  sendMessage({
    jsonrpc: "2.0",
    method: "notifications/progress",
    params: {
      progressToken,
      progress,
      ...(total !== undefined ? { total } : {}),
      ...(message ? { message } : {})
    }
  });
}

async function handleRequest(message) {
  const { id, method, params } = message;

  // Handle client notifications (no `id`)
  if (id === undefined || id === null) {
    if (method === "notifications/cancelled") {
      const targetId = params?.requestId;
      const controller = inFlightControllers.get(targetId);
      if (controller) {
        controller.abort();
        inFlightControllers.delete(targetId);
      }
    }
    return;
  }

  try {
    switch (method) {
      case "initialize": {
        const requestedVersion = params?.protocolVersion;
        const protocolVersion = SUPPORTED_PROTOCOL_VERSIONS.has(requestedVersion)
          ? requestedVersion
          : DEFAULT_PROTOCOL_VERSION;

        sendResult(id, {
          protocolVersion,
          capabilities: {
            tools: { listChanged: false }
          },
          serverInfo: SERVER_INFO
        });
        return;
      }

      case "ping": {
        sendResult(id, {});
        return;
      }

      case "tools/list": {
        sendResult(id, { tools: TOOL_DEFINITIONS });
        return;
      }

      case "tools/call": {
        const toolName = params?.name;
        const toolArgs = params?.arguments ?? {};
        const progressToken = params?._meta?.progressToken;

        if (!toolName || typeof toolName !== "string") {
          sendError(id, -32602, "Invalid params: missing tool name.");
          return;
        }

        const controller = new AbortController();
        inFlightControllers.set(id, controller);

        // Emit periodic progress heartbeats if client supplied a progressToken
        let tick = 0;
        const progressTimer =
          progressToken !== undefined && progressToken !== null
            ? setInterval(() => {
                tick += 1;
                sendProgress(
                  progressToken,
                  tick,
                  undefined,
                  `Waiting for ${toolName} reviewers...`
                );
              }, 10_000)
            : null;

        try {
          const result = await handleToolCall(toolName, toolArgs, {
            signal: controller.signal,
            onProgress: (p, total, msg) => sendProgress(progressToken, p, total, msg)
          });
          if (!controller.signal.aborted) {
            sendResult(id, result);
          }
        } finally {
          if (progressTimer) clearInterval(progressTimer);
          inFlightControllers.delete(id);
        }
        return;
      }

      default:
        sendError(id, -32601, `Method not found: ${method}`);
    }
  } catch (err) {
    sendError(id, -32603, err?.message || "Internal server error");
  }
}

export function startStdioServer() {
  const rl = createInterface({
    input: process.stdin,
    crlfDelay: Infinity
  });

  rl.on("line", (line) => {
    const trimmed = line.trim();
    if (!trimmed) return;

    let message;
    try {
      message = JSON.parse(trimmed);
    } catch (err) {
      sendError(null, -32700, `Parse error: ${err.message}`);
      return;
    }

    handleRequest(message).catch((err) => {
      process.stderr.write(`[cross-model-reviewer] Unhandled error: ${err?.stack || err}\n`);
    });
  });

  const shutdown = () => {
    for (const controller of inFlightControllers.values()) {
      controller.abort();
    }
    inFlightControllers.clear();
    killAllActiveProcesses();
    process.exit(0);
  };

  rl.on("close", shutdown);
  process.on("SIGTERM", shutdown);
  process.on("SIGINT", shutdown);
}

// Run when invoked directly (supports relative paths and symlinks)
function isDirectExecution() {
  if (!process.argv[1]) return false;
  try {
    return pathToFileURL(realpathSync(process.argv[1])).href === import.meta.url;
  } catch {
    return pathToFileURL(resolve(process.argv[1])).href === import.meta.url;
  }
}

if (isDirectExecution()) {
  startStdioServer();
}
