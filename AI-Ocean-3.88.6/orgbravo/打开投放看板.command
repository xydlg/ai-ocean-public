#!/bin/zsh
set -eu
cd "${0:A:h}"
export PATH="$PATH:$HOME/.local/bin:/opt/homebrew/bin:/usr/local/bin"
if ! command -v node >/dev/null || ! node -e 'require("node:sqlite")' >/dev/null 2>&1; then
  print -u2 '企业乙投放看板需要带内置 SQLite 的 Node.js，建议安装 Node.js 24。'
  exit 1
fi
exec node src/orgbravo/client.mjs --open
