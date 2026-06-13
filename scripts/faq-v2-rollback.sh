#!/usr/bin/env bash
# =============================================================================
# FAQ-V2 回滚脚本
#
# 用法:
#   ./faq-v2-rollback.sh [TARGET_TAG] [OPTIONS]
#
# 示例:
#   ./faq-v2-rollback.sh                       # 列出可用 rollback 标签
#   ./faq-v2-rollback.sh rollback-r3           # 回滚到 r3
#   ./faq-v2-rollback.sh rollback-r3 --yes
#   ./faq-v2-rollback.sh rollback-r3 --restore-data upgrade-20260613-103000
#
# 选项:
#   --yes                    非交互模式
#   --restore-data BACKUP    同时恢复数据卷（指定 backup 目录名）
#   --skip-verify            跳过回滚后 verify
#   --health-timeout SEC     健康检查超时（默认 90）
#   -h, --help               显示帮助
# =============================================================================

set -Eeuo pipefail

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
source "$SCRIPT_DIR/lib/common.sh"
source "$SCRIPT_DIR/lib/docker-helpers.sh"

# ---- 默认值 ----
ASSUME_YES=false
TARGET_TAG=""
RESTORE_DATA=""
SKIP_VERIFY=false
HEALTH_TIMEOUT=90

usage() {
    cat <<'EOF'
用法: ./faq-v2-rollback.sh [TARGET_TAG] [OPTIONS]

参数:
  TARGET_TAG               回滚目标镜像 tag（如 rollback-r3）
                           不传则列出可用标签

选项:
  --yes                    非交互模式
  --restore-data BACKUP    同时恢复指定的备份数据卷（如 upgrade-20260613-103000）
  --skip-verify            跳过回滚后 verify
  --health-timeout SEC     健康检查超时（默认 90s）
  -h, --help               显示帮助

退出码: 0=成功, 1=失败
EOF
}

# ---- 参数解析 ----
while [ $# -gt 0 ]; do
    case "$1" in
        --yes) ASSUME_YES=true; shift ;;
        --restore-data) RESTORE_DATA="$2"; shift 2 ;;
        --skip-verify) SKIP_VERIFY=true; shift ;;
        --health-timeout) HEALTH_TIMEOUT="$2"; shift 2 ;;
        -h|--help) usage; exit 0 ;;
        -*) die "未知选项: $1" ;;
        *) [ -z "$TARGET_TAG" ] && TARGET_TAG="$1" || die "多余参数: $1"; shift ;;
    esac
done

# ============================================================================
# 列出可用回滚标签
# ============================================================================
list_rollback_tags() {
    section "可用的回滚标签"
    docker images "$IMAGE_REPO" --format '{{.Tag}}\t{{.ID}}\t{{.CreatedSince}}' 2>/dev/null \
        | grep -E '^(rollback-|2026)' \
        | sort -r \
        | awk -F'\t' 'BEGIN{printf "  %-25s %-15s %-15s\n","TAG","IMAGE_ID","CREATED"}
                      {printf "  %-25s %-15s %-15s\n",$1,$2,$3}'

    info ""
    info "可用的备份数据快照:"
    if [ -d "$PROJECT_DIR/backup" ]; then
        ls -1 "$PROJECT_DIR/backup" 2>/dev/null | grep -E '^upgrade-' | sort -r | head -10 | sed 's/^/  /'
    else
        info "  无备份目录"
    fi
}

# ============================================================================
# 主流程
# ============================================================================
main() {
    require_cmd docker jq tar flock

    # 不传 TARGET_TAG 则只列表
    if [ -z "$TARGET_TAG" ]; then
        list_rollback_tags
        info ""
        info "使用方法: $0 <TAG>（如 $0 rollback-r3）"
        exit 0
    fi

    section "FAQ-V2 回滚脚本启动 (RUN_ID=$RUN_ID)"
    info "目标镜像: ${IMAGE_REPO}:${TARGET_TAG}"
    info "数据恢复: ${RESTORE_DATA:-无（仅回滚镜像）}"

    # 文件锁
    acquire_lock "$PROJECT_DIR/.faq-v2-upgrade.lock"

    # 验证目标镜像存在
    if ! image_exists "${IMAGE_REPO}:${TARGET_TAG}"; then
        fail "目标镜像不存在: ${IMAGE_REPO}:${TARGET_TAG}"
        list_rollback_tags
        exit 1
    fi

    # 验证备份目录（如果指定）
    if [ -n "$RESTORE_DATA" ]; then
        local backup_path="$PROJECT_DIR/backup/$RESTORE_DATA"
        [ -d "$backup_path" ] || die "备份目录不存在: $backup_path"
    fi

    # 显示 diff
    local cur_image; cur_image=$(container_get_image "$CONTAINER_NAME")
    info "当前镜像: $cur_image"
    info "回滚到:   ${IMAGE_REPO}:${TARGET_TAG}"

    # 当前 OpenClaw 版本
    if container_is_running "$CONTAINER_NAME"; then
        local cur_oc_ver; cur_oc_ver=$(docker exec "$CONTAINER_NAME" openclaw --version 2>&1 | head -1)
        info "当前 OpenClaw: $cur_oc_ver"
    fi

    # 目标镜像的 OpenClaw 版本
    local target_oc_ver; target_oc_ver=$(docker run --rm --entrypoint openclaw "${IMAGE_REPO}:${TARGET_TAG}" --version 2>&1 | head -1)
    info "目标 OpenClaw: $target_oc_ver"

    confirm_or_exit "确认回滚？此操作会停止当前容器并重建"

    # 回滚前再保险：当前状态打个 emergency tag
    if container_is_running "$CONTAINER_NAME"; then
        local emergency_tag="emergency-pre-rollback-$RUN_ID"
        image_tag "$cur_image" "${IMAGE_REPO}:${emergency_tag}" \
            && info "应急 tag: ${IMAGE_REPO}:${emergency_tag}"
    fi

    # 备份 compose 文件
    local compose_backup="$PROJECT_DIR/backup/${COMPOSE_FILE_NAME}.bak-rollback-$RUN_ID"
    mkdir -p "$(dirname "$compose_backup")"
    cp -p "$PROJECT_DIR/$COMPOSE_FILE_NAME" "$compose_backup" || warn "compose 备份失败"

    # 1. 修改 compose image tag
    compose_update_image_tag "$TARGET_TAG"

    # 2. 数据恢复（如果指定）
    if [ -n "$RESTORE_DATA" ]; then
        info "停止容器准备恢复数据..."
        compose_down || warn "compose down 失败（继续）"

        restore_data_volumes "$PROJECT_DIR/backup/$RESTORE_DATA" || die "数据恢复失败"
    fi

    # 3. 重启
    if [ -n "$RESTORE_DATA" ]; then
        compose_up || die "compose up 失败"
    else
        compose_recreate || die "compose recreate 失败"
    fi

    # 4. 等待 healthy
    container_wait_healthy "$CONTAINER_NAME" "$HEALTH_TIMEOUT" || die "回滚后未达到 healthy"

    # 5. 验证
    if [ "$SKIP_VERIFY" != "true" ]; then
        section "回滚验证"
        if "$SCRIPT_DIR/faq-v2-verify.sh"; then
            ok "verify 通过"
        else
            local code=$?
            [ "$code" -eq 2 ] && warn "verify 有 WARN（可接受）" || die "verify 失败（code=$code）"
        fi
    fi

    print_summary "回滚摘要"
    info "现镜像: ${IMAGE_REPO}:${TARGET_TAG}"
    info "应急 tag: ${IMAGE_REPO}:emergency-pre-rollback-$RUN_ID"
    info "compose 备份: $compose_backup"
    [ -n "$RESTORE_DATA" ] && info "数据已从 $RESTORE_DATA 恢复"
}

main "$@"
