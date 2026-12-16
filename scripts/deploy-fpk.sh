#!/bin/bash
# 把本地打好的 .fpk 安装到 NAS 并启动。
#
# 用法：bash scripts/deploy-fpk.sh [fpk 路径]
# 默认取 dist/fnos-ssh-terminal-<manifest version>.fpk（由 scripts/build-signed.sh 生成）。
#
# 为什么必须「卸载 → 安装」而不是覆盖安装：
#   appcenter-cli 1.0.3 没有 upgrade 命令；install-fpk 对已安装应用是幂等 no-op
#   （实测：即使把 manifest 的 version 从 0.1.0 提到 0.1.1，也只回 "is installed"，
#    target/ 下的文件 md5 不变）。CLI 层唯一的更新路径就是 uninstall + install。
#   而 uninstall 会连同 /vol1/@appdata/sshapp 一起删除，所以必须先备份到持久目录。
#
# 共享目录 /vol1/@appshare/sshapp/downloads 由 config/resource 的 data-share 在安装时
# 自动创建并授权，这里不再需要 root 手工 mkdir/chown。
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
VERSION="$(sed -n 's/^version=//p' "$ROOT/sshapp/manifest" | head -1 | tr -d '\r')"
FPK="${1:-$ROOT/dist/fnos-ssh-terminal-$VERSION.fpk}"
# MSYS_NO_PATHCONV=1 会关掉自动路径转换，Windows 版 python 需要真实盘符路径
NAS_PY="$(cygpath -w "$ROOT/tools/nas.py" 2>/dev/null || echo "$ROOT/tools/nas.py")"
NAS="python $NAS_PY"

# 备份放在 @appdata 下但与 sshapp 平级：卸载只删 sshapp/，不会动它
BAK=/vol1/@appdata/sshapp-backup

export MSYS_NO_PATHCONV=1

[ -f "$FPK" ] || { echo "ERROR: 找不到 $FPK（先运行 scripts/build-signed.sh）" >&2; exit 1; }

echo "==> 校验本地包是签名包：$FPK"
tar -tzf "$FPK" | grep -qx 'META-INF/signature.json' \
  || { echo "ERROR: 这个 fpk 没有 META-INF/signature.json——不是签名包，拒绝部署/分发" >&2; exit 1; }

echo "==> 上传 fpk"
FPK_WIN="$(cygpath -w "$FPK" 2>/dev/null || echo "$FPK")"
$NAS put "$FPK_WIN" /tmp/sshapp.fpk

echo "==> 备份用户数据到持久目录 $BAK"
$NAS run "if [ -d /vol1/@appdata/sshapp/data ]; then rm -rf $BAK; cp -a /vol1/@appdata/sshapp/data $BAK && echo \"已备份 \$(find $BAK -type f | wc -l) 个文件 -> $BAK\"; else echo '(无数据，跳过)'; fi"

echo "==> 卸载旧版本（若存在）"
# 注意：appcenter-cli list 输出是表格（行首为 │），不能用 ^sshapp 匹配
$NAS run 'if appcenter-cli check sshapp >/dev/null 2>&1; then echo "检测到已安装，执行卸载"; appcenter-cli uninstall sshapp 2>&1 | tail -5; else echo "(未安装)"; fi' || true

echo "==> 安装"
$NAS run 'echo "installing /tmp/sshapp.fpk ($(ls -l /tmp/sshapp.fpk | awk "{print \$5}") B)"; appcenter-cli install-fpk /tmp/sshapp.fpk 2>&1 | tail -30'

echo "==> 恢复用户数据（必须在应用停止时覆盖）"
$NAS run "if [ -d $BAK ]; then
  appcenter-cli stop sshapp >/dev/null 2>&1; sleep 2
  mkdir -p /vol1/@appdata/sshapp/data
  cp -a $BAK/. /vol1/@appdata/sshapp/data/
  chown -R sshapp:sshapp /vol1/@appdata/sshapp/data
  chmod 700 /vol1/@appdata/sshapp/data
  appcenter-cli start sshapp >/dev/null 2>&1; sleep 4
  echo \"已恢复 \$(find /vol1/@appdata/sshapp/data -type f | wc -l) 个文件（备份保留在 $BAK）\"
else echo '(无备份，跳过)'; fi"

echo "==> 共享目录状态（data-share 应由安装流程建好）"
$NAS run 'ls -ld /vol1/@appshare/sshapp /vol1/@appshare/sshapp/downloads 2>&1; ls -la /var/apps/sshapp/shares 2>&1 | head -5'

echo "==> 状态"
$NAS run 'appcenter-cli status sshapp 2>&1; echo "--- list ---"; appcenter-cli list 2>&1 | grep -i sshapp || true'
