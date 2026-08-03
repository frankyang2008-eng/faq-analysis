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
    # 【修复 B：自动回滚自死锁】升级脚本 EXIT trap 内会同步调用回滚脚本，而父进程
    # （升级）全程持有本锁（fd 200）。回滚子进程若不跳过，会对同一锁文件二次
    # `flock -n` 失败、误报「另一个进程正在运行」而自杀（2026-08-02 beta.7 复盘：
    # 自动回滚因此从未真正生效）。父进程通过 FAQ_V2_LOCK_HELD=1 显式告知子进程
    # 「锁已由祖先持有」，跳过重复取锁。父进程存活期间互斥仍有效（锁随其 fd 200
    # 持有至进程退出）；人工独立运行（未设该变量）不受影响、照常取锁。
    if [ "${FAQ_V2_LOCK_HELD:-}" = "1" ]; then
        info "检测到 FAQ_V2_LOCK_HELD=1（父进程已持锁），跳过重复取锁"
        return 0
    fi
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

# ---------------------------------------------------------------------------
# pre_fix_state_db_schema <db_path> [backup_dir]
#
# 预修 OpenClaw state DB 中 managed_outgoing_image_records 缺 agent_id 列的
# 问题（2026.7.2-beta.2 迁移排序 bug）。幂等、按 DB 状态判定（非版本号）。
#
# 判定逻辑：
#   - 无 sqlite3 / DB 不存在          → warn 跳过（返回 0）
#   - 表不存在                        → info 跳过（返回 0，新库会由 schema 自建）
#   - 表已含 agent_id 列              → info 跳过（返回 0，已修复/上游已修复）
#   - 表缺列且 0 行                   → 备份后 DROP（schema 将重建为 STRICT+agent_id）
#   - 表缺列且有数据                  → 备份后 ALTER ADD COLUMN（保留数据）
#
# 调用时机：旧容器已停止、新容器未启动的升级窗口。
# 返回：0=成功或无需修；非 0=die 中止（备份/读写/DROP/ALTER 失败）。
# ---------------------------------------------------------------------------
pre_fix_state_db_schema() {
    local db="${1:-}"
    [ -n "$db" ] || die "pre-fix: 缺少 db_path 参数"
    local bak_dir
    if [ -n "${2:-}" ]; then
        bak_dir="$2"
    else
        bak_dir=$(dirname "$db") || die "pre-fix: dirname 失败 ($db)"
    fi
    local tbl="managed_outgoing_image_records"
    local col="agent_id"

    # 1. 前置条件：sqlite3 与 DB 文件
    if ! command -v sqlite3 >/dev/null 2>&1; then
        warn "pre-fix: 未找到 sqlite3，跳过 state DB 预修"
        return 0
    fi
    if [ ! -f "$db" ]; then
        info "pre-fix: state DB 不存在 ($db)，跳过"
        return 0
    fi

    # 2. 表是否存在（注意：local 与赋值分行写，避免 local 掩盖 sqlite3 的退出码）
    local tbl_exists
    tbl_exists=$(sqlite3 "$db" "SELECT count(*) FROM sqlite_master WHERE type='table' AND name='$tbl';") \
        || die "pre-fix: 读取 $tbl 失败 ($db)"
    [ "$tbl_exists" = "1" ] || { info "pre-fix: 表 $tbl 不存在，无需预修"; return 0; }

    # 3. 是否已含 agent_id 列
    local col_exists
    col_exists=$(sqlite3 "$db" "SELECT count(*) FROM pragma_table_info('$tbl') WHERE name='$col';") \
        || die "pre-fix: 读取 $tbl 列信息失败"
    [ "$col_exists" = "1" ] && { info "pre-fix: 表 $tbl 已含 $col 列，无需预修"; return 0; }

    # 4. 确认需要修：先备份 + 完整性检查
    warn "pre-fix: $tbl 缺 $col 列（beta.2 迁移排序 bug），执行预修..."
    local bak="$bak_dir/openclaw.sqlite.pre-fix"
    cp -a "$db" "$bak" || die "pre-fix: 备份 state DB 失败"
    # WAL/SHM 若存在一并备份（干净停止后通常没有）。-wal 含未 checkpoint 事务，
    # 备份失败仅 warn 不 die；-shm 是 WAL 索引（无数据），失败无害。
    if [ -f "${db}-wal" ]; then
        cp -a "${db}-wal" "${bak}-wal" 2>/dev/null || warn "pre-fix: -wal 备份失败（若未 checkpoint 可能丢最近事务）"
    fi
    if [ -f "${db}-shm" ]; then
        cp -a "${db}-shm" "${bak}-shm" 2>/dev/null || warn "pre-fix: -shm 备份失败（非阻塞）"
    fi
    ok "pre-fix: 已备份 -> $bak"

    # 4b. 完整性检查：库已损坏则不在坏页上 DROP/ALTER（已备份，中止）
    local integrity
    integrity=$(sqlite3 "$db" "PRAGMA integrity_check;") || die "pre-fix: integrity_check 执行失败"
    [ "$integrity" = "ok" ] || die "pre-fix: state DB 完整性检查未通过（${integrity}），已备份，中止预修"

    # 5. 空表 DROP / 有数据 ALTER
    #    只加 agent_id 是充分的：根因报告已确认 121 个索引里仅 agent_id 被引用；
    #    其余缺列（original_media_root/cleanup_pending）由迁移后续 ensureAdditiveStateColumns 补齐。
    #    注：count 与 DROP/ALTER 之间不应有其他进程写此库（升级窗口内无应用写入）。
    local rows
    rows=$(sqlite3 "$db" "SELECT count(*) FROM $tbl;") || die "pre-fix: 读取 $tbl 行数失败"
    if [ "$rows" = "0" ]; then
        sqlite3 "$db" "DROP TABLE IF EXISTS $tbl;" || die "pre-fix: DROP $tbl 失败"
        ok "pre-fix: 已 DROP 空表 ${tbl}（beta.2 schema 将重建为 STRICT + ${col}）"
    else
        sqlite3 "$db" "ALTER TABLE $tbl ADD COLUMN $col TEXT;" || die "pre-fix: ALTER $tbl 加 $col 失败"
        ok "pre-fix: 已为 $tbl 加 $col 列（保留 $rows 行）"
    fi
}
