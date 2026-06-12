#!/bin/bash
# ============================================
# FAQ-V2 容器启动入口
# 启动顺序：OpenClaw Gateway → FAQ-V2 Web
# 设计原则：fail-fast，关键节点任一失败立即退出
# ============================================

set -e
set -o pipefail
set -u

LOG_DIR="/home/node/.openclaw/logs"
mkdir -p "$LOG_DIR"

echo "[entrypoint] $(date -Iseconds) 启动 FAQ-V2 + OpenClaw 容器"

# ============================================
# 1. 修正挂载目录属主（数据卷从宿主机挂载时属主可能不对）
# 容器内 chown 在 USER node 之后也能跑（因为是 user 级）
# ============================================
chown -R node:node /home/node/.openclaw /app/data /app/config 2>/dev/null || true
echo "[entrypoint] 已修正挂载目录属主"

# ============================================
# 2. 初始化 openclaw.json（首次启动时）
# ============================================
if [ ! -f /home/node/.openclaw/openclaw.json ]; then
    echo "[entrypoint] 首次启动，生成 openclaw.json"
    if [ -f /opt/openclaw/docs/openclaw.json.template ]; then
        cp /opt/openclaw/docs/openclaw.json.template /home/node/.openclaw/openclaw.json
    else
        # 最小可用配置：注册 main agent
        cat > /home/node/.openclaw/openclaw.json <<'EOF'
{
  "agents": {
    "defaults": {
      "model": "volcengine-agent-plan/minimax-m3",
      "thinking": "medium"
    },
    "list": []
  }
}
EOF
    fi
    chown node:node /home/node/.openclaw/openclaw.json
    echo "[entrypoint] openclaw.json 已生成"
fi

# ============================================
# 3. 验证 faq-analysis-v2 agent 是否已注册（幂等）
# 注意：openclaw.json 由迁移脚本预置于宿主机挂载点（/usrdata/faq-v2/openclaw-data/），
# 容器内 entrypoint 不做迁移工作，仅在缺失时尝试 add（容器自建场景）。
# ============================================
if HOME=/home/node openclaw agents list 2>/dev/null | grep -q faq-analysis-v2; then
    echo "[entrypoint] faq-analysis-v2 agent 已存在"
else
    echo "[entrypoint] 尝试注册 faq-analysis-v2 agent" | tee -a "$LOG_DIR/init.log"
    HOME=/home/node openclaw agents add faq-analysis-v2 \
        --workspace /home/node/.openclaw/workspace \
        --model volcengine-agent-plan/minimax-m3 2>&1 | tee -a "$LOG_DIR/init.log" || \
        echo "[entrypoint] WARN: agents add 失败（可能已通过 openclaw.json 注册）"
fi

# ============================================
# 4. 启动 OpenClaw Gateway（后台）
# ============================================
echo "[entrypoint] 启动 OpenClaw Gateway (port 18789)" | tee -a "$LOG_DIR/init.log"
HOME=/home/node nohup node /opt/openclaw/openclaw.mjs gateway \
    --bind 127.0.0.1 \
    --port 18789 \
    >> "$LOG_DIR/gateway.log" 2>&1 &
GATEWAY_PID=$!
echo "[entrypoint] OpenClaw Gateway PID: $GATEWAY_PID" | tee -a "$LOG_DIR/init.log"

# ============================================
# 5. 等待 Gateway 就绪（最多 90s，避免与 docker-compose start_period=60s 重启循环）
# ============================================
GATEWAY_READY=false
GATEWAY_WAIT_SECS=90
for i in $(seq 1 $GATEWAY_WAIT_SECS); do
    if curl -sf http://127.0.0.1:18789/healthz > /dev/null 2>&1; then
        GATEWAY_READY=true
        echo "[entrypoint] OpenClaw Gateway 健康 (耗时 ${i}s)" | tee -a "$LOG_DIR/init.log"
        break
    fi
    sleep 1
done

if [ "$GATEWAY_READY" != "true" ]; then
    echo "[entrypoint] FATAL: OpenClaw Gateway ${GATEWAY_WAIT_SECS}s 内未就绪" | tee -a "$LOG_DIR/init.log"
    echo "[entrypoint] Gateway 日志最后 30 行：" >&2
    tail -30 "$LOG_DIR/gateway.log" >&2 || true
    # 失败时 sleep 30 引入 backoff，避免 restart: unless-stopped 立即重启造成的紧致循环
    echo "[entrypoint] 失败后退避 30s 以避免重启循环" >&2
    sleep 30
    exit 1
fi

# ============================================
# 6. 启动 FAQ-V2 Web 服务（前台，exec 让 tini 接收信号）
# ============================================
echo "[entrypoint] 启动 FAQ-V2 Web 服务 (port 33991)" | tee -a "$LOG_DIR/init.log"
cd /app
exec node src/server.js
