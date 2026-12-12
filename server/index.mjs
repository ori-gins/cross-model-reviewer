#!/usr/bin/env node
/**
 * Zero-dependency MCP Stdio Server for Cross-Model Review (Codex + Claude Code).
 * Speaks JSON-RPC 2.0 over newline-delimited stdin/stdout per MCP 2024-11-05 & 2025-03-26 specs.
 */

import { realpathSync } from "node:fs";
import { resolve } from "node:path";
import { createInterface } from "node:readline";
import { pathToFileURL } from "node:url";
import { TOOL_DEFINITIONS, handleToolCall } from "./tools.mjs";

const SERVER_INFO = {
  name: "cross-model-reviewer",
  version: "1.0.0"
};

const SUPPORTED_PROTOCOL_VERSIONS = new Set(["2024-11-05", "2025-03-26", "2025-06-18"]);
const DEFAULT_PROTOCOL_VERSION = "2025-03-26";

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

async function handleRequest(message) {
  const { id, method, params } = message;

  // Notifications have no `id` and expect no response.
  if (id === undefined || id === null) {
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
        if (!toolName || typeof toolName !== "string") {
          sendError(id, -32602, "Invalid params: missing tool name.");
          return;
        }
        const result = await handleToolCall(toolName, toolArgs);
        sendResult(id, result);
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

  rl.on("close", () => {
    process.exit(0);
  });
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
