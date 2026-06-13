#!/usr/bin/env bash
# =============================================================================
# 共享函数库 - faq-v2 upgrade/verify/rollback 三个脚本共用
#
# 用法（被其他脚本 source）：
#   source "$(dirname "$0")/lib/common.sh"
#
# 提供能力：
#   - 彩色日志（info/ok/warn/fail/die）+ 同步写入 LOG_FILE
#   - 文件锁（acquire_lock，防并发执行）
#   - 工具检测（require_cmd）
#   - 交互确认（confirm_or_exit，支持 --yes 跳过）
#   - 通用变量（PROJECT_DIR / CONTAINER_NAME / IMAGE_REPO 等）
# =============================================================================

# ============================================================================
# 颜色（仅在 stdout 是 TTY 时启用）
# ============================================================================
if [ -t 1 ]; then
    RED='\033[0;31m'; GREEN='\033[0;32m'; YELLOW='\033[1;33m'
    BLUE='\033[0;34m'; CYAN='\033[0;36m'; NC='\033[0m'
else
    RED=''; GREEN=''; YELLOW=''; BLUE=''; CYAN=''; NC=''
fi

# ============================================================================
# 通用变量（可由调用方提前覆盖）
# ============================================================================
RUN_ID="${RUN_ID:-$(date +%Y%m%d-%H%M%S)-$$}"
PROJECT_DIR="${PROJECT_DIR:-/usrdata/faq-v2}"
CONTAINER_NAME="${CONTAINER_NAME:-FAQ-V2}"
IMAGE_REPO="${IMAGE_REPO:-faq-v2-openclaw}"
COMPOSE_FILE_NAME="${COMPOSE_FILE_NAME:-docker-compose.v2.yml}"
ENV_FILE_NAME="${ENV_FILE_NAME:-.env.v2}"
LOG_DIR="${LOG_DIR:-$PROJECT_DIR/logs}"
LOG_FILE="${LOG_FILE:-$LOG_DIR/script-$RUN_ID.log}"

# 必须在 source 后保证日志目录存在（避免日志函数写入失败）
mkdir -p "$LOG_DIR" 2>/dev/null || true

# ============================================================================
# 日志函数
# 设计：彩色输出到 stdout/stderr，纯文本（含时间戳）追加到 LOG_FILE
# ============================================================================
_log_to_file() {
    [ -n "${LOG_FILE:-}" ] && [ -w "$(dirname "$LOG_FILE")" ] && \
        printf '[%-5s] %s %s\n' "$1" "$(date -Iseconds)" "$2" >> "$LOG_FILE" 2>/dev/null || true
}

info() { printf '%bℹ️  %s%b\n' "$CYAN" "$*" "$NC"; _log_to_file "INFO" "$*"; }
ok()   { printf '%b✅ %s%b\n' "$GREEN" "$*" "$NC"; _log_to_file "OK" "$*"; }
warn() { printf '%b⚠️  %s%b\n' "$YELLOW" "$*" "$NC"; _log_to_file "WARN" "$*"; }
fail() { printf '%b❌ %s%b\n' "$RED" "$*" "$NC" >&2; _log_to_file "FAIL" "$*"; }
die()  { fail "$*"; exit 1; }

# 二级标题（用于章节分隔）
section() {
    printf '\n%b━━━ %s ━━━%b\n' "$BLUE" "$*" "$NC"
    _log_to_file "SECT" "===== $* ====="
}

# ============================================================================
# 工具检测
# ============================================================================
require_cmd() {
    local missing=()
    for cmd in "$@"; do
        command -v "$cmd" >/dev/null 2>&1 || missing+=("$cmd")
    done
    if [ ${#missing[@]} -gt 0 ]; then
        die "缺少必备工具: ${missing[*]}（请先安装）"
    fi
}

# ============================================================================
# 文件锁（防止并发执行）
# 用法：acquire_lock "/usrdata/faq-v2/.upgrade.lock"
# ============================================================================
acquire_lock() {
    local lock_file="${1:-$PROJECT_DIR/.faq-v2-script.lock}"
    # 用 fd 200 持有锁，脚本退出时自动释放
    exec 200>"$lock_file"
    if ! flock -n 200; then
        die "另一个升级/回滚进程正在运行 (lock=$lock_file)，请稍后再试或手动清理 $lock_file"
    fi
    info "已获取文件锁: $lock_file"
}

# ============================================================================
# 交互确认（支持 --yes 跳过）
# 用法：
#   confirm_or_exit "确认升级到 2026.6.6 ?"
# 全局变量：ASSUME_YES (true/false)
# ============================================================================
confirm_or_exit() {
    local prompt="${1:-确认继续？}"
    if [ "${ASSUME_YES:-false}" = "true" ]; then
        info "$prompt → yes (--yes)"
        return 0
    fi
    # 不在 TTY 时（CI 环境）拒绝继续
    if [ ! -t 0 ]; then
        die "非 TTY 环境且未指定 --yes，拒绝继续"
    fi
    local ans
    read -r -p "$(printf '%b%s [y/N] %b' "$YELLOW" "$prompt" "$NC")" ans
    case "${ans,,}" in
        y|yes) return 0 ;;
        *) info "用户取消"; exit 0 ;;
    esac
}

# ============================================================================
# 通用错误处理：脚本异常退出时输出栈
# 调用方在 set -Eeuo pipefail 后可设：trap 'on_error $? $LINENO' ERR
# ============================================================================
on_error() {
    local exit_code="$1"
    local line_no="${2:-unknown}"
    fail "脚本失败：line=$line_no exit_code=$exit_code RUN_ID=$RUN_ID"
    fail "完整日志: $LOG_FILE"
}

# ============================================================================
# 输出运行摘要（脚本结尾用）
# ============================================================================
print_summary() {
    local title="${1:-执行摘要}"
    section "$title"
    info "RUN_ID: $RUN_ID"
    info "日志文件: $LOG_FILE"
    info "结束时间: $(date -Iseconds)"
}
