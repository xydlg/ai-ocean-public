#!/bin/sh
set -eu
PATH=/usr/bin:/bin
export PATH
unit=ai-ocean-orgbravo-v2-test.service
root=/opt/ai-ocean-orgbravo-v2-test
test "$(id -u)" -eq 0
systemctl is-active --quiet "$unit"
pid=$(systemctl show "$unit" -p MainPID --value)
test "$pid" -gt 1
test "$(stat -c %u "/proc/$pid")" = "$(id -u ai-ocean-td-test)"
test "/proc/$pid/root" -ef "$root/rootfs"
test "/proc/$pid/cwd" -ef "$root/current"
test "/proc/$pid/exe" -ef "$root/runtime/v24.24.0/bin/node"
test "/proc/$pid/root/var/lib/ai-ocean-orgbravo-v2-test" -ef /var/lib/ai-ocean-orgbravo-v2-test
test "/proc/$pid/root/etc/ai-ocean-orgbravo-v2-test/config.json" -ef /etc/ai-ocean-orgbravo-v2-test/config.json
for path in /etc/oceanengine-core /etc/ai-ocean-center /etc/ai-ocean-orgbravo-v2 /var/lib/ai-ocean-orgbravo-v2 /run/oe-delivery-orgbravo.sock /run/credentials/ai-ocean-orgbravo-v2.service /home/ubuntu; do
    if test -e "/proc/$pid/root$path"; then
        echo '测试进程可见非测试目录或授权套接字。' >&2
        exit 1
    fi
done
exec 9<"/proc/$pid/ns/net"
test ! "/proc/self/fd/9" -ef /proc/self/ns/net
nsenter --net=/proc/self/fd/9 -- /usr/bin/python3 -IB - <<'PY'
import json
from http.client import HTTPConnection
from socket import if_nameindex

if {name for _, name in if_nameindex()} != {"lo"}:
    raise SystemExit("测试网络命名空间内存在非回环网卡。")
for path, headers, expected in (
    ("/api/state", {}, 401), ("/api/state", {"Origin": "null"}, 403), ("/", {}, 404),
    ("/bridge/public/spi/oceanengine/orgbravo/?event=verify_webhook&challenge=314159", {}, 200),
):
    connection = HTTPConnection("127.0.0.1", 14338, timeout=3)
    try:
        connection.request("GET", path, headers=headers)
        response = connection.getresponse()
        if response.status != expected or response.getheader("Cache-Control") != "no-store":
            raise SystemExit("测试中心接口状态或缓存策略与预期不符。")
        if expected == 401 and response.getheader("WWW-Authenticate") != 'Bearer realm="orgbravo-v2"':
            raise SystemExit("未识别企业乙设备认证响应。")
        if expected == 200 and json.loads(response.read(1024)).get("challenge") != 314159:
            raise SystemExit("本地回调验证值不符。")
    finally:
        connection.close()
PY
test "$(systemctl show "$unit" -p MainPID --value)" = "$pid"
echo '测试中心进程、根目录、回环网络、设备认证拒绝和本地回调检查通过。'
