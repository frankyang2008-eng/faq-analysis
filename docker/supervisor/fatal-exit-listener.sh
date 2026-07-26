#!/bin/bash
# ============================================
# supervisord 事件监听器：任一 program 进入 FATAL（startretries 耗尽）
# → 杀掉 supervisord → 容器退出 → docker restart: unless-stopped 整容器重启
# 协议：supervisor eventlistener（READY → 事件头+payload → RESULT）
# ============================================

set -u

PIDFILE=/home/node/.supervisor/supervisord.pid

while true; do
    printf "READY\n"
    # 事件头形如: ver:3.0 server:supervisor ... len:N
    read -r header
    # 读掉 payload（len 字节），避免残留在 stdin
    payload_len=$(echo "$header" | sed -n 's/.*len:\([0-9]*\).*/\1/p')
    if [ -n "$payload_len" ] && [ "$payload_len" -gt 0 ]; then
        payload=$(head -c "$payload_len")
    else
        payload=""
    fi
    echo "[fatal-exit] 收到 FATAL 事件，退出容器交给 docker 重启策略: $payload" >&2
    kill -SIGQUIT "$(cat "$PIDFILE")"
    printf "RESULT 2\nOK"
done
