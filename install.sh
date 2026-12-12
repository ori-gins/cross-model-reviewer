#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
PLUGIN_NAME="cross-model-reviewer"
TARGET_BASE="${HOME}/.gemini/config/plugins"

usage() {
  cat <<EOF
Usage: ./install.sh [--global | --workspace <project_dir>]

Options:
  --global                 Install globally to ~/.gemini/config/plugins/${PLUGIN_NAME} (default)
  --workspace <dir>        Install into a workspace at <dir>/.agents/plugins/${PLUGIN_NAME}
  -h, --help               Show this help message
EOF
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    --global)
      TARGET_BASE="${HOME}/.gemini/config/plugins"
      shift
      ;;
    --workspace)
      if [[ -z "${2:-}" ]]; then
        echo "Error: --workspace requires a directory path." >&2
        exit 1
      fi
      TARGET_BASE="$(cd "$2" && pwd)/.agents/plugins"
      shift 2
      ;;
    -h|--help)
      usage
      exit 0
      ;;
    *)
      echo "Unknown option: $1" >&2
      usage
      exit 1
      ;;
  esac
done

INSTALL_DIR="${TARGET_BASE}/${PLUGIN_NAME}"
mkdir -p "${INSTALL_DIR}"

# Copy plugin assets
cp "${SCRIPT_DIR}/plugin.json" "${INSTALL_DIR}/plugin.json"
cp "${SCRIPT_DIR}/package.json" "${INSTALL_DIR}/package.json"
rm -rf "${INSTALL_DIR}/server" "${INSTALL_DIR}/skills"
cp -R "${SCRIPT_DIR}/server" "${INSTALL_DIR}/server"
cp -R "${SCRIPT_DIR}/skills" "${INSTALL_DIR}/skills"
chmod +x "${INSTALL_DIR}/server/index.mjs"

# Auto-detect CLI binaries (fallback to bare command names)
NODE_BIN="$(command -v node || echo "node")"
CODEX_BIN_RESOLVED="$(command -v codex || echo "codex")"
CLAUDE_BIN_RESOLVED="$(command -v claude || echo "claude")"

# Generate resolved mcp_config.json with absolute entry path
cat > "${INSTALL_DIR}/mcp_config.json" <<EOF
{
  "mcpServers": {
    "cross-model-reviewer": {
      "command": "${NODE_BIN}",
      "args": [
        "${INSTALL_DIR}/server/index.mjs"
      ],
      "env": {
        "CODEX_BIN": "${CODEX_BIN_RESOLVED}",
        "CLAUDE_BIN": "${CLAUDE_BIN_RESOLVED}",
        "REVIEW_TIMEOUT_MS": "180000"
      }
    }
  }
}
EOF

echo "✅ Installed Antigravity plugin '${PLUGIN_NAME}' to:"
echo "   ${INSTALL_DIR}"
echo ""
echo "Detected binaries:"
echo "   node   : ${NODE_BIN}"
echo "   codex  : ${CODEX_BIN_RESOLVED}"
echo "   claude : ${CLAUDE_BIN_RESOLVED}"
echo ""
echo "Next steps:"
echo "  1. Restart or reload Antigravity so it discovers the new plugin & MCP server."
echo "  2. In Antigravity, ask: '先运行 check_reviewers_health 检查 Codex 和 Claude Code 是否就绪。'"
echo "  3. Then ask: '请调用 Codex 和 Claude Code 审核你刚才写的代码/方案，评估后给我确认。'"
