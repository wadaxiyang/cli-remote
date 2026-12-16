#!/usr/bin/env bash
set -euo pipefail
version=$(jq -r '.cli.cc.tested' compatibility.json)
if [[ -n "${CANDIDATE_VERSIONS:-}" ]]; then
  version=$(jq -r --arg base "$version" '.["@anthropic-ai/claude-code"] // $base' <<<"$CANDIDATE_VERSIONS")
fi
[[ "$version" =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]]
npm install --prefix "$RUNNER_TEMP/native" --ignore-scripts --no-audit --no-fund --no-save "@anthropic-ai/claude-code-linux-x64@$version"
binary="$RUNNER_TEMP/native/node_modules/@anthropic-ai/claude-code-linux-x64/claude"
chmod u+x "$binary"
echo "CLI_REMOTE_TEST_CLAUDE_BIN=$binary" >> "$GITHUB_ENV"
echo "CLI_REMOTE_TEST_CLAUDE_VERSION=$version" >> "$GITHUB_ENV"
