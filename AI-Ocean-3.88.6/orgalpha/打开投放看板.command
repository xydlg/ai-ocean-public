#!/bin/zsh -f
set -eu
umask 077
unset NODE_OPTIONS NODE_PATH AI_OCEAN_PUBLIC_20_CONFIG
cd "${0:A:h}"
export PATH="$PATH${HOME:+:$HOME/.local/bin}:/opt/homebrew/bin:/usr/local/bin"
if ! command -v node >/dev/null || ! node --input-type=module -e 'import "node:sqlite"; if (!import.meta.main || parseInt(process.versions.node) < 24) process.exit(1)' >/dev/null 2>&1; then
  print -u2 '企业甲投放工作台需要带内置 SQLite 的 Node.js 24。'
  exit 1
fi
if (( $# == 1 )) && [[ "$1" == --no-open ]]; then
  exec node scripts/orgalpha-release-launch.mjs
fi
(( $# == 0 )) || { print -u2 '请双击打开企业甲工作台，或使用 --no-open 仅启动本机服务。'; exit 1; }
exec node scripts/orgalpha-release-launch.mjs --open
