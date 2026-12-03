#!/usr/bin/env python3
"""极简 NAS 远程执行/传文件助手（仅用于开发期验证，不进产物）。

用法:
  python tools/nas.py run "command"
  python tools/nas.py put <local> <remote>
  python tools/nas.py get <remote> <local>
"""
import os
import sys

import paramiko

# 凭据一律从环境变量取。此前把口令写死在源码里，等于让每个拿到仓库的人
# 都能登录内网测试机；这个文件还进过 git 历史，口令应当视为已泄露。
HOST = os.environ.get("NAS_HOST", "192.168.1.100")
PORT = int(os.environ.get("NAS_PORT", "22"))
USER = os.environ.get("NAS_USER", "root")
PASS = os.environ.get("NAS_PASSWORD") or os.environ.get("NAS_PASS") or ""
KEY = os.environ.get("NAS_KEY", "")

if not PASS and not KEY:
    sys.stderr.write("缺少凭据：请设置 NAS_PASSWORD（或 NAS_KEY 指向私钥路径）；也可用 NAS_HOST/NAS_USER 覆盖目标。\n")
    sys.exit(2)


def client():
    c = paramiko.SSHClient()
    c.set_missing_host_key_policy(paramiko.AutoAddPolicy())
    c.connect(
        HOST,
        port=PORT,
        username=USER,
        password=PASS or None,
        key_filename=KEY or None,
        timeout=15,
        allow_agent=False,
        look_for_keys=False,
    )
    return c


def run(cmd, timeout=120):
    c = client()
    try:
        _, out, err = c.exec_command(cmd, timeout=timeout)
        o = out.read().decode("utf-8", "replace")
        e = err.read().decode("utf-8", "replace")
        rc = out.channel.recv_exit_status()
        sys.stdout.write(o)
        if e.strip():
            sys.stderr.write("--- stderr ---\n" + e)
        return rc
    finally:
        c.close()


def put(local, remote):
    c = client()
    try:
        sftp = c.open_sftp()
        sftp.put(local, remote)
        sftp.close()
        print(f"put ok: {local} -> {remote}")
    finally:
        c.close()


def get(remote, local):
    c = client()
    try:
        sftp = c.open_sftp()
        sftp.get(remote, local)
        sftp.close()
        print(f"get ok: {remote} -> {local}")
    finally:
        c.close()


if __name__ == "__main__":
    if len(sys.argv) < 2:
        print(__doc__)
        sys.exit(2)
    action = sys.argv[1]
    if action == "run":
        sys.exit(run(sys.argv[2]))
    elif action == "put":
        put(sys.argv[2], sys.argv[3])
    elif action == "get":
        get(sys.argv[2], sys.argv[3])
    else:
        print(__doc__)
        sys.exit(2)
