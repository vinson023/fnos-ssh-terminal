#!/bin/bash
# 组装包目录 → 在 Windows 本机用 fnpack 签名打包 → dist/fnos-ssh-terminal-<version>.fpk
#
# 私钥只留在开发机：证书通过 `fnpack cert import` 导入在
# %APPDATA%\fnpack\certificates，打包时由本机 fnpack 读取，不经过 NAS。
# 产出的是带 META-INF/{signature.json,checksums.json,developer.crt} 的签名包，
# 可用于应用中心手动安装验证与开发者中心提交；--nosign 只留给本地调试。
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
PKG="$ROOT/sshapp"
VERSION="$(sed -n 's/^version=//p' "$PKG/manifest" | head -1 | tr -d '\r')"
[ -n "$VERSION" ] || { echo "ERROR: manifest 里没有 version" >&2; exit 1; }

# fnpack 1.3.3 起支持签名；本机 PATH 没有时退回文档包自带的 1.3.4 Windows 版
FNPACK="${FNPACK:-}"
if [ -z "$FNPACK" ]; then
  if [ -x "/d/fnOS开发文档2026-12-14/tools/fnpack-1.3.4-windows-amd64.exe" ]; then
    FNPACK="/d/fnOS开发文档2026-12-14/tools/fnpack-1.3.4-windows-amd64.exe"
  else
    FNPACK="$(command -v fnpack || true)"
  fi
fi
[ -n "$FNPACK" ] && [ -x "$FNPACK" ] || { echo "ERROR: 找不到 fnpack（1.3.3+，需支持 cert/build 签名）" >&2; exit 1; }

echo "==> 组装包目录"
bash "$ROOT/scripts/build-fpk.sh"

echo "==> 检查本机签名证书"
CERT_STATUS="$("$FNPACK" cert status 2>&1 || true)"
echo "$CERT_STATUS" | sed 's/^/    /'
case "$CERT_STATUS" in
  *ready*) ;;
  *) echo "ERROR: 本机没有可用的开发者证书，先执行 fnpack cert import -key ... -crt ..." >&2; exit 1 ;;
esac

echo "==> 签名打包（fnpack build）"
rm -f "$PKG"/*.fpk
( cd "$PKG" && "$FNPACK" build 2>&1 | tail -20 )
BUILT="$(ls -1t "$PKG"/*.fpk 2>/dev/null | head -1)"
[ -n "$BUILT" ] || { echo "ERROR: fnpack build 没有产出 .fpk" >&2; exit 1; }

OUT="$ROOT/dist/fnos-ssh-terminal-$VERSION.fpk"
mkdir -p "$ROOT/dist"
cp -f "$BUILT" "$OUT"
rm -f "$BUILT"

echo "==> 校验签名产物"
LIST="$(tar -tzf "$OUT")"
for f in META-INF/signature.json META-INF/checksums.json META-INF/developer.crt; do
  echo "$LIST" | grep -qx "$f" || { echo "ERROR: 签名包缺少 $f（可能仍在用 --nosign）" >&2; exit 1; }
done
# 私钥绝不能进包
if echo "$LIST" | grep -qE '\.key$|BEGIN (RSA )?PRIVATE KEY'; then
  echo "ERROR: 包内出现私钥文件" >&2; exit 1
fi
# 跨架构红线：包内不得含架构相关二进制（platform=all）
echo "    META-INF 三项齐全，包内无私钥"

echo "==> 完成：$OUT"
ls -l "$OUT"
md5sum "$OUT"
