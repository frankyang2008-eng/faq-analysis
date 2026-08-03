#!/usr/bin/env bash
# =============================================================================
# FAQ-V2 完整性验证脚本
# 用法:
#   ./faq-v2-verify.sh [OPTIONS]
#
# 选项:
#   --json FILE          导出结构化结果到 FILE
#   --quiet              静默模式（仅退出码反映结果）
#   --skip-perf          跳过性能基准测试
#   --container NAME     指定容器名（默认 FAQ-V2）
#
# 退出码:
#   0   全部 PASS
#   1   存在 FAIL
#   2   存在 WARN（无 FAIL）
#
# 验证维度（11 维度，35+ 检查项）：
#   1. 容器基础状态
#   2. 网络与端口
#   3. OpenClaw 二进制与运行时文件
#   4. FAQ-V2 应用 API
#   5. OpenClaw Gateway API
#   6. agent 配置
#   7. 配置文件完整性
#   8. 数据卷归属与可写性
#   9. 关键配置文件（SKILL.md / AGENTS.md）
#   10. 磁盘空间
#   11. 性能基准
# =============================================================================

set -Eeuo pipefail

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
source "$SCRIPT_DIR/lib/common.sh"
source "$SCRIPT_DIR/lib/docker-helpers.sh"

# ---- CLI 选项默认值 ----
JSON_OUT=""
QUIET=false
SKIP_PERF=false
ASSUME_YES=false

usage() {
    cat <<'EOF'
用法: ./faq-v2-verify.sh [OPTIONS]

选项:
  --json FILE          导出结果到 JSON 文件
  --quiet              静默模式（仅退出码）
  --skip-perf          跳过性能基准测试
  --container NAME     指定容器名（默认 FAQ-V2）
  -h, --help           显示帮助

退出码: 0=全 PASS, 1=有 FAIL, 2=有 WARN 无 FAIL
EOF
}

# ---- 参数解析 ----
while [ $# -gt 0 ]; do
    case "$1" in
        --json)       JSON_OUT="$2"; shift 2 ;;
        --quiet)      QUIET=true; shift ;;
        --skip-perf)  SKIP_PERF=true; shift ;;
        --container)  CONTAINER_NAME="$2"; shift 2 ;;
        --yes)        ASSUME_YES=true; shift ;;
        -h|--help)    usage; exit 0 ;;
        *) die "未知参数: $1（用 --help 查看用法）" ;;
    esac
done

# ============================================================================
# 全局计数与结果累积
# ============================================================================
PASS=0; FAIL=0; WARN=0
declare -a CHECKS=()  # 用于 JSON 导出

check_pass() {
    PASS=$((PASS+1))
    [ "$QUIET" = "true" ] || printf '  %b✅ PASS%b %s\n' "$GREEN" "$NC" "$1"
    CHECKS+=("$(printf '{"status":"PASS","name":%s}' "$(printf '%s' "$1" | jq -Rsa .)")")
}
check_fail() {
    FAIL=$((FAIL+1))
    [ "$QUIET" = "true" ] || printf '  %b❌ FAIL%b %s\n' "$RED" "$NC" "$1"
    CHECKS+=("$(printf '{"status":"FAIL","name":%s}' "$(printf '%s' "$1" | jq -Rsa .)")")
}
check_warn() {
    WARN=$((WARN+1))
    [ "$QUIET" = "true" ] || printf '  %b⚠️  WARN%b %s\n' "$YELLOW" "$NC" "$1"
    CHECKS+=("$(printf '{"status":"WARN","name":%s}' "$(printf '%s' "$1" | jq -Rsa .)")")
}

print_header() {
    [ "$QUIET" = "true" ] && return 0
    printf '%b═══════════════════════════════════════════════════%b\n' "$BLUE" "$NC"
    printf '%b  FAQ-V2 完整性验证报告%b\n' "$BLUE" "$NC"
    printf '%b  时间: %s%b\n' "$BLUE" "$(date '+%Y-%m-%d %H:%M:%S')" "$NC"
    printf '%b  容器: %s%b\n' "$BLUE" "$CONTAINER_NAME" "$NC"
    printf '%b═══════════════════════════════════════════════════%b\n' "$BLUE" "$NC"
}

print_section() {
    [ "$QUIET" = "true" ] || printf '\n%b━━━ %s ━━━%b\n' "$CYAN" "$1" "$NC"
}

# ============================================================================
# 维度 1: 容器基础状态
# ============================================================================
verify_container() {
    print_section "1. 容器基础状态"

    if container_is_running "$CONTAINER_NAME"; then
        check_pass "容器 $CONTAINER_NAME 运行中"
    else
        check_fail "容器 $CONTAINER_NAME 未运行（后续检查跳过）"
        return 1
    fi

    local health; health=$(container_get_health "$CONTAINER_NAME")
    case "$health" in
        healthy)  check_pass "健康检查: $health" ;;
        starting) check_warn "健康检查: $health（启动中）" ;;
        *)        check_fail "健康检查: $health" ;;
    esac

    local image; image=$(container_get_image "$CONTAINER_NAME")
    if [[ "$image" == ${IMAGE_REPO}:* ]]; then
        check_pass "运行镜像: $image"
    else
        check_warn "运行镜像非预期 repo: $image"
    fi

    local uptime; uptime=$(container_get_uptime_seconds "$CONTAINER_NAME") || uptime=0
    if [ "$uptime" -gt 60 ]; then
        check_pass "容器运行时长: ${uptime}s"
    else
        check_warn "容器运行时长仅 ${uptime}s（可能刚启动）"
    fi

    local restart; restart=$(docker inspect --format='{{.HostConfig.RestartPolicy.Name}}' "$CONTAINER_NAME" 2>/dev/null || echo "")
    case "$restart" in
        unless-stopped|always) check_pass "重启策略: $restart" ;;
        *) check_warn "重启策略: $restart（建议 unless-stopped）" ;;
    esac
}

# ============================================================================
# 维度 2: 网络与端口
# ============================================================================
verify_network() {
    print_section "2. 网络与端口"

    # 容器内监听
    if docker exec "$CONTAINER_NAME" sh -c 'curl -sf -o /dev/null --max-time 3 http://127.0.0.1:33991/api/health' 2>/dev/null; then
        check_pass "容器内 33991 端口可访问"
    else
        check_fail "容器内 33991 端口不可访问"
    fi

    if docker exec "$CONTAINER_NAME" sh -c 'curl -sf -o /dev/null --max-time 3 http://127.0.0.1:18789/healthz' 2>/dev/null; then
        check_pass "容器内 18789 端口可访问"
    else
        check_fail "容器内 18789 端口不可访问"
    fi

    # 宿主机端口映射
    if curl -sf -o /dev/null --max-time 3 http://127.0.0.1:33991/api/health 2>/dev/null; then
        check_pass "宿主机 33991 端口映射正常"
    else
        check_warn "宿主机 33991 不通（可能仅本机访问）"
    fi

    if curl -sf -o /dev/null --max-time 3 http://127.0.0.1:38789/healthz 2>/dev/null; then
        check_pass "宿主机 38789 端口映射正常"
    else
        check_warn "宿主机 38789 不通"
    fi

    # 网络归属（从 compose 文件动态读取，避免硬编码）
    # 容器可能连接多个网络（如 faq-v2-net + app-network），用空格分隔
    local net; net=$(docker inspect "$CONTAINER_NAME" --format='{{range $k,$v := .NetworkSettings.Networks}}{{$k}} {{end}}' 2>/dev/null | sed 's/ $//')
    local compose_net; compose_net=$(sed -n '/^networks:/,/^$/s/.*name: *//p' "$PROJECT_DIR/$COMPOSE_FILE_NAME" 2>/dev/null | head -1 | tr -d ' ' || echo "")
    if [ -n "$compose_net" ] && echo "$net" | grep -qF "$compose_net"; then
        check_pass "容器网络: $net（包含 compose 期望: $compose_net）"
    elif [ -n "$net" ]; then
        check_warn "容器网络: $net（compose 期望: ${compose_net:-未指定}）"
    else
        check_warn "无法获取容器网络"
    fi
}

# ============================================================================
# 维度 3: OpenClaw 二进制与运行时文件
# ============================================================================
verify_openclaw_files() {
    print_section "3. OpenClaw 二进制与运行时文件"

    # 关键文件存在性（防 P1/P2 回退）
    local files_to_check=(
        "/opt/openclaw/openclaw.mjs"
        "/opt/openclaw/dist"
        "/opt/openclaw/src/agents/templates/HEARTBEAT.md"  # P1
        "/opt/openclaw/node_modules/.bin/openclaw"          # P2
        "/usr/local/bin/openclaw"
    )
    for f in "${files_to_check[@]}"; do
        if docker exec "$CONTAINER_NAME" sh -c "[ -e '$f' ]" 2>/dev/null; then
            check_pass "文件存在: $f"
        else
            check_fail "文件缺失: $f"
        fi
    done

    # OpenClaw 可执行
    local oc_ver
    if oc_ver=$(docker exec "$CONTAINER_NAME" openclaw --version 2>&1 | head -1); then
        check_pass "openclaw CLI 可执行: $oc_ver"
    else
        check_fail "openclaw CLI 不可执行"
    fi
}

# ============================================================================
# 维度 4: FAQ-V2 应用 API
# ============================================================================
verify_faq_app() {
    print_section "4. FAQ-V2 应用 API"

    local resp
    if resp=$(docker exec "$CONTAINER_NAME" curl -sf --max-time 5 http://127.0.0.1:33991/api/health 2>/dev/null); then
        if echo "$resp" | grep -q '"status":"ok"'; then
            check_pass "/api/health 返回 ok"
        else
            check_warn "/api/health 返回非预期: $resp"
        fi
    else
        check_fail "/api/health 请求失败"
    fi

    # API key 拒绝错误 key
    local code_invalid; code_invalid=$(docker exec "$CONTAINER_NAME" curl -s -o /dev/null -w '%{http_code}' \
        --max-time 5 -X POST http://127.0.0.1:33991/api/auth \
        -H 'Content-Type: application/json' \
        -d '{"apiKey":"definitely-wrong-key"}' 2>/dev/null || echo "000")
    if [ "$code_invalid" = "401" ]; then
        check_pass "错误 API key 被拒（HTTP 401）"
    else
        check_warn "错误 API key 应返回 401，实际: $code_invalid"
    fi
}

# ============================================================================
# 维度 5: OpenClaw Gateway API
# ============================================================================
verify_gateway() {
    print_section "5. OpenClaw Gateway API"

    local resp
    if resp=$(docker exec "$CONTAINER_NAME" curl -sf --max-time 5 http://127.0.0.1:18789/healthz 2>/dev/null); then
        if echo "$resp" | grep -q '"status":"live"'; then
            check_pass "/healthz 返回 live"
        else
            check_warn "/healthz 返回非 live: $resp"
        fi
    else
        check_fail "/healthz 请求失败"
    fi

    # 验证 allowedOrigins 已配置（防 r4 回退）
    local origins
    if origins=$(docker exec "$CONTAINER_NAME" openclaw config get gateway.controlUi.allowedOrigins 2>&1); then
        if echo "$origins" | grep -q "127.0.0.1:38789"; then
            check_pass "gateway.controlUi.allowedOrigins 包含 SSH 隧道地址"
        else
            check_fail "gateway.controlUi.allowedOrigins 未包含 127.0.0.1:38789"
        fi
    else
        check_fail "无法读取 gateway.controlUi.allowedOrigins"
    fi
}

# ============================================================================
# 维度 6: agent 配置
# ============================================================================
verify_agents() {
    print_section "6. agent 配置"

    local list
    if list=$(docker exec "$CONTAINER_NAME" openclaw agents list 2>&1); then
        if echo "$list" | grep -q "faq-analysis-v2"; then
            check_pass "agent faq-analysis-v2 存在"
        else
            check_fail "agent faq-analysis-v2 不存在"
        fi

        if echo "$list" | grep -E '\(default\)' | grep -q "faq-analysis-v2"; then
            check_pass "默认 agent = faq-analysis-v2"
        else
            check_warn "默认 agent 不是 faq-analysis-v2"
        fi

        local count; count=$(echo "$list" | grep -cE '^- ' || echo 0)
        if [ "$count" -eq 1 ]; then
            check_pass "agent 总数: $count（仅 faq-analysis-v2，符合预期）"
        else
            check_warn "agent 总数: $count（预期仅 1 个）"
        fi
    else
        check_fail "openclaw agents list 失败"
    fi

    # 检查 agent 目录存在
    if docker exec "$CONTAINER_NAME" sh -c '[ -d /home/node/.openclaw/agents/faq-analysis-v2/agent ]' 2>/dev/null; then
        check_pass "agent 目录存在: ~/.openclaw/agents/faq-analysis-v2/agent"
    else
        check_fail "agent 目录缺失"
    fi
}

# ============================================================================
# 维度 7: 配置文件完整性
# ============================================================================
verify_config() {
    print_section "7. 配置文件完整性"

    # openclaw.json 存在且合法 JSON
    if docker exec "$CONTAINER_NAME" sh -c 'cat /home/node/.openclaw/openclaw.json' 2>/dev/null \
        | jq -e . >/dev/null 2>&1; then
        check_pass "openclaw.json 是合法 JSON"
    else
        check_fail "openclaw.json 缺失或非法 JSON"
        return 1
    fi

    # 必需字段检查
    # 注：agent 已迁移为目录式管理（~/.openclaw/agents/<id>/agent），不再内联于
    # openclaw.json 的 .agents.list（2026-08-02 beta.7 误报：live 配置无此字段而
    # 误判 FAIL，触发了一次本不必要的自动回退）。agent 存在性由维度 6 verify_agents
    # 通过 `openclaw agents list` + agent 目录检查，故此处不再校验 .agents.list。
    local required_paths=(
        ".gateway.port"
        ".gateway.auth.token"
        ".models.providers"
    )
    local config_json
    config_json=$(docker exec "$CONTAINER_NAME" cat /home/node/.openclaw/openclaw.json 2>/dev/null || true)
    if [ -z "$config_json" ]; then
        check_fail "无法读取 openclaw.json"
        return 1
    fi
    for path in "${required_paths[@]}"; do
        if echo "$config_json" | jq -e "$path" >/dev/null 2>&1; then
            check_pass "字段存在: $path"
        else
            check_fail "字段缺失: $path"
        fi
    done

    # 不应存在的废弃字段
    local deprecated_paths=(
        ".memory-core.dreaming.enabled"
        ".channels.feishu"
    )
    for path in "${deprecated_paths[@]}"; do
        local val; val=$(echo "$config_json" | jq -r "$path" 2>/dev/null || true)
        if [ -z "$val" ] || [ "$val" = "null" ]; then
            check_pass "废弃字段已清理: $path"
        else
            # dreaming.enabled = false 也是 OK 的
            if [ "$path" = ".memory-core.dreaming.enabled" ] && [ "$val" = "false" ]; then
                check_pass "$path = false（已禁用）"
            else
                check_warn "废弃字段仍存在: $path = $val"
            fi
        fi
    done

    # memorySearch 必须 disabled
    local ms_enabled; ms_enabled=$(echo "$config_json" | jq -r '.agents.defaults.memorySearch.enabled' 2>/dev/null || echo "missing")
    case "$ms_enabled" in
        false)   check_pass "memorySearch.enabled = false（已禁用）" ;;
        true)    check_warn "memorySearch.enabled = true（建议禁用以减少噪音）" ;;
        missing|null|"") check_pass "memorySearch 未启用（默认禁用）" ;;
        *)       check_warn "memorySearch.enabled 异常值: $ms_enabled" ;;
    esac

    # bind 必须 lan/loopback（不能是 IP 字面量）
    local bind; bind=$(echo "$config_json" | jq -r '.gateway.bind' 2>/dev/null || echo "")
    case "$bind" in
        loopback|lan|tailnet|auto|custom) check_pass "gateway.bind = $bind（合法值）" ;;
        *) check_fail "gateway.bind 非法: '$bind'（应为 loopback/lan/tailnet/auto/custom）" ;;
    esac
}

# ============================================================================
# 维度 8: 数据卷归属与可写性
# ============================================================================
verify_volumes() {
    print_section "8. 数据卷归属与可写性"

    # openclaw-data 归属（动态检测容器运行用户）
    local expected_uid; expected_uid=$(docker exec "$CONTAINER_NAME" id -u 2>/dev/null || echo "1000")
    local expected_gid; expected_gid=$(docker exec "$CONTAINER_NAME" id -g 2>/dev/null || echo "1000")
    local owner; owner=$(docker exec "$CONTAINER_NAME" stat -c '%u:%g' /home/node/.openclaw 2>/dev/null || echo "?")
    if [ "$owner" = "${expected_uid}:${expected_gid}" ]; then
        check_pass "openclaw-data 归属: $owner（与容器用户一致）"
    else
        check_fail "openclaw-data 归属错误: $owner（应为 ${expected_uid}:${expected_gid}）"
    fi

    # workspace 可写
    if docker exec "$CONTAINER_NAME" sh -c 'touch /home/node/.openclaw/workspace/.write-test && rm /home/node/.openclaw/workspace/.write-test' 2>/dev/null; then
        check_pass "workspace 可写"
    else
        check_fail "workspace 不可写"
    fi

    # tasks 归属
    if docker exec "$CONTAINER_NAME" sh -c '[ -d /app/data/tasks ]' 2>/dev/null; then
        local tasks_owner; tasks_owner=$(docker exec "$CONTAINER_NAME" stat -c '%u:%g' /app/data/tasks 2>/dev/null || echo "?")
        if [ "$tasks_owner" = "1000:1000" ]; then
            check_pass "tasks 归属: $tasks_owner"
        else
            check_warn "tasks 归属: $tasks_owner（建议 1000:1000）"
        fi
    fi
}

# ============================================================================
# 维度 9: 关键配置文件（SKILL.md / AGENTS.md）
# ============================================================================
verify_skill_files() {
    print_section "9. 关键配置文件"

    # SKILL.md 存在且含版本号
    local skill_path="/home/node/.openclaw/skills/faq-analysis/SKILL.md"
    if docker exec "$CONTAINER_NAME" sh -c "[ -f '$skill_path' ]" 2>/dev/null; then
        local skill_ver; skill_ver=$(docker exec "$CONTAINER_NAME" sh -c "grep -oP 'version:\s*\K[0-9.]+' '$skill_path' 2>/dev/null | head -1" 2>/dev/null || echo "")
        if [ -n "$skill_ver" ]; then
            check_pass "SKILL.md 存在 (version: $skill_ver)"
        else
            check_warn "SKILL.md 存在但无版本号"
        fi
        local skill_lines; skill_lines=$(docker exec "$CONTAINER_NAME" sh -c "wc -l < '$skill_path'" 2>/dev/null | tr -d ' ' || echo "0")
        if [ "${skill_lines:-0}" -gt 100 ]; then
            check_pass "SKILL.md 行数: $skill_lines（正常）"
        else
            check_warn "SKILL.md 行数: $skill_lines（可能不完整）"
        fi
    else
        check_fail "SKILL.md 缺失: $skill_path"
    fi

    # AGENTS.md 存在
    local agents_path="/home/node/.openclaw/workspace/AGENTS.md"
    if docker exec "$CONTAINER_NAME" sh -c "[ -f '$agents_path' ]" 2>/dev/null; then
        local agents_lines; agents_lines=$(docker exec "$CONTAINER_NAME" sh -c "wc -l < '$agents_path'" 2>/dev/null | tr -d ' ' || echo "0")
        if [ "${agents_lines:-0}" -gt 10 ]; then
            check_pass "AGENTS.md 存在 ($agents_lines 行)"
        else
            check_warn "AGENTS.md 行数: $agents_lines（可能不完整）"
        fi
    else
        check_fail "AGENTS.md 缺失: $agents_path"
    fi
}

# ============================================================================
# 维度 10: 磁盘空间
# ============================================================================
verify_disk_space() {
    print_section "10. 磁盘空间"

    local paths_to_check=(
        "/home/node/.openclaw"
        "/app/data"
    )
    for p in "${paths_to_check[@]}"; do
        local avail_kb; avail_kb=$(docker exec "$CONTAINER_NAME" sh -c "df -k '$p' 2>/dev/null | awk 'NR==2{print \$4}'" 2>/dev/null || echo "0")
        local avail_mb=$(( avail_kb / 1024 ))
        if [ "$avail_mb" -gt 1024 ]; then
            check_pass "$p 可用空间: ${avail_mb}MB"
        elif [ "$avail_mb" -gt 256 ]; then
            check_warn "$p 可用空间仅 ${avail_mb}MB（建议 > 1GB）"
        else
            check_fail "$p 可用空间不足: ${avail_mb}MB"
        fi
    done
}

# ============================================================================
# 维度 11: 性能基准
# ============================================================================
verify_performance() {
    [ "$SKIP_PERF" = "true" ] && { print_section "11. 性能基准（已跳过）"; return; }
    print_section "11. 性能基准"

    # 内存使用（用 docker inspect 取结构化数据，避免 docker stats 文本解析差异）
    local mem_bytes; mem_bytes=$(docker inspect --format='{{.State.MemoryStats.Usage}}' "$CONTAINER_NAME" 2>/dev/null || echo "0")
    local mem_mb=$(( mem_bytes / 1024 / 1024 ))
    if [ "$mem_mb" -gt 0 ]; then
        if [ "$mem_mb" -lt 1500 ]; then
            check_pass "内存使用: ${mem_mb}MB（< 1500MB）"
        elif [ "$mem_mb" -lt 2048 ]; then
            check_warn "内存使用: ${mem_mb}MB（接近 2GB 上限）"
        else
            check_fail "内存使用: ${mem_mb}MB（超出 2GB 上限）"
        fi
    fi

    # /api/health 响应时间
    local elapsed; elapsed=$(docker exec "$CONTAINER_NAME" sh -c \
        'LC_NUMERIC=C curl -s -o /dev/null -w "%{time_total}" --max-time 5 http://127.0.0.1:33991/api/health' 2>/dev/null \
        | awk '{print int($1*1000)}')
    if [ -n "$elapsed" ] && [ "$elapsed" -gt 0 ]; then
        if [ "$elapsed" -lt 200 ]; then
            check_pass "/api/health 响应时间: ${elapsed}ms"
        elif [ "$elapsed" -lt 500 ]; then
            check_warn "/api/health 响应时间: ${elapsed}ms（建议 < 200ms）"
        else
            check_fail "/api/health 响应时间: ${elapsed}ms（过慢）"
        fi
    fi
}

# ============================================================================
# 主流程
# ============================================================================
main() {
    require_cmd docker jq curl
    print_header

    if ! container_exists "$CONTAINER_NAME"; then
        die "容器 $CONTAINER_NAME 不存在"
    fi

    verify_container || true
    verify_network || true
    verify_openclaw_files || true
    verify_faq_app || true
    verify_gateway || true
    verify_agents || true
    verify_config || true
    verify_volumes || true
    verify_skill_files || true
    verify_disk_space || true
    verify_performance || true

    # 输出汇总
    if [ "$QUIET" != "true" ]; then
        printf '\n%b═══════════════════════════════════════════════════%b\n' "$BLUE" "$NC"
        printf '  汇总: '
        printf '%b%d PASS%b ' "$GREEN" "$PASS" "$NC"
        printf '%b%d WARN%b ' "$YELLOW" "$WARN" "$NC"
        printf '%b%d FAIL%b\n' "$RED" "$FAIL" "$NC"
        printf '%b═══════════════════════════════════════════════════%b\n' "$BLUE" "$NC"
    fi

    # JSON 导出
    if [ -n "$JSON_OUT" ]; then
        local checks_json
        checks_json=$(IFS=','; echo "${CHECKS[*]}")
        cat > "$JSON_OUT" <<EOF
{
  "timestamp": "$(date -Iseconds)",
  "container": "$CONTAINER_NAME",
  "summary": {"pass": $PASS, "warn": $WARN, "fail": $FAIL},
  "checks": [$checks_json]
}
EOF
        info "JSON 报告已导出: $JSON_OUT"
    fi

    # 退出码
    if [ "$FAIL" -gt 0 ]; then
        exit 1
    elif [ "$WARN" -gt 0 ]; then
        exit 2
    else
        exit 0
    fi
}

main "$@"
