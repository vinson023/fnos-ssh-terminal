#!/bin/bash
# 在 NAS 上构建 .fpk 并安装、启动。
# 前提：dist/sshapp-pkg.tar.gz 已由 build-fpk.sh 生成
#
# 为什么必须「卸载 → 安装」而不是覆盖安装：
#   appcenter-cli 1.0.3 没有 upgrade 命令；install-fpk 对已安装应用是幂等 no-op
#   （实测：即使把 manifest 的 version 从 0.1.0 提到 0.1.1，也只回 "is installed"，
#    target/ 下的文件 md5 不变）。CLI 层唯一的更新路径就是 uninstall + install。
#   而 uninstall 会连同 /vol1/@appdata/sshapp 一起删除，所以必须先备份到持久目录。
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
TAR="$ROOT/dist/sshapp-pkg.tar.gz"
# MSYS_NO_PATHCONV=1 会关掉自动路径转换，Windows 版 python 需要真实盘符路径
NAS_PY="$(cygpath -w "$ROOT/tools/nas.py" 2>/dev/null || echo "$ROOT/tools/nas.py")"
NAS="python $NAS_PY"

# 备份放在 @appdata 下但与 sshapp 平级：卸载只删 sshapp/，不会动它
BAK=/vol1/@appdata/sshapp-backup

export MSYS_NO_PATHCONV=1

[ -f "$TAR" ] || { echo "ERROR: 先运行 scripts/build-fpk.sh" >&2; exit 1; }

echo "==> 上传包目录"
# nas.py 用 Windows 版 Python 打开本地文件，Git Bash 的 /d/... 路径它不认
TAR_WIN="$(cygpath -w "$TAR" 2>/dev/null || echo "$TAR")"
$NAS put "$TAR_WIN" /tmp/sshapp-pkg.tar.gz

echo "==> 解包"
$NAS run 'rm -rf /tmp/fpkbuild && mkdir -p /tmp/fpkbuild/sshapp && tar -xzf /tmp/sshapp-pkg.tar.gz -C /tmp/fpkbuild/sshapp && ls /tmp/fpkbuild/sshapp'

echo "==> fnpack build（本地调试免签名）"
$NAS run 'cd /tmp/fpkbuild/sshapp && fnpack build --nosign 2>&1 | tail -20; echo "--- 产物 ---"; ls -lh /tmp/fpkbuild/sshapp/*.fpk'

echo "==> 备份用户数据到持久目录 $BAK"
$NAS run "if [ -d /vol1/@appdata/sshapp/data ]; then rm -rf $BAK; cp -a /vol1/@appdata/sshapp/data $BAK && echo \"已备份 \$(find $BAK -type f | wc -l) 个文件 -> $BAK\"; else echo '(无数据，跳过)'; fi"

echo "==> 卸载旧版本（若存在）"
# 注意：appcenter-cli list 输出是表格（行首为 │），不能用 ^sshapp 匹配
$NAS run 'if appcenter-cli check sshapp >/dev/null 2>&1; then echo "检测到已安装，执行卸载"; appcenter-cli uninstall sshapp 2>&1 | tail -5; else echo "(未安装)"; fi' || true

echo "==> 安装"
$NAS run 'FPK=$(ls -1 /tmp/fpkbuild/sshapp/*.fpk | head -1); echo "installing $FPK"; appcenter-cli install-fpk "$FPK" 2>&1 | tail -30'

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

echo "==> 准备共享目录（下载到 NAS 的默认落点）"
# /vol1/@appshare 是 root:root 000，应用安装回调以 sshapp 身份运行，自己 mkdir 一定 EACCES；
# 这里用 root 补一次（幂等）。正式发布时要靠安装期的特权步骤，不能只依赖这一步。
$NAS run 'mkdir -p /vol1/@appshare/sshapp && chown sshapp:sshapp /vol1/@appshare/sshapp && chmod 770 /vol1/@appshare/sshapp && ls -ld /vol1/@appshare/sshapp'

echo "==> 状态"
$NAS run 'appcenter-cli status sshapp 2>&1; echo "--- list ---"; appcenter-cli list 2>&1 | grep -i sshapp || true'
