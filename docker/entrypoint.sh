#!/bin/bash
# ============================================
# FAQ-V2 容器启动入口
# 启动顺序：OpenClaw Gateway → FAQ-V2 Web
# 设计原则：
#   - fail-fast：关键节点任一失败立即退出
#   - 配置优先：宿主机挂载的 openclaw.json 优先于内嵌模板
#   - 幂等：每次启动结果一致，不污染挂载配置
# ============================================

set -e
set -o pipefail
set -u

LOG_DIR="/home/node/.openclaw/logs"
GATEWAY_LOG="$LOG_DIR/gateway.log"
INIT_LOG="$LOG_DIR/init.log"

# 启动时清理 LOG_DIR：避免容器重启时 chown 在 USER node 模式下失败
mkdir -p "$LOG_DIR" 2>/dev/null || true

log() { echo "[entrypoint] $(date -Iseconds) $*" | tee -a "$INIT_LOG"; }
fatal() { echo "[entrypoint] FATAL: $*" | tee -a "$INIT_LOG" >&2; }

log "启动 FAQ-V2 + OpenClaw 容器"

# ============================================
# 1. 配置健康检查（不修改挂载内容）
# 期望宿主机已挂载 /usrdata/faq-v2/openclaw-data → /home/node/.openclaw
# 内含合法的 openclaw.json + agents/ + skills/
# ============================================
CONFIG_FILE="/home/node/.openclaw/openclaw.json"

if [ ! -f "$CONFIG_FILE" ]; then
    fatal "openclaw.json 不存在：$CONFIG_FILE"
    fatal "请确认宿主机已正确挂载 /usrdata/faq-v2/openclaw-data → /home/node/.openclaw"
    sleep 30
    exit 1
fi

# 仅校验配置（只读操作，不修改文件）
if ! openclaw config validate >/dev/null 2>&1; then
    log "WARN: openclaw config validate 未通过，输出详细信息："
    openclaw config validate 2>&1 | tee -a "$INIT_LOG" | head -20 || true
    log "继续启动（依赖 Gateway 自身的容错）"
fi

log "配置文件就位：$CONFIG_FILE"

# ============================================
# 2. 检查 faq-analysis-v2 agent（只读检查，不自动注册）
# 配置变更应通过 /usrdata/faq-v2/openclaw-data/openclaw.json 管理
# ============================================
if openclaw agents list 2>/dev/null | grep -q "faq-analysis-v2"; then
    log "faq-analysis-v2 agent 已存在"
else
    log "WARN: faq-analysis-v2 agent 未注册，请检查挂载的 openclaw.json"
fi

# ============================================
# 2.4 创建 workspace/tasks symlink（关键！）
# 解决：OpenClaw agent 受 workspace 边界约束，无法访问 /app/data/tasks
# 方案：在 workspace 内建符号链接，让 agent 看到 task 路径在 workspace 内
#   /home/node/.openclaw/workspace/tasks → /app/data/tasks
# 这样 agent 的 --task-dir /home/node/.openclaw/workspace/tasks/task-XXX 
# 既符合 OpenClaw 安全边界，又能访问真实数据（透过 symlink）
# ============================================
WORKSPACE_DIR="/home/node/.openclaw/workspace"
WORKSPACE_TASKS_LINK="$WORKSPACE_DIR/tasks"
REAL_TASKS_DIR="/app/data/tasks"

# 确保 workspace 目录存在（一般已由挂载创建）
mkdir -p "$WORKSPACE_DIR" 2>/dev/null || true

# 仅当 symlink 不存在或指向错误时才创建（幂等）
if [ -L "$WORKSPACE_TASKS_LINK" ]; then
    CURRENT_TARGET="$(readlink "$WORKSPACE_TASKS_LINK" 2>/dev/null || echo '')"
    if [ "$CURRENT_TARGET" = "$REAL_TASKS_DIR" ]; then
        log "workspace/tasks symlink 已存在且正确，跳过"
    else
        log "workspace/tasks symlink 指向错误（$CURRENT_TARGET），重建"
        rm -f "$WORKSPACE_TASKS_LINK"
        ln -s "$REAL_TASKS_DIR" "$WORKSPACE_TASKS_LINK"
        log "已创建 symlink: $WORKSPACE_TASKS_LINK → $REAL_TASKS_DIR"
    fi
elif [ -e "$WORKSPACE_TASKS_LINK" ]; then
    fatal "workspace/tasks 已存在但不是 symlink: $WORKSPACE_TASKS_LINK"
    fatal "请手动清理：rm -rf $WORKSPACE_TASKS_LINK"
    sleep 30
    exit 1
else
    ln -s "$REAL_TASKS_DIR" "$WORKSPACE_TASKS_LINK"
    log "已创建 symlink: $WORKSPACE_TASKS_LINK → $REAL_TASKS_DIR"
fi

# ============================================
# 2.5 确保 gateway.controlUi.allowedOrigins 包含 SSH 隧道访问场景
# 解决：浏览器通过 SSH 隧道访问 http://127.0.0.1:38789 时
#       OpenClaw Gateway 拒绝 WebSocket 握手 (origin-mismatch / code 4008)
# 设计：仅当配置缺失时写入；存在则不动，不破坏用户自定义
# 备注：环境变量 OPENCLAW_GATEWAY_CONTROL_UI_ALLOWED_ORIGINS 因驼峰转换问题
#       不会被 OpenClaw 自动识别，必须通过 config set 显式写入
# ============================================
DEFAULT_ALLOWED_ORIGINS='["http://127.0.0.1:38789","http://localhost:38789","http://127.0.0.1:18789"]'
CURRENT_ORIGINS="$(openclaw config get gateway.controlUi.allowedOrigins 2>/dev/null || echo '')"
if [ -z "$CURRENT_ORIGINS" ] || echo "$CURRENT_ORIGINS" | grep -qi 'not found'; then
    log "首次启动：写入 gateway.controlUi.allowedOrigins 默认白名单"
    if openclaw config set gateway.controlUi.allowedOrigins "$DEFAULT_ALLOWED_ORIGINS" >/dev/null 2>&1; then
        log "已写入 allowedOrigins=$DEFAULT_ALLOWED_ORIGINS"
    else
        log "WARN: 写入 allowedOrigins 失败（已存在或权限问题），继续启动"
    fi
else
    log "gateway.controlUi.allowedOrigins 已配置，跳过写入"
fi

# ============================================
# 3. 启动 OpenClaw Gateway（后台）
# --bind 合法值：loopback / lan / tailnet / auto / custom
# 容器内使用 lan 暴露给同 docker 网络的服务（通过宿主机 38789 SSH 隧道访问）
# ============================================
log "启动 OpenClaw Gateway (port 18789, bind=lan)"
nohup node /opt/openclaw/openclaw.mjs gateway \
    --bind lan \
    --port 18789 \
    >> "$GATEWAY_LOG" 2>&1 &
GATEWAY_PID=$!
log "OpenClaw Gateway PID: $GATEWAY_PID"

# ============================================
# 4. 等待 Gateway 就绪（最多 90s）
# ============================================
GATEWAY_READY=false
GATEWAY_WAIT_SECS=90

for i in $(seq 1 $GATEWAY_WAIT_SECS); do
    # 进程级早退检测：Gateway 已死则立即报错
    if ! kill -0 "$GATEWAY_PID" 2>/dev/null; then
        fatal "Gateway 进程意外退出 (PID=$GATEWAY_PID, 等待第 ${i}s)"
        echo "[entrypoint] Gateway 日志最后 30 行：" >&2
        tail -30 "$GATEWAY_LOG" >&2 || true
        sleep 30  # backoff，避免 restart 风暴
        exit 1
    fi

    if curl -sf --max-time 5 http://127.0.0.1:18789/healthz > /dev/null 2>&1; then
        GATEWAY_READY=true
        log "OpenClaw Gateway 健康 (耗时 ${i}s)"
        break
    fi
    sleep 1
done

if [ "$GATEWAY_READY" != "true" ]; then
    fatal "OpenClaw Gateway ${GATEWAY_WAIT_SECS}s 内未就绪"
    echo "[entrypoint] Gateway 日志最后 30 行：" >&2
    tail -30 "$GATEWAY_LOG" >&2 || true
    sleep 30
    exit 1
fi

# ============================================
# 5. 启动 FAQ-V2 Web 服务（前台，exec 让 tini 接收信号）
# ============================================
log "启动 FAQ-V2 Web 服务 (port 33991)"
cd /app
exec node src/server.js
