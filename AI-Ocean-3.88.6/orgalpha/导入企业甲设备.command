#!/bin/zsh -f
set -eu
umask 077

interactive=0
if (( $# == 0 )); then
  interactive=1
  if ! config=$(/usr/bin/osascript 2>/dev/null <<'APPLESCRIPT'
try
    set selectedPath to POSIX path of (choose file with prompt "请选择企业甲管理员为本机签发的 client.json")
    if selectedPath contains linefeed or selectedPath contains return then error number 1
    return selectedPath
on error number -128
    return ""
end try
APPLESCRIPT
  ); then
    print -u2 '无法选择设备配置文件，请重新打开导入命令。'
    exit 1
  fi
  [[ -n "$config" ]] || exit 0
elif (( $# == 1 )) && [[ "$1" == /* ]]; then
  config=$1
else
  print -u2 '请双击导入命令选择文件，或传入一个设备配置文件的绝对路径。'
  exit 1
fi

unset NODE_OPTIONS NODE_PATH AI_OCEAN_PUBLIC_20_CONFIG
export PATH="$PATH${HOME:+:$HOME/.local/bin}:/opt/homebrew/bin:/usr/local/bin"
if ! command -v node >/dev/null || ! node --input-type=module -e 'import "node:sqlite"; if (!import.meta.main || parseInt(process.versions.node) < 24) process.exit(1)' >/dev/null 2>&1; then
  print -u2 '导入企业甲设备需要 Node.js 24。'
  exit 1
fi
script="${0:A:h}/scripts/orgalpha-import.mjs"
if (( interactive )) && [[ -e "$HOME/.local/share/ai-ocean-public/orgalpha/2.0/client.json" ]]; then
  preview=$(node "$script" --renew "$config")
  if [[ "$preview" != *'--confirm '* ]]; then
    print -r -- "$preview"
    exit 0
  fi
  /usr/bin/osascript 2>/dev/null >/dev/null <<'APPLESCRIPT' || exit 0
display dialog "本机已有企业甲设备配置。确认使用所选文件换证或修复？请先退出企业甲工作台。中心只读验证通过后才会更新，换证后需重新绑定浏览器档案。" buttons {"取消", "确认更新"} default button "取消" cancel button "取消" with icon caution
APPLESCRIPT
  exec node "$script" --renew "$config" --confirm "${preview##* }"
fi
exec node "$script" --config "$config"
