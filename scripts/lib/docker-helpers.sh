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
# 增强（P0-2）：
#   - crash-loop 检测：连续 2 次 unhealthy 或 RestartCount>=4 立即失败
#     （OpenClaw 300s 滑动窗口断路器在 4 次不干净启动后 trip，傻等到超时无意义）
#   - 失败时输出诊断（docker logs + healthcheck log + RestartCount），便于排障
container_wait_healthy() {
    local name="${1:-$CONTAINER_NAME}"
    local timeout="${2:-90}"
    info "等待容器 $name 进入 healthy 状态（超时 ${timeout}s）"
    local i unhealthy_streak=0 last_restarts=0
    for i in $(seq 1 "$timeout"); do
        local s; s=$(container_get_health "$name")
        case "$s" in
            healthy)
                ok "容器 $name healthy（耗时 ${i}s）"
                return 0
                ;;
            unhealthy)
                unhealthy_streak=$((unhealthy_streak + 1))
                # 连续 2 次 unhealthy 才判定，避开单次抖动
                if [ "$unhealthy_streak" -ge 2 ]; then
                    fail "容器 $name 连续 unhealthy（streak=$unhealthy_streak）"
                    _container_health_diag "$name" "$last_restarts"
                    return 1
                fi
                ;;
            *)
                # starting / no-healthcheck / missing 等：重置 unhealthy 计数
                unhealthy_streak=0
                ;;
        esac
        # crash-loop 检测：重启次数 >=4 视为断路器已 trip
        last_restarts=$(docker inspect --format='{{.RestartCount}}' "$name" 2>/dev/null || echo 0)
        if [ "$last_restarts" -ge 4 ]; then
            fail "容器 $name 疑似 crash-loop（RestartCount=$last_restarts）"
            _container_health_diag "$name" "$last_restarts"
            return 1
        fi
        sleep 1
    done
    fail "容器 $name ${timeout}s 内未达到 healthy（最后状态: $(container_get_health "$name")）"
    _container_health_diag "$name" "$last_restarts"
    return 1
}

# 容器健康失败时的诊断输出（只读，不改变容器状态）
# 参数：容器名 当前重启次数
_container_health_diag() {
    local name="$1"
    local restarts="${2:-0}"
    local status; status=$(container_get_health "$name")
    local uptime; uptime=$(container_get_uptime_seconds "$name" 2>/dev/null || echo "?")
    warn "  诊断: health=$status, RestartCount=$restarts, uptime=${uptime}s"
    warn "  ---- docker logs --tail 30 ----"
    docker logs --tail 30 "$name" 2>&1 | sed 's/^/  | /' >&2 || true
    local health_log
    health_log=$(docker inspect --format='{{range .State.Health.Log}}{{.ExitCode}}:{{.Output}}{{end}}' "$name" 2>/dev/null || true)
    if [ -n "$health_log" ]; then
        warn "  ---- healthcheck log（末尾）----"
        printf '%s\n' "$health_log" | tail -20 | sed 's/^/  | /' >&2 || true
    fi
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

# 从备份目录恢复数据卷（原子替换，P0-3）
# 注意：调用前必须先停止容器
#
# 安全设计（修复原"先 rm -rf 旧数据再 tar 解压"的丢失窗口）：
#   1. 恢复前对当前数据做应急快照（best-effort）
#   2. 每个 tgz 先 tar -tzf 校验完整性
#   3. 解压到临时 staging 目录，全部成功后才原子替换（mv）
#   4. 旧数据先挪到 .restore-old-$RUN_ID，新数据就位后再清理
#   5. 任一阶段失败：旧数据未动，清理 staging 并 die
restore_data_volumes() {
    local backup_dir="$1"
    [ -d "$backup_dir" ] || die "备份目录不存在: $backup_dir"

    info "从备份目录恢复: $backup_dir"

    if container_is_running; then
        die "容器 $CONTAINER_NAME 仍在运行，请先停止再恢复数据"
    fi

    # 恢复前再保险：当前数据先打个快照
    local emergency_dir="$PROJECT_DIR/backup/emergency-before-restore-$RUN_ID"
    info "  -> 当前数据快照到: $emergency_dir"
    backup_data_volumes "$emergency_dir" || warn "应急快照失败（继续恢复）"

    local staging="$PROJECT_DIR/.restore-staging-$RUN_ID"
    rm -rf "$staging" 2>>"$LOG_FILE" || true
    mkdir -p "$staging" || die "无法创建 staging 目录: $staging"

    # 收集要恢复的卷（与 backup_data_volumes 的 tgz 名一一对应）
    local volumes_to_restore=()
    [ -f "$backup_dir/openclaw-data.tgz" ] && volumes_to_restore+=("openclaw-data")
    [ -f "$backup_dir/tasks.tgz" ] && volumes_to_restore+=("tasks")
    [ -f "$backup_dir/data.tgz" ] && volumes_to_restore+=("data")
    [ ${#volumes_to_restore[@]} -gt 0 ] || { rm -rf "$staging" 2>/dev/null || true; die "备份目录中无可恢复的 tgz: $backup_dir"; }

    # 阶段 A：逐卷校验 + 解压到 staging（失败则清理退出，旧数据未动）
    local vol
    for vol in "${volumes_to_restore[@]}"; do
        info "  -> 校验并解压 $vol 到 staging"
        if ! tar -tzf "$backup_dir/${vol}.tgz" >/dev/null 2>>"$LOG_FILE"; then
            rm -rf "$staging" 2>/dev/null || true
            die "${vol}.tgz 完整性校验失败（可能已损坏），已中止，旧数据未动"
        fi
        mkdir -p "$staging/$vol" || die "无法创建 staging/$vol"
        if ! tar -xzf "$backup_dir/${vol}.tgz" -C "$staging/$vol" 2>>"$LOG_FILE"; then
            rm -rf "$staging" 2>/dev/null || true
            die "${vol}.tgz 解压失败，已中止，旧数据未动"
        fi
        # backup 是 `tar -C PROJECT_DIR <vol>` 打的，解压后应为 staging/$vol/$vol/
        if [ ! -d "$staging/$vol/$vol" ]; then
            rm -rf "$staging" 2>/dev/null || true
            die "${vol}.tgz 解压后未找到预期的顶层目录 ${vol}/，已中止，旧数据未动"
        fi
    done

    # 阶段 B：原子替换（所有卷都已就绪，逐卷 mv）
    local container_uid container_gid
    container_uid=$(_detect_container_uid)
    container_gid=$(_detect_container_gid)

    local old_root="$PROJECT_DIR/.restore-old-$RUN_ID"
    rm -rf "$old_root" 2>>"$LOG_FILE" || true
    mkdir -p "$old_root" || die "无法创建 old_root: $old_root"

    for vol in "${volumes_to_restore[@]}"; do
        info "  -> 原子替换 $vol"
        local target="$PROJECT_DIR/$vol"
        # 旧数据挪到 old_root（若存在）
        if [ -e "$target" ]; then
            mv "$target" "$old_root/$vol" 2>>"$LOG_FILE" \
                || die "无法移动旧 $vol 到 $old_root（中止，数据未丢）"
        fi
        # 新数据就位
        if ! mv "$staging/$vol/$vol" "$target" 2>>"$LOG_FILE"; then
            # 就位失败：尝试把旧数据挪回
            [ -e "$old_root/$vol" ] && mv "$old_root/$vol" "$target" 2>/dev/null || true
            die "无法将新 $vol 就位（已尝试回挪旧数据，请检查 $target）"
        fi
        chown -R "${container_uid}:${container_gid}" "$target" 2>>"$LOG_FILE" \
            || warn "chown $vol 失败（容器内用户可能读不了）"
    done

    # 阶段 C：清理 staging 和 old（恢复成功，旧数据不再需要）
    rm -rf "$staging" "$old_root" 2>>"$LOG_FILE" \
        || warn "清理 staging/old 失败（非阻塞，可手动删 $PROJECT_DIR/.restore-old-$RUN_ID / .restore-staging-$RUN_ID）"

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
    # --no-build（P0-1）：镜像必须由 Phase3 预先构建好；防止镜像缺失时 compose
    # 用陈旧的 build.args.OPENCLAW_VERSION 静默 rebuild 导致版本回退
    info "docker compose up -d --no-build --force-recreate ..."
    compose_run up -d --no-build --force-recreate 2>&1 | tee -a "$LOG_FILE" || return 1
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
    sed -i.bak -E "s|(image:[[:space:]]+${IMAGE_REPO}:)[a-zA-Z0-9._-]+|\1${new_tag}|g" "$compose"
    rm -f "$compose.bak" 2>/dev/null || true

    if ! grep -q "image: ${IMAGE_REPO}:${new_tag}" "$compose"; then
        # 还原
        cp -p "$compose.bak-$RUN_ID" "$compose"
        die "compose image tag 修改失败"
    fi
    ok "compose image tag 已更新: $IMAGE_REPO:$new_tag"
}

# ============================================================================
# 同步 docker-compose.v2.yml 的 build.args.OPENCLAW_VERSION 到新版本（best-effort）
# 用途（P0-1）：升级成功后保持 compose 构建默认值与实际运行版本一致，
#   避免日后 `docker compose build` 用陈旧版本号静默重建导致回退。
#   非致命：任何失败只 warn + return 1，不阻断已成功的升级。
# ============================================================================
compose_update_build_version() {
    local new_version="$1"
    [ -n "$new_version" ] || { warn "compose_update_build_version: 缺少 new_version"; return 1; }

    local compose="$PROJECT_DIR/$COMPOSE_FILE_NAME"
    [ -f "$compose" ] || { warn "compose 文件不存在: $compose"; return 1; }

    if ! grep -qE '^[[:space:]]*OPENCLAW_VERSION:' "$compose"; then
        warn "compose 中未找到 OPENCLAW_VERSION build-arg，跳过同步"
        return 1
    fi

    cp -p "$compose" "$compose.bak-ver-$RUN_ID" 2>>"$LOG_FILE" \
        || { warn "compose 备份失败（版本同步）"; return 1; }

    # 替换 OPENCLAW_VERSION: 后的值（保留缩进，兼容可选引号，统一为无引号）
    sed -i.bak -E "s|^([[:space:]]*OPENCLAW_VERSION:[[:space:]]*)[\"']?[0-9][0-9A-Za-z._-]*[\"']?|\1${new_version}|" "$compose"
    rm -f "$compose.bak" 2>/dev/null || true

    # 用固定字符串验证（避免版本号里的 . 被当正则元字符误判）
    local line; line=$(grep -E '^[[:space:]]*OPENCLAW_VERSION:' "$compose" | head -1)
    if ! printf '%s\n' "$line" | grep -qF "$new_version"; then
        cp -p "$compose.bak-ver-$RUN_ID" "$compose"
        warn "compose build.args.OPENCLAW_VERSION 同步失败（已还原，不影响本次升级）"
        return 1
    fi
    ok "compose build.args.OPENCLAW_VERSION 已同步: $new_version"
}

# ============================================================================
# 同步 Dockerfile.v2 的 ARG OPENCLAW_VERSION 默认值到新版本（best-effort）
# 与 compose_update_build_version 配合，保持构建链路默认值一致。
# ============================================================================
dockerfile_update_version() {
    local new_version="$1"
    [ -n "$new_version" ] || { warn "dockerfile_update_version: 缺少 new_version"; return 1; }

    local dockerfile="${PROJECT_DIR:-.}/Dockerfile.v2"
    [ -f "$dockerfile" ] || { warn "Dockerfile 不存在: $dockerfile，跳过同步"; return 1; }

    if ! grep -qE '^ARG[[:space:]]+OPENCLAW_VERSION=' "$dockerfile"; then
        warn "Dockerfile 中未找到 ARG OPENCLAW_VERSION=，跳过同步"
        return 1
    fi

    cp -p "$dockerfile" "$dockerfile.bak-ver-$RUN_ID" 2>>"$LOG_FILE" \
        || { warn "Dockerfile 备份失败（版本同步）"; return 1; }

    sed -i.bak -E "s|^(ARG[[:space:]]+OPENCLAW_VERSION=)[\"']?[0-9][0-9A-Za-z._-]*[\"']?|\1${new_version}|" "$dockerfile"
    rm -f "$dockerfile.bak" 2>/dev/null || true

    local line; line=$(grep -E '^ARG[[:space:]]+OPENCLAW_VERSION=' "$dockerfile" | head -1)
    if ! printf '%s\n' "$line" | grep -qF "$new_version"; then
        cp -p "$dockerfile.bak-ver-$RUN_ID" "$dockerfile"
        warn "Dockerfile ARG OPENCLAW_VERSION 同步失败（已还原，不影响本次升级）"
        return 1
    fi
    ok "Dockerfile ARG OPENCLAW_VERSION 已同步: $new_version"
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
