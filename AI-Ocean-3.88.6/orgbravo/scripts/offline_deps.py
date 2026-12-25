"""Locate only the installed npm packages needed by the optional offline DOM tests."""
import json
import os
from pathlib import Path
import re
import stat


DOM_PACKAGES = {"PLAYWRIGHT_PATH": "playwright", "LEGACY_TEST_JSDOM": "jsdom"}
PACKAGE_NAME = re.compile(r"(?:@[A-Za-z0-9][A-Za-z0-9._-]*/)?[A-Za-z0-9][A-Za-z0-9._-]*")


def _package_dir(path, name, modules):
    suffix = ("node_modules", *name.split("/"))
    resolved = path.resolve()
    if (modules.name != "node_modules" or path.parts[-len(suffix):] != suffix
            or resolved.parts[-len(suffix):] != suffix or not resolved.is_relative_to(modules)):
        raise ValueError(f"{name} 必须位于指定 npm 安装树中的同名 node_modules 包目录")
    return resolved


def _manifest(package, name):
    # Don't follow a package.json link out of the dependency tree, or read a FIFO/device.
    fd = os.open(package / "package.json", os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
    with os.fdopen(fd, "rb") as stream:
        if not stat.S_ISREG(os.fstat(fd).st_mode):
            raise ValueError(f"{name} 的 package.json 必须是普通文件")
        data = stream.read(1024 * 1024 + 1)
    if len(data) > 1024 * 1024:
        raise ValueError(f"{name} 的 package.json 超过 1 MiB")
    manifest = json.loads(data)
    if not isinstance(manifest, dict) or manifest.get("name") != name:
        raise ValueError(f"{package} 的 package.json 包名与目录不符")
    return manifest


def _dependencies(manifest):
    names = {}
    peers = manifest.get("peerDependenciesMeta", {})
    if not isinstance(peers, dict):
        raise ValueError("npm 包的 peerDependenciesMeta 无效")
    # npm optionalDependencies overrides an entry with the same name in dependencies.
    for field in ("peerDependencies", "dependencies", "optionalDependencies"):
        entries = manifest.get(field, {})
        if not isinstance(entries, dict):
            raise ValueError(f"npm 包的 {field} 无效")
        for name in entries:
            if len(name) > 214 or not PACKAGE_NAME.fullmatch(name):
                raise ValueError("npm 依赖包名无效")
            meta = peers.get(name, {})
            if not isinstance(meta, dict):
                raise ValueError("npm 包的 peerDependenciesMeta 无效")
            optional_peer = field == "peerDependencies" and meta.get("optional") is True
            names[name] = field == "optionalDependencies" or optional_peer
    return names


def _installed_dependency(package, name, modules):
    # Node looks in the nearest node_modules first. Stop at this installation's boundary.
    for parent in (package, *package.parents):
        folder = parent if parent.name == "node_modules" else parent / "node_modules"
        candidate = folder / name
        if os.path.lexists(candidate):
            return _package_dir(candidate, name, modules)
        if parent == modules:
            break
    return None


def package_roots(repo: Path, environ: dict) -> tuple[dict[str, str], list[Path]]:
    """Return npm entry paths and exact package directories allowed read-only by the runner."""
    environment, roots = {}, set()
    for variable, name in DOM_PACKAGES.items():
        explicit = variable in environ
        value = environ.get(variable, f"node_modules/{name}")
        if not value or ".." in Path(value).parts or Path(value).parts[-2:] != ("node_modules", name):
            raise ValueError(f"{variable} 需要精确的 npm 包目录")
        path = repo / value
        modules = path.parent.resolve()
        entry = _package_dir(path, name, modules)
        if not explicit and not os.path.lexists(path):
            continue
        environment[variable] = str(entry)
        visited = set()
        pending = [(entry, name)]
        while pending:
            package, expected_name = pending.pop()
            if package in visited:
                continue
            if len(visited) >= 512:
                raise ValueError(f"{variable} 的 npm 依赖包数量超过 512")
            visited.add(package)
            try:
                manifest = _manifest(package, expected_name)
            except (OSError, UnicodeError, json.JSONDecodeError) as error:
                raise ValueError(f"{package} 缺少可读取的有效 package.json") from error
            roots.add(package)
            for dependency, optional in _dependencies(manifest).items():
                child = _installed_dependency(package, dependency, modules)
                if child is not None:
                    pending.append((child, dependency))
                elif not optional:
                    raise ValueError(f"{expected_name} 缺少已安装的依赖 {dependency}")
    return environment, sorted(roots)
