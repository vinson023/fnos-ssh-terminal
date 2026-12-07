#!/bin/bash
# 组装 fpk 包目录并打成待构建的 tar。
# 产物：dist/sshapp-pkg.tar.gz（在 NAS 上用 fnpack build 生成 .fpk）
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
SRC="$ROOT/sshapp-src"
PKG="$ROOT/sshapp"
OUT="$ROOT/dist"

echo "==> 清理运行时目录"
# 只清后端/前端源码，不动 node_modules：依赖由 npm install 维护，清空再拷
# 没有意义（还慢），而按目录删除也避免一次删上千个文件。
mkdir -p "$PKG/app/server"
rm -rf "$PKG/app/server/backend" "$PKG/app/server/frontend"
rm -f  "$PKG/app/server/package.json"

echo "==> 复制运行时"
cp -r "$SRC/backend"    "$PKG/app/server/"
cp -r "$SRC/frontend"   "$PKG/app/server/"
cp    "$SRC/package.json" "$PKG/app/server/"
cp -r "$SRC/node_modules" "$PKG/app/server/"

echo "==> 清理：ssh2 自带的 Windows Pageant 代理（Linux 上永不加载，见 ssh2/lib/agent.js）
       留着它包就不是纯跨架构的了：唯一一个 PE 文件"
rm -f "$PKG/app/server/node_modules/ssh2/util/pagent.exe"

echo "==> 校验：不得含任何架构相关二进制（platform=all 红线）"
node "$ROOT/scripts/check-arch.mjs" "$PKG/app/server"

echo "==> 校验：必需文件"
for f in manifest ICON.PNG ICON_256.PNG config/privilege config/resource app/ui/config cmd/main app/server/backend/server.js; do
  [ -e "$PKG/$f" ] || { echo "ERROR: 缺少 $f" >&2; exit 1; }
done
[ -d "$PKG/wizard" ] || { echo "ERROR: 缺少 wizard/ 目录" >&2; exit 1; }
echo "    OK"

echo "==> 校验：JSON 合法"
for f in config/privilege config/resource app/ui/config; do
  ( cd "$PKG" && node -e "JSON.parse(require('fs').readFileSync(process.argv[1],'utf8'))" "$f" ) \
    || { echo "ERROR: $f 不是合法 JSON" >&2; exit 1; }
done
echo "    OK"

echo "==> 校验：脚本可执行位"
for f in "$PKG"/cmd/*; do
  chmod +x "$f"
done
echo "    OK"

mkdir -p "$OUT"
rm -f "$OUT/sshapp-pkg.tar.gz"
tar --force-local -czf "$OUT/sshapp-pkg.tar.gz" -C "$PKG" .
echo "==> 完成：$OUT/sshapp-pkg.tar.gz ($(du -h "$OUT/sshapp-pkg.tar.gz" | cut -f1))"
