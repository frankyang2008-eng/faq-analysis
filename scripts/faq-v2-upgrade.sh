#!/usr/bin/env bash
# =============================================================================
# FAQ-V2 升级脚本（生产级）
#
# 用法:
#   ./faq-v2-upgrade.sh <NEW_OPENCLAW_VERSION> [OPTIONS]
#
# 示例:
#   ./faq-v2-upgrade.sh 2026.6.6-beta.2
#   ./faq-v2-upgrade.sh 2026.6.6-beta.2 --yes
#   ./faq-v2-upgrade.sh 2026.6.6-beta.2 --dry-run
#
# 选项:
#   --yes                   非交互模式
#   --dry-run               仅预检，不变更
#   --no-backup             跳过数据备份（不推荐）
#   --skip-verify           跳过升级后 verify
#   --skip-doctor           跳过切换前 doctor --fix 预检（不推荐）
#   --no-auto-rollback      验证失败时不自动回退
#   --image-tag TAG         自定义新镜像 tag（默认: 自动递增 r<n+1>）
#   --health-timeout SEC    健康检查超时（默认 90）
#   -h, --help              显示帮助
#
# 流程: 6 阶段
#   Phase 1: 预检（锁/工具/版本/磁盘/容器健康）
#   Phase 2: 备份（数据卷 + 镜像 tag + compose）
#   Phase 3: 构建（新镜像）
#   Phase 4: 切换（停容器→预修 state DB→doctor --fix 预检→compose recreate）
#   Phase 5: 验证（调用 verify 脚本）
#   Phase 6: 收尾（标签维护 + 摘要）
# =============================================================================

set -Eeuo pipefail

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
source "$SCRIPT_DIR/lib/common.sh"
source "$SCRIPT_DIR/lib/docker-helpers.sh"

# ---- 默认值 ----
ASSUME_YES=false
DRY_RUN=false
SKIP_BACKUP=false
SKIP_VERIFY=false
SKIP_DOCTOR=false
AUTO_ROLLBACK=true
HEALTH_TIMEOUT=90
NEW_VERSION=""
CUSTOM_IMAGE_TAG=""

# 状态变量（cleanup 用）
BACKUP_DIR=""
ROLLBACK_TAG=""
NEW_IMAGE_TAG=""
COMPOSE_BACKUP_FILE=""
PHASE_DONE=""

usage() {
    cat <<'EOF'
用法: ./faq-v2-upgrade.sh <NEW_OPENCLAW_VERSION> [OPTIONS]

参数:
  NEW_OPENCLAW_VERSION    目标 OpenClaw tgz 版本（如 2026.6.6-beta.2）

选项:
  --yes                   非交互模式
  --dry-run               仅预检，不变更
  --no-backup             跳过数据备份（不推荐）
  --skip-verify           跳过升级后 verify
  --skip-doctor           跳过切换前 doctor --fix 预检（不推荐）
  --no-auto-rollback      验证失败时不自动回退
  --image-tag TAG         自定义新镜像 tag（默认: 2026.06.12-r<n+1>）
  --health-timeout SEC    健康检查超时（默认 90s）
  -h, --help              显示帮助

退出码: 0=成功, 1=失败（已回退）, 2=失败（未回退，需人工介入）
EOF
}

# ---- 参数解析 ----
while [ $# -gt 0 ]; do
    case "$1" in
        --yes) ASSUME_YES=true; shift ;;
        --dry-run) DRY_RUN=true; shift ;;
        --no-backup) SKIP_BACKUP=true; shift ;;
        --skip-verify) SKIP_VERIFY=true; shift ;;
        --skip-doctor) SKIP_DOCTOR=true; shift ;;
        --no-auto-rollback) AUTO_ROLLBACK=false; shift ;;
        --image-tag) CUSTOM_IMAGE_TAG="$2"; shift 2 ;;
        --health-timeout) HEALTH_TIMEOUT="$2"; shift 2 ;;
        -h|--help) usage; exit 0 ;;
        -*) die "未知选项: $1" ;;
        *) [ -z "$NEW_VERSION" ] && NEW_VERSION="$1" || die "多余参数: $1"; shift ;;
    esac
done

[ -n "$NEW_VERSION" ] || { usage; die "缺少 NEW_OPENCLAW_VERSION"; }

# ============================================================================
# Cleanup（脚本异常退出时调用）
# ============================================================================
cleanup() {
    local exit_code="$?"
    if [ "$exit_code" -ne 0 ] && [ "$DRY_RUN" != "true" ]; then
        warn "脚本异常退出（exit=$exit_code, phase=${PHASE_DONE:-unknown}）"

        # 已经构建出新镜像但切换失败 → 自动回退（如果启用）
        if [ "$AUTO_ROLLBACK" = "true" ] && [ -n "$ROLLBACK_TAG" ]; then
            # 【修复 C】仅 phase4（旧容器已停、新版本未 healthy = 服务中断）才自动回退。
            # phase5/6 时容器已 healthy 运行新版本：此后失败多为检查项问题
            # （如 2026-08-02 beta.7 的 .agents.list 误报），此时自动回退会把健康
            # 部署 nuking 回旧版，且 doctor 已迁移配置 → 旧镜像+新数据的二次事故。
            # 故 phase5/6 只告警、不自动回退，留人工定夺。
            if [ "${PHASE_DONE:-}" = "phase4" ]; then
                warn "尝试自动回退到 $ROLLBACK_TAG ..."
                # 【修复 B】本脚本持有升级锁（fd 200），回滚子进程须凭
                # FAQ_V2_LOCK_HELD=1 跳过重复取锁，否则 acquire_lock 自死锁。
                FAQ_V2_LOCK_HELD=1 "$SCRIPT_DIR/faq-v2-rollback.sh" "$ROLLBACK_TAG" --yes 2>&1 | tee -a "$LOG_FILE" || \
                    fail "自动回退失败！需人工介入：$SCRIPT_DIR/faq-v2-rollback.sh"
            elif [ "${PHASE_DONE:-}" = "phase5" ] || [ "${PHASE_DONE:-}" = "phase6" ]; then
                warn "phase=${PHASE_DONE} 时容器已健康运行新版本，不自动回退（避免误伤可用部署）。请人工核查失败项；确需回退请手动执行: $SCRIPT_DIR/faq-v2-rollback.sh $ROLLBACK_TAG"
            fi
        fi
    fi
    if [ -n "${BACKUP_DIR:-}" ] && [ "$exit_code" -eq 0 ]; then
        info "升级成功。备份保留在: $BACKUP_DIR（确认无问题后可手动清理）"
    fi
}
trap cleanup EXIT
trap 'on_error $? $LINENO' ERR

# ============================================================================
# Phase 1: 预检
# ============================================================================
phase1_preflight() {
    section "Phase 1: 预检"

    # 工具检测
    require_cmd docker jq curl tar sed flock

    # 文件锁
    acquire_lock "$PROJECT_DIR/.faq-v2-upgrade.lock"

    # 容器存在性
    container_exists "$CONTAINER_NAME" || die "容器 $CONTAINER_NAME 不存在"

    # 容器当前健康状态（升级前必须 healthy）
    local cur_health; cur_health=$(container_get_health "$CONTAINER_NAME")
    case "$cur_health" in
        healthy)  ok "容器当前 healthy" ;;
        starting) die "容器仍在启动中，请稍后再升级" ;;
        unhealthy) die "容器当前 unhealthy，请先修复再升级" ;;
        *)        die "容器状态异常: $cur_health（可能已停止或不存在健康检查）" ;;
    esac

    # 当前 OpenClaw 版本
    local cur_oc_ver; cur_oc_ver=$(docker exec "$CONTAINER_NAME" openclaw --version 2>&1 | head -1) || \
        die "无法获取当前 OpenClaw 版本"
    info "当前 OpenClaw: $cur_oc_ver"
    info "目标 OpenClaw: $NEW_VERSION"

    # 同版本检查（精确提取版本号后比较，避免子串误匹配）
    local cur_oc_ver_num; cur_oc_ver_num=$(echo "$cur_oc_ver" | grep -oE '[0-9]+\.[0-9]+\.[0-9]+(-[a-zA-Z0-9.]+)?' | head -1 || echo "")
    if [ -n "$cur_oc_ver_num" ] && [ "$cur_oc_ver_num" = "$NEW_VERSION" ]; then
        warn "目标版本 $NEW_VERSION 与当前版本一致（仅作镜像重建）"
    fi

    # 当前镜像 tag 探测（用于推算 next tag）
    local cur_image; cur_image=$(container_get_image "$CONTAINER_NAME")
    info "当前镜像: $cur_image"

    # 提取当前 r<n> 序号（同时用于新 tag 和 rollback tag）
    local cur_n; cur_n=$(echo "$cur_image" | grep -oE 'r[0-9]+' | grep -oE '[0-9]+' || echo "")
    if [ -z "$cur_n" ]; then
        die "无法从当前镜像 tag 提取 r<n> 序号: $cur_image（tag 格式应为 YYYY.MM.DD-rN）"
    fi

    # 推算新 tag
    if [ -z "$CUSTOM_IMAGE_TAG" ]; then
        local next_n=$(( cur_n + 1 ))
        # 提取版本前缀（如 2026.06.15）
        local ver_prefix; ver_prefix=$(echo "$cur_image" | sed -E "s|^${IMAGE_REPO}:([^-]+).*|\1|")
        if [ -z "$ver_prefix" ] || [ "$ver_prefix" = "$cur_image" ]; then
            die "无法从当前镜像 tag 提取版本前缀: $cur_image（tag 格式应为 YYYY.MM.DD-rN）"
        fi
        NEW_IMAGE_TAG="${ver_prefix}-r${next_n}"
    else
        NEW_IMAGE_TAG="$CUSTOM_IMAGE_TAG"
    fi
    info "新镜像 tag: ${IMAGE_REPO}:${NEW_IMAGE_TAG}"

    # 计算 rollback tag
    ROLLBACK_TAG="rollback-r${cur_n}"
    info "回滚标签预案: ${IMAGE_REPO}:${ROLLBACK_TAG}"

    # 磁盘空间
    check_disk_space "$PROJECT_DIR" 5
    # sessions.json 数据质量预检（加固）：检测缺 sessionId 的孤儿 entry。
    # 这类 entry 会导致 Gateway 启动时 session SQLite migration 记录 failure
    # （非致命，session 仍导入成功，但每次启动产生 failure 记录污染日志）。
    # 不阻断升级，仅 warn 提示升级后清理。
    local agents_data_dir="$PROJECT_DIR/openclaw-data/agents"
    if [ -d "$agents_data_dir" ] && command -v jq >/dev/null 2>&1; then
        local sess_invalid=0
        while IFS= read -r sf; do
            [ -f "$sf" ] || continue
            local hits; hits=$(jq -r '
                if type=="object" then
                    to_entries[] | select((.value.sessionId // .value.session_id // .value.id // "") == "") | .key
                elif type=="array" then
                    .[] | select((.sessionId // .session_id // .id // "") == "") | (.key // .sessionKey // "?")
                else empty end
            ' "$sf" 2>/dev/null)
            if [ -n "$hits" ]; then
                local n; n=$(printf '%s\n' "$hits" | grep -c .)
                sess_invalid=$((sess_invalid + n))
                warn "  $(basename "$(dirname "$(dirname "$sf")")")/sessions.json: $n 条缺 sessionId"
                printf '%s\n' "$hits" | while IFS= read -r h; do warn "    - $h"; done
            fi
        done < <(find "$agents_data_dir" -path "*/sessions/sessions.json" 2>/dev/null)
        if [ "$sess_invalid" -gt 0 ]; then
            warn "检测到 $sess_invalid 条缺 sessionId 的 session entry（会导致 migration failure，不影响升级）"
            warn "升级后建议清理：停容器 -> 备份 sessions.json -> jq 过滤删除上述 entry -> 重启"
        else
            ok "sessions.json 数据质量正常（无缺 sessionId 的孤儿 entry）"
        fi
        local mig_dir="$PROJECT_DIR/openclaw-data/session-sqlite-migration-runs"
        if [ -d "$mig_dir" ]; then
            local fail_n; fail_n=$(find "$mig_dir" -name "*.failure.json" 2>/dev/null | wc -l | tr -d ' ')
            if [ "${fail_n:-0}" -gt 0 ]; then
                warn "存在 $fail_n 个历史 migration failure 记录（${mig_dir}），升级后可清理"
            fi
        fi
    fi

    # dry-run 退出点
    if [ "$DRY_RUN" = "true" ]; then
        ok "Phase 1 dry-run 完成。所有预检通过，未实施任何变更。"
        exit 0
    fi

    confirm_or_exit "确认开始升级 $cur_oc_ver → $NEW_VERSION ?"
    PHASE_DONE="phase1"
}

# ============================================================================
# Phase 2: 备份
# ============================================================================
phase2_backup() {
    section "Phase 2: 备份"

    BACKUP_DIR="$PROJECT_DIR/backup/upgrade-$RUN_ID"
    mkdir -p "$BACKUP_DIR"

    # 数据卷备份
    if [ "$SKIP_BACKUP" = "true" ]; then
        warn "已跳过数据备份（--no-backup）"
    else
        backup_data_volumes "$BACKUP_DIR" || die "数据备份失败"
    fi

    # 当前镜像打 rollback tag
    local cur_image; cur_image=$(container_get_image "$CONTAINER_NAME")
    image_tag "$cur_image" "${IMAGE_REPO}:${ROLLBACK_TAG}" || die "rollback tag 失败"

    # docker-compose 备份
    COMPOSE_BACKUP_FILE="$BACKUP_DIR/${COMPOSE_FILE_NAME}.bak"
    cp -p "$PROJECT_DIR/$COMPOSE_FILE_NAME" "$COMPOSE_BACKUP_FILE" || die "compose 备份失败"
    ok "compose 已备份: $COMPOSE_BACKUP_FILE"

    PHASE_DONE="phase2"
}

# ============================================================================
# Phase 3: 构建新镜像
# ============================================================================
phase3_build() {
    section "Phase 3: 构建新镜像 ${IMAGE_REPO}:${NEW_IMAGE_TAG}"

    cd "$PROJECT_DIR" || die "无法 cd 到 $PROJECT_DIR"

    local tgz_dir="$PROJECT_DIR/build/openclaw-tgz"
    local tgz_file="$tgz_dir/openclaw-${NEW_VERSION}.tgz"

    # 1. 如果 tgz 不存在，从 npm 下载
    if [ ! -f "$tgz_file" ]; then
        info "tgz 不存在，从 npm 下载 openclaw@${NEW_VERSION} ..."
        require_cmd npm
        mkdir -p "$tgz_dir"
        npm pack "openclaw@${NEW_VERSION}" \
            --registry https://registry.npmmirror.com \
            --pack-destination "$tgz_dir" \
            --fetch-retries 5 \
            --fetch-retry-mintimeout 20000 \
            --fetch-retry-maxtimeout 120000 \
            || die "npm pack 失败"
        local downloaded; downloaded=$(ls -1t "$tgz_dir"/openclaw-*.tgz 2>/dev/null | head -1)
        [ -n "$downloaded" ] || die "npm pack 未生成 tgz 文件"
        [ "$(basename "$downloaded")" != "openclaw-${NEW_VERSION}.tgz" ] && \
            mv "$downloaded" "$tgz_file"
        ok "npm pack 完成: $tgz_file ($(du -h "$tgz_file" | cut -f1))"
    else
        ok "tgz 包已就位: $tgz_file ($(du -h "$tgz_file" | cut -f1))"
    fi

    # 2. 验证 tgz 包完整性
    info "验证 tgz 包 ..."
    # 注意：不能用 grep -q，pipefail 下 tar 收到 SIGPIPE 会导致管道失败
    tar -tzf "$tgz_file" | grep 'package.json' > /dev/null || die "tgz 包无效：缺少 package.json"
    local pkg_version; pkg_version=$(tar -xzf "$tgz_file" -O package/package.json 2>/dev/null | \
        jq -r '.version // ""' 2>/dev/null)
    [ -n "$pkg_version" ] && [ "$pkg_version" != "$NEW_VERSION" ] && \
        warn "tgz 内 package.json 版本=$pkg_version，期望=$NEW_VERSION"
    ok "tgz 包验证通过"

    # 3. 构建（tgz 已在构建上下文 build/openclaw-tgz/ 中，Dockerfile 直接 COPY）
    info "执行 docker build ..."
    DOCKER_BUILDKIT=1 docker build \
        -f Dockerfile.v2 \
        -t "${IMAGE_REPO}:${NEW_IMAGE_TAG}" \
        --build-arg "OPENCLAW_VERSION=${NEW_VERSION}" \
        . 2>&1 | tee -a "$LOG_FILE" || {
            fail "docker build 失败，错误详情（最后 30 行）："
            tail -30 "$LOG_FILE" >&2
            die "docker build 失败"
        }

    # 4. 验证新镜像
    image_exists "${IMAGE_REPO}:${NEW_IMAGE_TAG}" || die "新镜像不存在（构建可能失败）"
    local new_id; new_id=$(image_get_id "${IMAGE_REPO}:${NEW_IMAGE_TAG}")
    ok "新镜像构建完成: ${IMAGE_REPO}:${NEW_IMAGE_TAG} ($new_id)"

    local img_oc_ver; img_oc_ver=$(docker run --rm --entrypoint openclaw "${IMAGE_REPO}:${NEW_IMAGE_TAG}" --version 2>&1 | head -1)
    info "新镜像内 OpenClaw 版本: $img_oc_ver"

    PHASE_DONE="phase3"
}

# ============================================================================
# pre-migration doctor：在启动新网关前用新镜像修复/校验配置与数据
# ============================================================================
# 动机（2026-08-01 beta.6 崩溃循环事故）：beta.6 将退休键
# agents.defaults.compaction.truncateAfterCompaction 列为启动期致命
# （exit 78 EX_CONFIG），而自动迁移只在 doctor --fix / 配置写入路径触发，
# 不在网关启动时跑。旧脚本无此预检 → 切换后网关崩溃循环、健康检查超时、
# 生产中断 ~50min。在「旧容器已停（state 锁空闲）、新容器未启动」的窗口
# 用新镜像跑 doctor --fix，可在切换前自动修复此类配置/schema 问题。
#
# 已实测（beta.6 镜像 faq-v2-openclaw:2026.06.20-r31）：
#   - config 干净（last-good 也干净）→ auto-restored from last-known-good，exit 0
#   - config 与 last-good 均含退休键 → 迁移路径 Removed retired ...，exit 0
#   - 合法配置幂等 no-op，不破坏其它 compaction 调优项
# 因此 doctor --fix 对该类故障是可靠硬门槛。
#
# 注：刻意不带 Explorer 脚本的 `compact` grep 校验——beta.1 上
# `noncanonical|unexpected trigger` 曾误报。切换后的 container_wait_healthy +
# 已修复的自动回退才是真正的兜底；doctor --fix 仅负责切换前修复配置/schema。
doctor_oneshot() {
    # 在一次性容器中对 openclaw-data 卷运行 `openclaw doctor "$@"`，返回其退出码。
    # --entrypoint openclaw：绕过 tini/entrypoint.sh，直接执行 openclaw CLI。
    # 镜像 USER=node(1000)，与数据卷属主一致，写回不会改变属主。
    docker run --rm \
        --entrypoint openclaw \
        -v "$PROJECT_DIR/openclaw-data:/home/node/.openclaw" \
        -e HOME=/home/node \
        -e OPENCLAW_CONFIG_DIR=/home/node/.openclaw \
        -e OPENCLAW_DATA_DIR=/home/node/.openclaw \
        -e OPENCLAW_WORKSPACE_DIR=/home/node/.openclaw/workspace \
        -e OPENCLAW_LOG_DIR=/home/node/.openclaw/logs \
        -e TZ=Asia/Shanghai \
        "${IMAGE_REPO}:${NEW_IMAGE_TAG}" \
        doctor "$@"
}

run_pre_migration_doctor() {
    if [ "$SKIP_DOCTOR" = "true" ]; then
        warn "已跳过 pre-migration doctor（--skip-doctor）。配置/schema 问题可能导致新网关启动失败。"
        return 0
    fi
    info "🏥 [pre-migration] 用新镜像 ${IMAGE_REPO}:${NEW_IMAGE_TAG} 运行 doctor --fix（gateway 已停，锁空闲）..."

    local fix_out="$LOG_DIR/pre-migration-doctor-$RUN_ID.log"
    local rc=0
    set +e
    doctor_oneshot --fix --non-interactive --yes > "$fix_out" 2>&1
    rc=$?
    set -e
    # 落日志 + 控制台回显（逐行前缀，便于在面板日志流中区分）
    sed 's/^/  | /' "$fix_out" 2>/dev/null || true
    if [ "$rc" -ne 0 ]; then
        fail "pre-migration doctor --fix 失败 (exit=$rc)，日志: $fix_out"
        die "数据/配置存在 doctor 无法修复的问题，已中止切换（自动回退将恢复旧版本）。可排查后重跑，或加 --skip-doctor 跳过（风险自负）。手动诊断: docker run --rm --entrypoint openclaw -v $PROJECT_DIR/openclaw-data:/home/node/.openclaw ${IMAGE_REPO}:${NEW_IMAGE_TAG} doctor --fix"
    fi
    ok "pre-migration doctor --fix 通过（配置/schema 已就绪）"
}

# ============================================================================
# Phase 4: 切换容器
# ============================================================================
phase4_switch() {
    section "Phase 4: 切换容器"

    compose_update_image_tag "$NEW_IMAGE_TAG" || die "compose 更新失败"

    # ── 停旧容器 → 预修 state DB（beta.2 agent_id 迁移排序 bug）──────────
    # 必须在旧容器停止（释放 state 锁 + 停用 managed_outgoing_image_records）
    # 且新容器启动前的窗口执行。
    info "停止旧容器以预修 state DB ..."
    # compose_run 本身不 tee（与 compose_up/down/recreate 不同），这里补 tee 落 LOG_FILE
    compose_run stop 2>&1 | tee -a "$LOG_FILE" || die "停止容器失败"

    # 【修复 2：PHASE_DONE 门槛 bug】容器一旦停止，切换即不可逆开始：此后任何
    # 失败（预修/doctor/recreate/健康检查）都必须触发自动回退。原脚本把
    # PHASE_DONE="phase4" 放在本阶段末尾，导致健康检查失败时 PHASE_DONE 仍为
    # phase3、cleanup 的 `grep -qE 'phase4|phase5'` 门槛不匹配、自动回退被静默
    # 跳过（2026-08-01 beta.6 事故，生产中断 ~50min）。故在停容器成功后立即置位。
    PHASE_DONE="phase4"

    pre_fix_state_db_schema "$PROJECT_DIR/openclaw-data/state/openclaw.sqlite" "$BACKUP_DIR"

    # 【修复 1：pre-migration doctor】切换前用新镜像跑 doctor --fix，修复配置/schema
    #（如 beta.6 退休键）。失败则 die → cleanup 见 PHASE_DONE=phase4 → 自动回退到
    # 旧镜像，服务不中断。
    run_pre_migration_doctor
    # ────────────────────────────────────────────────────────────────────

    info "force-recreate 容器..."
    compose_recreate || die "compose recreate 失败"

    container_wait_healthy "$CONTAINER_NAME" "$HEALTH_TIMEOUT" || die "容器未达到 healthy"

    # 【修复 C】容器已 healthy 运行新版本 → 不可逆点已过、服务已恢复。此后
    # （phase5 verify / phase6 收尾）的任何失败都不再是「容器起不来」，不应触发
    # 自动回退。故在此把 PHASE_DONE 推进到 phase5（cleanup 仅对 phase4 回退）。
    PHASE_DONE="phase5"
}

# ============================================================================
# Phase 5: 验证
# ============================================================================
phase5_verify() {
    if [ "$SKIP_VERIFY" = "true" ]; then
        warn "已跳过 verify（--skip-verify）"
        return 0
    fi

    section "Phase 5: 验证"

    local verify_log="$LOG_DIR/verify-$RUN_ID.log"
    if "$SCRIPT_DIR/faq-v2-verify.sh" 2>&1 | tee "$verify_log"; then
        ok "verify 通过"
    else
        local exit_code=$?
        case "$exit_code" in
            1) die "verify 失败（FAIL 项）：$verify_log" ;;
            2) warn "verify 有 WARN 但无 FAIL（可接受）" ;;
            *) die "verify 异常退出（code=$exit_code）" ;;
        esac
    fi

    PHASE_DONE="phase5"
}

# ============================================================================
# Phase 6: 收尾
# ============================================================================
phase6_finalize() {
    section "Phase 6: 收尾"

    # 新镜像打 latest/stable 标签
    image_tag "${IMAGE_REPO}:${NEW_IMAGE_TAG}" "${IMAGE_REPO}:latest" || warn "latest tag 失败"
    image_tag "${IMAGE_REPO}:${NEW_IMAGE_TAG}" "${IMAGE_REPO}:stable" || warn "stable tag 失败"

    # 同步构建默认值到 compose build.args 与 Dockerfile ARG（P0-1）
    # 防止日后手动 `docker compose build` / `docker build` 用陈旧版本号静默回退。
    # 两个函数内部 best-effort（失败只 warn+return 1），不阻断已成功的升级。
    compose_update_build_version "$NEW_VERSION" || warn "compose build.args 同步失败（不影响本次升级）"
    dockerfile_update_version "$NEW_VERSION" || warn "Dockerfile ARG 同步失败（不影响本次升级）"

    PHASE_DONE="phase6"
    ok "升级完成！"
}

# ============================================================================
# 主流程
# ============================================================================
main() {
    section "FAQ-V2 升级脚本启动 (RUN_ID=$RUN_ID)"
    info "目标版本: $NEW_VERSION"
    info "Dry-run: $DRY_RUN"
    info "日志文件: $LOG_FILE"

    phase1_preflight
    phase2_backup
    phase3_build
    phase4_switch
    phase5_verify
    phase6_finalize

    print_summary "升级摘要"
    info "新镜像: ${IMAGE_REPO}:${NEW_IMAGE_TAG}"
    info "回滚标签: ${IMAGE_REPO}:${ROLLBACK_TAG}"
    info "数据备份: $BACKUP_DIR"
    info ""
    info "如需回滚: $SCRIPT_DIR/faq-v2-rollback.sh ${ROLLBACK_TAG}"
}

main "$@"
