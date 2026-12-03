#!/bin/sh
# 在 NAS 上启动 POC 服务（开发期脚本，不进 fpk）
# 用法: sh start.sh [--fresh]   --fresh 会清空数据目录
set -e
APP_DIR=/tmp/sshapp-poc
NODE=/var/apps/nodejs_v22/target/bin/node

cd "$APP_DIR"
PID=$(pgrep -f "[b]ackend/server.js" || true)
if [ -n "$PID" ]; then
  kill "$PID" 2>/dev/null || true
  sleep 1
fi

if [ "$1" = "--fresh" ]; then
  rm -rf data
  echo "(已清空数据目录)"
fi

DATA_DIR="$APP_DIR/data" PORT=18080 \
  setsid "$NODE" backend/server.js > "$APP_DIR/server.log" 2>&1 < /dev/null &

sleep 2
echo "--- server.log ---"
cat "$APP_DIR/server.log"
echo "--- health ---"
curl -s http://127.0.0.1:18080/api/health || echo "(health 未响应)"
echo
echo "--- process ---"
ps -eo pid,user,args | grep -v grep | grep "backend/server.js" || echo "(未找到进程)"
