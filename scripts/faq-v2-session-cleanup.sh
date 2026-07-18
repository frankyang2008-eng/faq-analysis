#!/usr/bin/env bash
# faq-v2-session-cleanup.sh - 清理 sessions.json 中缺 sessionId 的孤儿 entry
#
# 根因: Memory Dreaming Promotion(已废弃特性) 遗留 cron session 缺 sessionId,
#   导致每次 Gateway 启动时 session SQLite migration 记录 entry_invalid failure
#   (非致命,44/44 session 仍导入成功,但每次启动产生 failure 记录污染日志).
#
# 前置: 必须先停止 FAQ-V2 容器
#   (Gateway 持有 sessions.json 文件锁,运行时修改会被 Gateway 回写覆盖)
#
# 用法:
#   ./faq-v2-session-cleanup.sh            # DRY-RUN (只检测,不改文件)
#   ./faq-v2-session-cleanup.sh --apply    # 实际清理 (备份后删除孤儿 entry + failure 记录)
#
# 流程: 停容器 -> 本脚本 --apply -> 启容器 -> 查 gateway.log 确认无新 failure
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
PROJECT_DIR="${PROJECT_DIR:-$(cd "$SCRIPT_DIR/.." && pwd)}"
# shellcheck source=lib/common.sh
source "$SCRIPT_DIR/lib/common.sh"

APPLY=false
[ "${1:-}" = "--apply" ] && APPLY=true

CONTAINER_NAME="${CONTAINER_NAME:-FAQ-V2}"
AGENTS_DIR="$PROJECT_DIR/openclaw-data/agents"
MIG_DIR="$PROJECT_DIR/openclaw-data/session-sqlite-migration-runs"

section "FAQ-V2 Session 孤儿 entry 清理 ($([ "$APPLY" = true ] && echo "APPLY" || echo "DRY-RUN"))"

# --- 1. 前置检查 ---
if docker ps --format "{{.Names}}" 2>/dev/null | grep -qx "$CONTAINER_NAME"; then
    fail "容器 ${CONTAINER_NAME} 正在运行 - 请先停止:"
    fail "  docker stop ${CONTAINER_NAME}"
    fail "(Gateway 持有 sessions.json 锁, 运行时修改会被回写覆盖)"
    exit 1
fi
ok "容器 ${CONTAINER_NAME} 未运行"

[ -d "$AGENTS_DIR" ] || { fail "agents 目录不存在: ${AGENTS_DIR}"; exit 1; }
command -v jq >/dev/null 2>&1 || { fail "缺少 jq"; exit 1; }
command -v docker >/dev/null 2>&1 || warn "docker 命令不可用 (跳过容器状态检查已通过)"

# --- 2. 扫描所有 sessions.json, 找缺 sessionId 的孤儿 entry ---
info "扫描 ${AGENTS_DIR} 下的 sessions.json ..."
CLEANUP_FILES=()
TOTAL_INVALID=0

while IFS= read -r sf; do
    [ -f "$sf" ] || continue
    # 检测 invalid entry (dict 格式: value 缺 sessionId/session_id/id)
    hits=$(jq -r '
        if type=="object" then
            to_entries[] | select((.value.sessionId // .value.session_id // .value.id // "") == "") | .key
        else empty end
    ' "$sf" 2>/dev/null) || continue
    if [ -n "$hits" ]; then
        n=$(printf '%s\n' "$hits" | grep -c .)
        TOTAL_INVALID=$((TOTAL_INVALID + n))
        agent_name=$(basename "$(dirname "$(dirname "$sf")")")
        warn "${agent_name}/sessions.json: ${n} 条缺 sessionId 的孤儿 entry:"
        printf '%s\n' "$hits" | while IFS= read -r h; do warn "  - ${h}"; done
        CLEANUP_FILES+=("$sf")
    fi
done < <(find "$AGENTS_DIR" -path "*/sessions/sessions.json" 2>/dev/null)

# --- 3. failure 记录检查 ---
FAIL_COUNT=0
if [ -d "$MIG_DIR" ]; then
    FAIL_COUNT=$(find "$MIG_DIR" -name "*.failure.json" 2>/dev/null | grep -c . || true)
    [ "$FAIL_COUNT" -gt 0 ] && warn "存在 ${FAIL_COUNT} 个历史 migration failure 记录 (${MIG_DIR})"
fi

# --- 4. 汇总 ---
if [ "$TOTAL_INVALID" -eq 0 ] && [ "$FAIL_COUNT" -eq 0 ]; then
    ok "未检测到孤儿 entry 或 failure 记录, 无需清理"
    exit 0
fi
info "待清理: ${TOTAL_INVALID} 条孤儿 entry, ${FAIL_COUNT} 个 failure 记录"

# --- 5. DRY-RUN 退出 ---
if [ "$APPLY" = false ]; then
    section "DRY-RUN 完成 (未修改任何文件)"
    info "确认无误后执行: $0 --apply"
    exit 0
fi

# --- 6. APPLY: 备份 + 清理 ---
BACKUP_DIR="$PROJECT_DIR/openclaw-data/.cleanup-backup-$(date +%Y%m%d-%H%M%S)"
mkdir -p "$BACKUP_DIR"
ok "备份目录: ${BACKUP_DIR}"

# 6a. 清理 sessions.json (备份 -> jq 过滤 -> 验证 -> 覆盖)
if [ "${#CLEANUP_FILES[@]}" -gt 0 ]; then
    for sf in "${CLEANUP_FILES[@]}"; do
        # 备份文件名: 路径转下划线
        bak_name=$(echo "$sf" | sed "s|${PROJECT_DIR}/||" | tr "/" "_")
        cp -a "$sf" "${BACKUP_DIR}/${bak_name}.bak"

        before=$(jq "length" "$sf")
        # 过滤: 保留有 sessionId/session_id/id 的 entry
        jq 'if type=="object" then
            to_entries | map(select((.value.sessionId // .value.session_id // .value.id // "") != "")) | from_entries
        else . end' "$sf" > "$sf.tmp"

        if jq empty "$sf.tmp" 2>/dev/null; then
            after=$(jq "length" "$sf.tmp")
            mv "$sf.tmp" "$sf"
            agent_name=$(basename "$(dirname "$(dirname "$sf")")")
            ok "${agent_name}/sessions.json: ${before} -> ${after} (删除 $((before - after)) 条孤儿 entry)"
        else
            fail "jq 过滤后 JSON 无效, 跳过 (保留原文件): ${sf}"
            rm -f "$sf.tmp"
        fi
    done
fi

# 6b. 清理 failure 记录 (备份后删除)
if [ "$FAIL_COUNT" -gt 0 ]; then
    mkdir -p "${BACKUP_DIR}/failure-records"
    find "$MIG_DIR" -name "*.failure.json" -exec cp -a {} "${BACKUP_DIR}/failure-records/" \;
    find "$MIG_DIR" -name "*.failure.json" -delete
    ok "已清理 ${FAIL_COUNT} 个 failure 记录 (备份在 ${BACKUP_DIR}/failure-records/)"
fi

# --- 7. 清理后验证 ---
section "清理完成"
info "备份: ${BACKUP_DIR}"
info ""
info "下一步: 启动容器并验证 gateway.log 无新 migration failure:"
info "  docker start ${CONTAINER_NAME}"
info "  sleep 10 && docker logs ${CONTAINER_NAME} 2>&1 | grep -iE 'entry_invalid|migration.*failure' || echo 'OK: 无 failure'"
info ""
info "如需回滚: docker stop ${CONTAINER_NAME} && cp -a ${BACKUP_DIR}/*.bak <原路径> && docker start ${CONTAINER_NAME}"
