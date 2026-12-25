#!/bin/zsh -f
if ! IFS= read -r 'note?输入这台设备的签发备注（直接回车取消）：' </dev/tty || [[ -z ${note//[[:space:]]/} ]]; then
  print '已取消签发。'
  exit 0
fi

exec /usr/bin/python3 -ISB - "${0:A:h}/issue-device.json" "$note" <<'PY'
from datetime import datetime
import json
import os
from pathlib import Path
import re
import stat
import subprocess
import sys


ID = r"[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}"
PATH_KEYS = ("project_dir", "known_hosts", "key", "output_dir")
REQUIRED = {*PATH_KEYS, "host"}


def read_config(path):
    fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
    with os.fdopen(fd, "rb") as stream:
        info = os.fstat(stream.fileno())
        if (not stat.S_ISREG(info.st_mode) or info.st_uid != os.geteuid() or info.st_nlink != 1
                or stat.S_IMODE(info.st_mode) not in (0o400, 0o600) or info.st_size > 4096):
            raise ValueError()
        raw = stream.read(4097)
    if len(raw) > 4096:
        raise ValueError()
    config = json.loads(raw)
    if (not isinstance(config, dict) or not REQUIRED.issubset(config) or set(config) - REQUIRED - {"port"}
            or any(not isinstance(config[key], str) or not Path(config[key]).is_absolute() for key in PATH_KEYS)
            or not isinstance(config["host"], str) or not config["host"].strip()):
        raise ValueError()
    port = config.get("port", 22)
    if type(port) is not int or not 1 <= port <= 65535:
        raise ValueError()
    return config, port


def show_recovery(raw, label):
    target = rf"(?:{ID}|{re.escape(label)} \[[0-9a-f]{{24}}\])"
    allowed = rf"(?:已核实撤销 {ID}|撤销未确认，请用 list 核对 {target}，必要时按 ID 撤销)"
    for line in raw.decode("utf-8", "replace").splitlines():
        if re.fullmatch(allowed, line):
            print(line, file=sys.stderr)


def main(config_path, label):
    try:
        config, port = read_config(config_path)
        issuer = Path(config["project_dir"]) / "scripts/issue-activation.py"
        if not issuer.is_file():
            raise ValueError()
        output_dir = Path(config["output_dir"]).resolve(strict=True)
        if not output_dir.is_dir():
            raise ValueError()
    except (OSError, ValueError, RecursionError):
        print("请核对同目录的 issue-device.json。配置须为当前用户的私有普通文件，并使用有效的绝对路径。", file=sys.stderr)
        return 1

    stamp = datetime.now().strftime("%Y%m%d-%H%M%S-%f")
    output = output_dir / f"AI-Ocean-激活码-{stamp}.txt"
    command = [sys.executable, "-ISB", str(issuer), "issue", "--host", config["host"], "--port", str(port),
               "--known-hosts", config["known_hosts"], "--key", config["key"], f"--label={label}", "--out", str(output)]
    try:
        result = subprocess.run(command, stdin=subprocess.DEVNULL, capture_output=True, check=False)
    except OSError:
        print("无法启动本机签发工具，请核对项目路径。", file=sys.stderr)
        return 1
    if result.returncode:
        print("签发未完成。请核对备注、私有输出目录和 SSH 配置，并在重试前回查签发名单。", file=sys.stderr)
        show_recovery(result.stderr, label.strip())
        return 1
    try:
        receipt = json.loads(result.stdout)
        if (not isinstance(receipt, dict) or not isinstance(receipt.get("id"), str)
                or not re.fullmatch(ID, receipt["id"]) or receipt.get("file") != str(output) or not output.is_file()):
            raise ValueError()
    except (ValueError, RecursionError):
        print("签发回执未确认，请核对输出目录和签发名单。", file=sys.stderr)
        return 1

    print(f"已签发设备 {receipt['id']}，文件位于 {output}", flush=True)
    try:
        reveal = subprocess.run(["/usr/bin/open", "-R", str(output)], stdin=subprocess.DEVNULL,
                                stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, timeout=10, check=False)
        if reveal.returncode:
            raise OSError()
    except (OSError, subprocess.TimeoutExpired):
        print("激活码已保存。Finder 定位未完成，可按上方路径查找。", file=sys.stderr)
    return 0


try:
    raise SystemExit(main(*sys.argv[1:]))
except KeyboardInterrupt:
    print("签发中断，请在重试前核对签发名单。", file=sys.stderr)
    raise SystemExit(130) from None
PY
