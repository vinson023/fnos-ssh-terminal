#!/usr/bin/env python3
"""极简 NAS 远程执行/传文件助手（仅用于开发期验证，不进产物）。

用法:
  python tools/nas.py run "command"
  python tools/nas.py put <local> <remote>
  python tools/nas.py get <remote> <local>
"""
import sys
import paramiko

HOST = "192.168.1.100"
PORT = 22
USER = "root"
PASS = "REDACTED"


def client():
    c = paramiko.SSHClient()
    c.set_missing_host_key_policy(paramiko.AutoAddPolicy())
    c.connect(HOST, port=PORT, username=USER, password=PASS, timeout=15,
              allow_agent=False, look_for_keys=False)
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
