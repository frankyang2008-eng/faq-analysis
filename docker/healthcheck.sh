#!/bin/bash
# ============================================
# FAQ-V2 健康检查（三端点）
# 1. OpenClaw Gateway HTTP 健康
# 2. FAQ-V2 Web 端口监听
# 3. openclaw CLI 可用性
# 任意一项失败 → exit 1
# ============================================

set -e
set -o pipefail
set -u

# 检查 1：OpenClaw Gateway 健康
if ! curl -sf --max-time 3 http://127.0.0.1:18789/healthz > /dev/null 2>&1; then
    echo "[healthcheck] FAIL: OpenClaw Gateway 不健康" >&2
    exit 1
fi

# 检查 2：FAQ-V2 Web 服务端口监听
# ss 命令在 runtime 镜像中已安装
if ! ss -tln 2>/dev/null | grep -q ':33991 '; then
    echo "[healthcheck] FAIL: FAQ-V2 Web 端口 33991 未监听" >&2
    exit 1
fi

# 检查 3：openclaw CLI 可用（验证 HOME 正确）
if ! HOME=/home/node openclaw agents list > /dev/null 2>&1; then
    echo "[healthcheck] FAIL: openclaw CLI 不可用" >&2
    exit 1
fi

echo "[healthcheck] OK: Gateway + Web + CLI all healthy"
exit 0
