#!/bin/sh
set -eu
umask 077
tools="$(cd "$(dirname "$0")" && pwd -P)"
[ "$#" -ge 2 ] || { echo "用法：run.sh check|build|verify|release 输出父目录 [--name 构建名]" >&2; exit 2; }
action="$1"
pack="$(realpath "$2")"
shift 2
if [ "$action" = release ]; then
  sh "$tools/run.sh" build "$pack" --stage "$@"
  exec sh "$tools/run.sh" verify "$pack" "$@"
fi
runtime="$HOME/.local/share/ai-ocean"
toolchain="$runtime/releases/desktop-build-go1.27.5/go"
exec /usr/bin/env -i HOME="$pack" TMPDIR="$pack" CFFIXED_USER_HOME="$pack" \
  AI_OCEAN_OUTPUTS="${AI_OCEAN_OUTPUTS:-$tools/../../../outputs}" PATH=/usr/bin:/bin:/usr/sbin:/sbin LC_ALL=en_US.UTF-8 DESKTOP_GO="$toolchain/bin/go" \
  /usr/bin/sandbox-exec -D PACK="$pack" -D RUNTIME="$runtime" -D TOOLCHAIN="$toolchain" \
  -D KEYCHAINS="$HOME/Library/Keychains" -D SSH="$HOME/.ssh" -D TEMP="$(realpath "$(getconf DARWIN_USER_TEMP_DIR)")" -f "$tools/temporary.sb" \
  "$HOME/.local/bin/python3.12" -IB "$tools/clients.py" "$action" "$pack" "$@"
