#!/usr/bin/env bash
# =============================================================================
# Docker 操作封装 - faq-v2 脚本共用
#
# 用法（必须在 common.sh 之后 source）：
#   source "$(dirname "$0")/lib/common.sh"
#   source "$(dirname "$0")/lib/docker-helpers.sh"
#
# 提供能力：
#   - 容器查询（is_running / get_health / get_image / wait_healthy）
#   - 容器用户检测（get_container_uid / get_container_gid）
#
# 环境变量：
#   FAQ_V2_CONTAINER_UID  - 覆盖自动检测的容器用户 uid（默认自动从 Dockerfile 读取）
#   FAQ_V2_CONTAINER_GID  - 覆盖自动检测的容器用户 gid
# =============================================================================

# 自动检测容器用户 uid/gid（从 Dockerfile 读取 USER 行）
_detect_container_uid() {
    if [ -n "${FAQ_V2_CONTAINER_UID:-}" ]; then
        echo "$FAQ_V2_CONTAINER_UID"
        return
    fi
    local dockerfile="${PROJECT_DIR:-.}/Dockerfile.v2"
    if [ -f "$dockerfile" ]; then
        local user_line
        user_line=$(grep -E '^USER ' "$dockerfile" | tail -1 | awk '{print $2}')
        if [ -n "$user_line" ] && command -v id >/dev/null 2>&1; then
            id -u "$user_line" 2>/dev/null || echo "1000"
        else
            echo "1000"
        fi
    else
        echo "1000"
    fi
}

_detect_container_gid() {
    if [ -n "${FAQ_V2_CONTAINER_GID:-}" ]; then
        echo "$FAQ_V2_CONTAINER_GID"
        return
    fi
    local dockerfile="${PROJECT_DIR:-.}/Dockerfile.v2"
    if [ -f "$dockerfile" ]; then
        local user_line
        user_line=$(grep -E '^USER ' "$dockerfile" | tail -1 | awk '{print $2}')
        if [ -n "$user_line" ] && command -v id >/dev/null 2>&1; then
            id -g "$user_line" 2>/dev/null || echo "1000"
        else
            echo "1000"
        fi
    else
        echo "1000"
    fi
}
#   - 镜像操作（exists / get_id / tag）
#   - 数据卷备份/恢复（tar 封装）
#   - compose 操作（封装常用命令）
# =============================================================================

# ============================================================================
# 容器查询
# ============================================================================
container_is_running() {
    local name="${1:-$CONTAINER_NAME}"
    docker ps --filter "name=^${name}$" --format '{{.ID}}' 2>/dev/null | grep -q .
}

container_exists() {
    local name="${1:-$CONTAINER_NAME}"
    docker ps -a --filter "name=^${name}$" --format '{{.ID}}' 2>/dev/null | grep -q .
}

container_get_health() {
    local name="${1:-$CONTAINER_NAME}"
    docker inspect --format='{{if .State.Health}}{{.State.Health.Status}}{{else}}no-healthcheck{{end}}' \
        "$name" 2>/dev/null || echo "missing"
}

container_get_image() {
    local name="${1:-$CONTAINER_NAME}"
    docker inspect --format='{{.Config.Image}}' "$name" 2>/dev/null || echo "missing"
}

container_get_image_id() {
    local name="${1:-$CONTAINER_NAME}"
    docker inspect --format='{{.Image}}' "$name" 2>/dev/null | sed 's/^sha256://' | head -c 12
}

container_get_uptime_seconds() {
    local name="${1:-$CONTAINER_NAME}"
    local started
    started=$(docker inspect --format='{{.State.StartedAt}}' "$name" 2>/dev/null) || return 1
    local started_ts
    started_ts=$(date -d "$started" +%s 2>/dev/null) || return 1
    local now_ts; now_ts=$(date +%s)
    echo $(( now_ts - started_ts ))
}

# 等待容器达到 healthy 状态
# 参数：容器名 超时秒数（默认 90）
container_wait_healthy() {
    local name="${1:-$CONTAINER_NAME}"
    local timeout="${2:-90}"
    info "等待容器 $name 进入 healthy 状态（超时 ${timeout}s）"
    local i
    for i in $(seq 1 "$timeout"); do
        local s; s=$(container_get_health "$name")
        case "$s" in
            healthy)
                ok "容器 $name healthy（耗时 ${i}s）"
                return 0
                ;;
            unhealthy)
                fail "容器 $name 已被标记为 unhealthy"
                return 1
                ;;
        esac
        sleep 1
    done
    fail "容器 $name ${timeout}s 内未达到 healthy（最后状态: $(container_get_health "$name")）"
    return 1
}

# ============================================================================
# 镜像操作
# ============================================================================
image_exists() {
    docker image inspect "$1" >/dev/null 2>&1
}

image_get_id() {
    docker image inspect --format='{{.Id}}' "$1" 2>/dev/null | sed 's/^sha256://' | head -c 12
}

# 给镜像打 tag（幂等）
image_tag() {
    local source_tag="$1"
    local target_tag="$2"
    if ! image_exists "$source_tag"; then
        fail "源镜像不存在: $source_tag"
        return 1
    fi
    docker tag "$source_tag" "$target_tag" || return 1
    info "镜像打标签: $source_tag → $target_tag"
}

# 列出指定 repo 的所有 tag
image_list_tags() {
    local repo="${1:-$IMAGE_REPO}"
    docker images "$repo" --format '{{.Tag}}\t{{.ID}}\t{{.CreatedSince}}' 2>/dev/null
}

# ============================================================================
# 数据卷备份/恢复（基于 tar）
# 设计：所有数据卷都在 PROJECT_DIR 下，tar 时按相对路径处理便于恢复
# ============================================================================
backup_data_volumes() {
    local backup_dir="$1"
    [ -n "$backup_dir" ] || die "backup_data_volumes: 缺少 backup_dir 参数"

    mkdir -p "$backup_dir" || die "无法创建备份目录: $backup_dir"
    info "数据备份目录: $backup_dir"

    # openclaw-data：OpenClaw 配置 + agents + state（最关键）
    if [ -d "$PROJECT_DIR/openclaw-data" ]; then
        info "  → 备份 openclaw-data ..."
        tar -czf "$backup_dir/openclaw-data.tgz" -C "$PROJECT_DIR" openclaw-data 2>>"$LOG_FILE" \
            || { fail "openclaw-data 备份失败"; return 1; }
    fi

    # tasks：FAQ 任务数据（业务核心）
    if [ -d "$PROJECT_DIR/tasks" ]; then
        info "  → 备份 tasks ..."
        tar -czf "$backup_dir/tasks.tgz" -C "$PROJECT_DIR" tasks 2>>"$LOG_FILE" \
            || { fail "tasks 备份失败"; return 1; }
    fi

    # data：FAQ-V2 应用配置（次要）
    if [ -d "$PROJECT_DIR/data" ]; then
        info "  → 备份 data/config ..."
        tar -czf "$backup_dir/data.tgz" -C "$PROJECT_DIR" data 2>>"$LOG_FILE" \
            || warn "data 备份失败（非阻塞）"
    fi

    # 单独保留一份明文 openclaw.json（方便快速 diff）
    if [ -f "$PROJECT_DIR/openclaw-data/openclaw.json" ]; then
        cp -p "$PROJECT_DIR/openclaw-data/openclaw.json" "$backup_dir/openclaw.json.bak" \
            || warn "openclaw.json 单独备份失败（非阻塞）"
    fi

    local total_size; total_size=$(du -sh "$backup_dir" 2>/dev/null | cut -f1)
    ok "数据备份完成（占用: $total_size）"
}

# 从备份目录恢复数据卷
# 注意：调用前必须先停止容器
restore_data_volumes() {
    local backup_dir="$1"
    [ -d "$backup_dir" ] || die "备份目录不存在: $backup_dir"

    info "从备份目录恢复: $backup_dir"

    if container_is_running; then
        die "容器 $CONTAINER_NAME 仍在运行，请先停止再恢复数据"
    fi

    # 恢复前再保险一下：当前数据先打个快照
    local emergency_dir="$PROJECT_DIR/backup/emergency-before-restore-$RUN_ID"
    info "  → 当前数据快照到: $emergency_dir"
    backup_data_volumes "$emergency_dir" || warn "应急快照失败（继续恢复）"

    # 实际恢复
    if [ -f "$backup_dir/openclaw-data.tgz" ]; then
        info "  → 恢复 openclaw-data"
        rm -rf "$PROJECT_DIR/openclaw-data" 2>>"$LOG_FILE"
        tar -xzf "$backup_dir/openclaw-data.tgz" -C "$PROJECT_DIR" 2>>"$LOG_FILE" \
            || die "openclaw-data 恢复失败"
        local container_uid
        local container_gid
        container_uid=$(_detect_container_uid)
        container_gid=$(_detect_container_gid)
        chown -R "${container_uid}:${container_gid}" "$PROJECT_DIR/openclaw-data" 2>>"$LOG_FILE" || warn "chown openclaw-data 失败（容器内用户可能读不了）"
    fi

    if [ -f "$backup_dir/tasks.tgz" ]; then
        info "  → 恢复 tasks"
        rm -rf "$PROJECT_DIR/tasks" 2>>"$LOG_FILE"
        tar -xzf "$backup_dir/tasks.tgz" -C "$PROJECT_DIR" 2>>"$LOG_FILE" \
            || die "tasks 恢复失败"
        local container_uid2
        local container_gid2
        container_uid2=$(_detect_container_uid)
        container_gid2=$(_detect_container_gid)
        chown -R "${container_uid2}:${container_gid2}" "$PROJECT_DIR/tasks" 2>>"$LOG_FILE" || warn "chown tasks 失败"
    fi

    if [ -f "$backup_dir/data.tgz" ]; then
        info "  → 恢复 data/config"
        rm -rf "$PROJECT_DIR/data" 2>>"$LOG_FILE"
        tar -xzf "$backup_dir/data.tgz" -C "$PROJECT_DIR" 2>>"$LOG_FILE" \
            || warn "data 恢复失败（非阻塞）"
    fi

    ok "数据恢复完成"
}

# ============================================================================
# Docker Compose 封装
# ============================================================================
compose_run() {
    cd "$PROJECT_DIR" || die "无法 cd 到 $PROJECT_DIR"
    docker compose -f "$COMPOSE_FILE_NAME" --env-file "$ENV_FILE_NAME" "$@"
}

compose_up() {
    info "docker compose up -d ..."
    compose_run up -d 2>&1 | tee -a "$LOG_FILE" || return 1
}

compose_down() {
    info "docker compose down ..."
    compose_run down 2>&1 | tee -a "$LOG_FILE" || return 1
}

compose_recreate() {
    info "docker compose up -d --force-recreate ..."
    compose_run up -d --force-recreate 2>&1 | tee -a "$LOG_FILE" || return 1
}

# ============================================================================
# 修改 docker-compose.v2.yml 中的 image tag（in-place）
# ============================================================================
compose_update_image_tag() {
    local new_tag="$1"
    [ -n "$new_tag" ] || die "compose_update_image_tag: 缺少 new_tag 参数"

    local compose="$PROJECT_DIR/$COMPOSE_FILE_NAME"
    [ -f "$compose" ] || die "compose 文件不存在: $compose"

    # 备份原 compose
    cp -p "$compose" "$compose.bak-$RUN_ID" \
        || die "compose 备份失败"

    # 替换 image tag
    sed -i -E "s|(image:\s+${IMAGE_REPO}:)[a-zA-Z0-9._-]+|\1${new_tag}|g" "$compose"

    if ! grep -q "image: ${IMAGE_REPO}:${new_tag}" "$compose"; then
        # 还原
        cp -p "$compose.bak-$RUN_ID" "$compose"
        die "compose image tag 修改失败"
    fi
    ok "compose image tag 已更新: $IMAGE_REPO:$new_tag"
}

# ============================================================================
# 检查磁盘空间是否足够
# ============================================================================
check_disk_space() {
    local mount_point="${1:-$PROJECT_DIR}"
    local min_gb="${2:-5}"
    local avail_kb; avail_kb=$(df -k "$mount_point" 2>/dev/null | awk 'NR==2{print $4}')
    [ -n "$avail_kb" ] || { warn "无法检测 $mount_point 磁盘空间"; return 0; }
    local avail_gb=$(( avail_kb / 1024 / 1024 ))
    if [ "$avail_gb" -lt "$min_gb" ]; then
        die "$mount_point 可用空间不足: ${avail_gb}GB < 期望 ${min_gb}GB"
    fi
    info "磁盘空间检查通过: $mount_point 可用 ${avail_gb}GB（要求 ${min_gb}GB）"
}
