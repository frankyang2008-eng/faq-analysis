#!/bin/bash
# ============================================
# FAQ-V2 健康检查（双端点 + 配置）
# 1. OpenClaw Gateway HTTP 健康（/healthz）
# 2. FAQ-V2 Web 端口监听（/api/health）
# 3. openclaw 配置可读（兜底，避免挂载失败被误判健康）
# 任意一项失败 → exit 1
# 注意：避免运行 openclaw agents list（会与 Gateway 竞争 SQLite 锁）
# ============================================

set -e
set -o pipefail
set -u

# 检查 1：OpenClaw Gateway 健康（启动期 Gateway 第一次响应可能略慢，给 5s 超时）
if ! curl -sf --max-time 5 http://127.0.0.1:18789/healthz > /dev/null 2>&1; then
    echo "[healthcheck] FAIL: OpenClaw Gateway 不健康" >&2
    exit 1
fi

# 检查 2：FAQ-V2 Web 服务健康
if ! curl -sf --max-time 5 http://127.0.0.1:33991/api/health > /dev/null 2>&1; then
    echo "[healthcheck] FAIL: FAQ-V2 Web /api/health 不健康" >&2
    exit 1
fi

# 检查 3：openclaw.json 存在且可读（兜底：挂载失败时立刻 fail）
if [ ! -r /home/node/.openclaw/openclaw.json ]; then
    echo "[healthcheck] FAIL: openclaw.json 不可读" >&2
    exit 1
fi

echo "[healthcheck] OK: Gateway + Web + Config all healthy"
exit 0
