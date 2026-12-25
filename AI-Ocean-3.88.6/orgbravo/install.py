"""将仓库中的投放技能和场次主程序注册到本机 Codex。"""

import argparse
import os
from pathlib import Path
import sys


ROOT = Path(__file__).resolve().parent
SKILLS = ("oceanengine-ad-read-03", "oceanengine-ad-control-01", "oceanengine-ad-create-01")
SUPPORT = (
    "oceanengine-ad-monitor-egolite", "oceanengine-ad-monitor-egolite-02e",
    "oceanengine-ad-monitor-egolite-03e", "oceanengine-ad-replicate-egolite",
)


def is_old_registration(link, previous):
    # The previous installer wrote an absolute symlink. Keep manual and still-live installations.
    if not link.is_symlink() or os.path.lexists(previous):
        return False
    try:
        return os.readlink(link) == str(previous)
    except FileNotFoundError:
        return False


def install(home, check):
    entries = [(ROOT, home / "oceanengine-project", "scripts/session-knowledge-bridge.mjs")]
    for name in SKILLS:
        entries.append((ROOT / "skills" / name, home / "skills" / name, "SKILL.md"))
    for name in SUPPORT:
        marker = ROOT / "support" / name / "USAGE.md"
        if not marker.is_file():
            raise ValueError(f"缺少 {marker}，请使用完整仓库。")

    pending = []
    for source, target, marker in entries:
        if not (source / marker).is_file():
            raise ValueError(f"缺少 {source / marker}，请使用完整仓库。")
        if target.exists() and target.samefile(source):
            continue
        if target.exists() or target.is_symlink():
            raise ValueError(f"目标已有其他安装：{target}。可用 --destination 在独立目录试用。")
        for parent in target.parents:
            if (parent.exists() or parent.is_symlink()) and not parent.is_dir():
                raise ValueError(f"路径不是目录：{parent}")
        if target.resolve().is_relative_to(ROOT):
            raise ValueError(f"安装位置须在仓库外：{target}")
        pending.append((source, target))

    old_links = []
    installed_skills = home / "skills"
    if not installed_skills.resolve().is_relative_to(ROOT):
        for name in SUPPORT:
            link = installed_skills / name
            previous = ROOT / "skills" / name
            if is_old_registration(link, previous):
                old_links.append((link, previous))

    if check:
        print(f"检查通过，待创建 {len(pending)} 个目录链接，待清理 {len(old_links)} 个旧支持链接。")
        return
    for source, target in pending:
        target.parent.mkdir(parents=True, exist_ok=True)
        try:
            target.symlink_to(source, target_is_directory=True)
        except FileExistsError:
            if not target.exists() or not target.samefile(source):
                raise
    removed = 0
    for link, previous in old_links:
        if is_old_registration(link, previous):
            link.unlink(missing_ok=True)
            removed += 1
    print(f"已注册到 {home}，本次新增 {len(pending)} 个目录链接，清理 {removed} 个旧支持链接。")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--destination", type=Path, help="Codex 主目录，默认使用 CODEX_HOME 或 ~/.codex")
    parser.add_argument("--check", action="store_true", help="只检查源文件与目标位置")
    args = parser.parse_args()
    home = args.destination or Path(os.environ.get("CODEX_HOME") or Path.home() / ".codex")
    install(home.expanduser().resolve(), args.check)


if __name__ == "__main__":
    try:
        main()
    except (OSError, ValueError) as error:
        sys.exit(str(error))
