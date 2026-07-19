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
#   --no-auto-rollback      验证失败时不自动回退
#   --image-tag TAG         自定义新镜像 tag（默认: 自动递增 r<n+1>）
#   --health-timeout SEC    健康检查超时（默认 90）
#   -h, --help              显示帮助
#
# 流程: 6 阶段
#   Phase 1: 预检（锁/工具/版本/磁盘/容器健康）
#   Phase 2: 备份（数据卷 + 镜像 tag + compose）
#   Phase 3: 构建（新镜像）
#   Phase 4: 切换（compose recreate）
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
            if echo "${PHASE_DONE:-}" | grep -qE 'phase4|phase5'; then
                warn "尝试自动回退到 $ROLLBACK_TAG ..."
                "$SCRIPT_DIR/faq-v2-rollback.sh" "$ROLLBACK_TAG" --yes 2>&1 | tee -a "$LOG_FILE" || \
                    fail "自动回退失败！需人工介入：$SCRIPT_DIR/faq-v2-rollback.sh"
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
    pre_fix_state_db_schema "$PROJECT_DIR/openclaw-data/state/openclaw.sqlite" "$BACKUP_DIR"
    # ────────────────────────────────────────────────────────────────────

    info "force-recreate 容器..."
    compose_recreate || die "compose recreate 失败"

    container_wait_healthy "$CONTAINER_NAME" "$HEALTH_TIMEOUT" || die "容器未达到 healthy"

    PHASE_DONE="phase4"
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
