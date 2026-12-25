
CHANNELS = {
    "oe-core-grant-orgalpha": ("orgalpha", "oe-report-orgalpha", None),
    "oe-control-grant-orgalpha": ("orgalpha", "oe-control-dd", "oe-control-orgalpha"),
    "oe-core-grant-orgbravo": ("orgbravo", "oe-report-orgbravo", "oe-control-orgbravo"),
}


def service(name, core, worker, probe):
    tenant, _, _ = CHANNELS[name]
    socket = name + ("-probe" if probe else "")
    return f"""[Unit]
Description=Ocean Engine {tenant} local grant projection
Requires={socket}.socket
After={socket}.socket

[Service]
Type=exec
User=oe-auth-{tenant}
Group=oe-auth-{tenant}
EnvironmentFile=/etc/oceanengine-core/{tenant}/app.env
Environment=OE_GRANT_SOCKET=/run/{socket}.sock
WorkingDirectory={core}
ExecStart=/usr/bin/python3 -ISB {worker} {tenant}
StandardInput=null
StandardOutput=null
StandardError=null
Restart=on-failure
RestartSec=2s
TimeoutStartSec=5s
TimeoutStopSec=2s
NoNewPrivileges=yes
ProtectSystem=strict
ProtectHome=yes
PrivateDevices=yes
PrivateTmp=yes
PrivateNetwork=yes
TemporaryFileSystem=/var:ro /run:ro
BindReadOnlyPaths=/var/lib/oe-auth-{tenant}/.delivery:/run/oe-projection:norbind
InaccessiblePaths=/etc/oceanengine-core /proc /sys
RestrictAddressFamilies=AF_UNIX
RestrictNamespaces=yes
RestrictSUIDSGID=yes
LockPersonality=yes
MemoryDenyWriteExecute=yes
CapabilityBoundingSet=
SystemCallFilter=~@mount @debug @keyring @module @raw-io @reboot @swap @privileged connect socket socketpair kill tkill tgkill pidfd_open pidfd_getfd pidfd_send_signal
UMask=0077
LimitCORE=0
LimitNOFILE=32
MemoryMax=48M
TasksMax=2
"""


def socket_override():
    return "[Socket]\nAccept=no\n"


def probe_socket(name):
    return f"""[Socket]
ListenStream=/run/{name}-probe.sock
SocketUser=root
SocketMode=0600
Backlog=8
Accept=no
RemoveOnStop=yes
"""
