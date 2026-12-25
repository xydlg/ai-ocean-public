import argparse
from pathlib import Path
import sys


def one(config, match, text):
    if config.count(match) != 1:
        raise ValueError("网关模板已变化，请复核路径、主机校验与转发规则")
    return config.replace(match, text)


def gateway(template):
    host = "center.example.invalid"
    entry = "location ^~ /orgbravo/v2/ {"
    upstreams = [line.strip() for line in template.splitlines() if line.lstrip().split(maxsplit=1)[:1] == ["proxy_pass"]]
    if upstreams != ["proxy_pass http://127.0.0.1:4338/;"]:
        raise ValueError("企业乙网关只允许转发到本机中心")
    return one(template, entry, entry + f"\n    if ($host != {host}) {{ return 404; }}")


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description="从发布包的 nginx-location.conf.example 生成企业乙生产网关。")
    parser.add_argument("template", type=Path)
    parser.add_argument("role", choices=["production"])
    args = parser.parse_args()
    try:
        sys.stdout.write(gateway(args.template.read_text()))
    except ValueError as exc:
        sys.exit(str(exc))
