#!/bin/zsh -f
set -eu
cd "${0:A:h}"
export PATH="$PATH${HOME:+:$HOME/.local/bin}:/opt/homebrew/bin:/usr/local/bin"
if ! command -v node >/dev/null || ! node -e 'require("node:sqlite")' >/dev/null 2>&1; then
  print -u2 '体验企业乙 3.88 需要支持内置 SQLite 的 Node.js，建议使用 Node.js 24。'
  exit 1
fi
exec node scripts/orgbravo-demo.mjs "$@"
