# FAQ-V2 OpenClaw 升级管理脚本实施计划

> **For Claude:** REQUIRED SUB-SKILL: Use superpowers:executing-plans to implement this plan task-by-task.

**Goal:** 为 FAQ-V2 容器开发 3 个生产级运维脚本（upgrade / verify / rollback），实现 OpenClaw 组件的快速升级、完整性验证及安全回退。

**Architecture:**
- 参考 `/usrdata/openclaw-docker/` 现有脚本（upgrade-openclaw.sh 636 行 + verify-openclaw.sh 349 行）
- 采用**重建镜像**策略（不 in-place 替换 /opt/openclaw）
- 回滚通过 docker image tag + 关键配置文件 tar 备份
- 仅作用于 FAQ-V2 容器（不影响宿主机 openclaw-explorer 和 v1 app-faq-platform-1）

**Tech Stack:** bash 4+, docker compose v2, jq, openclaw CLI, set -Eeuo pipefail

---

## 关键约束（不可违反）

1. ❌ **绝不修改** `/usrdata/openclaw-docker/` 目录（参考但不动）
2. ❌ **绝不影响** v1 容器 `app-faq-platform-1`（独立的 v1 部署，端口 3001）
3. ❌ **绝不影响** 宿主机的 `openclaw-explorer` 容器（独立的 OpenClaw WebUI）
4. ✅ **必须保留** 数据卷（`openclaw-data/`、`tasks/`、`config/`）
5. ✅ **必须支持** dry-run 模式（仅检查，不变更）
6. ✅ **必须支持** 静默模式（`--yes`）和交互模式（默认）
7. ✅ **必须记录** 所有操作日志到 `/usrdata/faq-v2/logs/upgrade-YYYYMMDD-HHMMSS.log`

---

## 文件清单

```
/usrdata/faq-v2/scripts/                  ← 新建目录
├── faq-v2-upgrade.sh                     ← 升级主脚本（主入口）
├── faq-v2-verify.sh                      ← 验证脚本
├── faq-v2-rollback.sh                    ← 回滚脚本
└── lib/
    ├── common.sh                         ← 共享函数（日志/锁/确认）
    └── docker-helpers.sh                 ← Docker 操作封装
```

本地仓库对应位置：
```
faq-analysis-platform/scripts/
├── faq-v2-upgrade.sh
├── faq-v2-verify.sh
├── faq-v2-rollback.sh
└── lib/
    ├── common.sh
    └── docker-helpers.sh
```

---

## 任务拆解

### Task 1: 共享函数库 lib/common.sh

**Files:**
- Create: `scripts/lib/common.sh`

**功能：**
- 日志函数（info/warn/ok/fail/die，带颜色 + 同时写入 LOG_FILE）
- 文件锁（防止并发执行）
- 交互确认（支持 --yes 跳过）
- 工具检测（require_cmd）
- 时间戳（RUN_ID）

**Step 1: 写脚本**

```bash
#!/usr/bin/env bash
# 共享函数库 - faq-v2 upgrade/verify/rollback 三脚本共用

# ---- 颜色 ----
RED='\033[0;31m'; GREEN='\033[0;32m'; YELLOW='\033[1;33m'
BLUE='\033[0;34m'; NC='\033[0m'

# ---- 日志函数 ----
info() { echo -e "ℹ️  $*"; [ -n "${LOG_FILE:-}" ] && echo "[INFO]  $(date -Iseconds) $*" >> "$LOG_FILE"; }
ok()   { echo -e "${GREEN}✅ $*${NC}"; [ -n "${LOG_FILE:-}" ] && echo "[OK]    $(date -Iseconds) $*" >> "$LOG_FILE"; }
warn() { echo -e "${YELLOW}⚠️  $*${NC}"; [ -n "${LOG_FILE:-}" ] && echo "[WARN]  $(date -Iseconds) $*" >> "$LOG_FILE"; }
fail() { echo -e "${RED}❌ $*${NC}" >&2; [ -n "${LOG_FILE:-}" ] && echo "[FAIL]  $(date -Iseconds) $*" >> "$LOG_FILE"; }
die()  { fail "$*"; exit 1; }

# ---- 工具检测 ----
require_cmd() {
    for cmd in "$@"; do
        command -v "$cmd" >/dev/null 2>&1 || die "缺少必备工具: $cmd"
    done
}

# ---- 文件锁 ----
acquire_lock() {
    local lock_file="$1"
    exec 200>"$lock_file"
    if ! flock -n 200; then
        die "另一个升级/回滚进程正在运行 (lock=$lock_file)，请稍后再试"
    fi
}

# ---- 交互确认 ----
confirm_or_exit() {
    local prompt="${1:-确认继续？}"
    if [ "${ASSUME_YES:-false}" = "true" ]; then
        info "$prompt → yes (--yes)"
        return 0
    fi
    read -r -p "$prompt [y/N] " ans
    case "${ans,,}" in
        y|yes) return 0 ;;
        *) info "用户取消"; exit 0 ;;
    esac
}

# ---- 通用变量 ----
RUN_ID="$(date +%Y%m%d-%H%M%S)-$$"
PROJECT_DIR="${PROJECT_DIR:-/usrdata/faq-v2}"
CONTAINER_NAME="${CONTAINER_NAME:-FAQ-V2}"
IMAGE_REPO="${IMAGE_REPO:-faq-v2-openclaw}"
COMPOSE_FILE="${COMPOSE_FILE:-docker-compose.v2.yml}"
ENV_FILE="${ENV_FILE:-.env.v2}"
LOG_DIR="${LOG_DIR:-$PROJECT_DIR/logs}"
LOG_FILE="${LOG_FILE:-$LOG_DIR/script-$RUN_ID.log}"

mkdir -p "$LOG_DIR" 2>/dev/null || true
```

**Step 2: 验证语法**

```bash
bash -n scripts/lib/common.sh && echo OK
```

**Step 3: commit**

```bash
git add scripts/lib/common.sh
git commit -m "feat(scripts): 添加共享函数库 lib/common.sh"
```

---

### Task 2: Docker 操作封装 lib/docker-helpers.sh

**Files:**
- Create: `scripts/lib/docker-helpers.sh`

**功能：**
- 容器状态查询（is_running / get_health / get_image_id / get_uptime）
- 镜像 tag 操作（tag_as_rollback / promote_to_latest）
- 数据卷备份/恢复（封装 tar）
- compose 操作（compose_up / compose_down / compose_recreate）

**Step 1: 写脚本**

```bash
#!/usr/bin/env bash
# 依赖 lib/common.sh

# ---- 容器状态 ----
container_is_running() {
    docker ps --filter "name=^${1}$" --format '{{.ID}}' | grep -q .
}

container_get_health() {
    docker inspect --format='{{.State.Health.Status}}' "$1" 2>/dev/null || echo "unknown"
}

container_get_image_id() {
    docker inspect --format='{{.Image}}' "$1" 2>/dev/null | sed 's/^sha256://' | head -c 12
}

container_wait_healthy() {
    local name="$1"; local timeout="${2:-90}"
    for i in $(seq 1 "$timeout"); do
        local s; s=$(container_get_health "$name")
        case "$s" in
            healthy)  ok "容器 $name 健康（耗时 ${i}s）"; return 0 ;;
            unhealthy) fail "容器 $name unhealthy"; return 1 ;;
        esac
        sleep 1
    done
    fail "容器 $name ${timeout}s 内未 healthy"
    return 1
}

# ---- 镜像 ----
image_exists() {
    docker image inspect "$1" >/dev/null 2>&1
}

image_get_id() {
    docker image inspect --format='{{.Id}}' "$1" 2>/dev/null | sed 's/^sha256://' | head -c 12
}

# ---- 数据卷备份 ----
backup_data_volumes() {
    local backup_dir="$1"
    mkdir -p "$backup_dir"
    info "备份 openclaw-data → $backup_dir/openclaw-data.tgz"
    tar -czf "$backup_dir/openclaw-data.tgz" -C "$PROJECT_DIR" openclaw-data 2>>"$LOG_FILE"
    info "备份 tasks → $backup_dir/tasks.tgz"
    tar -czf "$backup_dir/tasks.tgz" -C "$PROJECT_DIR" tasks 2>>"$LOG_FILE"
    info "备份 data/config → $backup_dir/data-config.tgz"
    tar -czf "$backup_dir/data-config.tgz" -C "$PROJECT_DIR" data 2>>"$LOG_FILE" || warn "data/config 备份非阻塞失败"
    ok "数据备份完成: $(du -sh $backup_dir | cut -f1)"
}
```

**Step 2: 验证语法**

```bash
bash -n scripts/lib/docker-helpers.sh && echo OK
```

**Step 3: commit**

```bash
git add scripts/lib/docker-helpers.sh
git commit -m "feat(scripts): 添加 Docker 操作封装 lib/docker-helpers.sh"
```

---

### Task 3: 验证脚本 faq-v2-verify.sh

**Files:**
- Create: `scripts/faq-v2-verify.sh`

**用法：**
```bash
./faq-v2-verify.sh [--baseline benchmark.json] [--export report.json]
```

**验证维度（参考 verify-openclaw.sh 但适配 FAQ-V2）：**

1. **容器基础状态**
   - 容器运行 ✓
   - healthy 状态 ✓
   - 重启策略
   - 容器版本（image id + tag）
   - 启动时间

2. **网络与端口**
   - 33991 端口监听
   - 38789 端口监听
   - 容器间网络（faq-v2-net）

3. **OpenClaw 组件**
   - openclaw 二进制可执行（`openclaw --version`）
   - HEARTBEAT.md 模板存在（防 P1 回退）
   - node_modules/.bin/openclaw 软链（防 P2 回退）
   - openclaw doctor 0 errors

4. **FAQ-V2 应用**
   - `/api/health` 返回 ok
   - API key 验证（401 + 200 路径）

5. **OpenClaw Gateway**
   - `/healthz` 返回 live
   - WebSocket 握手成功（curl -H 'Origin: ...' 测试）
   - allowedOrigins 配置存在（防 r4 回退）

6. **agent 配置**
   - `agents list` 含 `faq-analysis-v2`
   - default agent = `faq-analysis-v2`
   - agentDir 路径存在

7. **配置完整性**
   - openclaw.json 含必需字段（gateway/agents/models）
   - 不含已废弃字段（dreaming/channels.feishu）
   - SecretRefs 检查（plaintext warning）

8. **数据完整性**
   - openclaw-data 目录归属正确（uid 1000）
   - workspace 目录可写
   - tasks 目录归属正确

9. **性能基准**
   - 容器内存 < 2GB（compose 限制）
   - 启动时间 < 30s
   - `/api/health` 响应 < 500ms

**输出：**
- 控制台彩色 PASS/FAIL/WARN
- 可选 JSON 导出：`{ "checks": [...], "summary": {pass, fail, warn} }`
- 退出码：0=全 pass，1=有 fail，2=有 warn 无 fail

**Step 1-N：分多个子函数实现，每个维度一个函数（fn check_container, check_network, ...）**

**Step 完成后：commit**

```bash
git add scripts/faq-v2-verify.sh
git commit -m "feat(scripts): 添加 FAQ-V2 完整性验证脚本（9 维度 + 30+ 检查项）"
```

---

### Task 4: 升级脚本 faq-v2-upgrade.sh

**Files:**
- Create: `scripts/faq-v2-upgrade.sh`

**用法：**
```bash
./faq-v2-upgrade.sh <NEW_OPENCLAW_VERSION> [OPTIONS]

参数：
  NEW_OPENCLAW_VERSION    目标 OpenClaw tgz 版本（如 2026.6.6-beta.2）

选项：
  --yes                   非交互
  --dry-run               仅预检
  --no-backup             跳过数据备份（不推荐）
  --skip-verify           跳过升级后 verify
  --no-auto-rollback      验证失败不自动回退
  --image-tag TAG         自定义新镜像 tag（默认: 2026.06.12-r<n+1>）
  --build-arg KEY=VAL     传递额外 build-arg
  --health-timeout SEC    健康检查超时（默认 90）
```

**完整流程（11 步）：**

```
[Phase 1: 预检]
1. 文件锁（防并发）
2. 工具检测（docker, jq, curl, tar）
3. 找 tgz 包：/usrdata/openclaw-docker/openclaw-${NEW_VERSION}.tgz
   - 不存在则报错（提示用户先放置 tgz）
4. 当前版本探测：docker exec FAQ-V2 openclaw --version
5. 同版本检查（除非 --force）
6. 磁盘空间检查（>= 5GB free）
7. 容器健康检查（升级前必须 healthy，否则要求人工先修复）
8. dry-run 检查点（如果 --dry-run，到此结束）

[Phase 2: 备份]
9. tar 数据卷 → /usrdata/faq-v2/backup/upgrade-${RUN_ID}/
   - openclaw-data.tgz
   - tasks.tgz
   - data-config.tgz
   - openclaw.json.bak（单独再备一份方便快速 diff）
10. 当前镜像打 rollback-r${current_n} 标签
11. 当前 docker-compose.v2.yml 备份 → backup/upgrade-${RUN_ID}/docker-compose.v2.yml.bak

[Phase 3: 构建]
12. 推算下个 tag：r${current_n+1}
13. 临时修改 Dockerfile.v2 内的 tgz 文件名（如果版本变了）
14. docker build -t faq-v2-openclaw:NEW_TAG
15. 验证新镜像内 OpenClaw 版本：docker run --rm <NEW_TAG> openclaw --version

[Phase 4: 切换]
16. 更新 docker-compose.v2.yml 的 image tag（sed in-place）
17. docker compose up -d --force-recreate
18. wait_healthy（90s）

[Phase 5: 验证]
19. 调用 faq-v2-verify.sh（如果失败且 --auto-rollback，触发 rollback）

[Phase 6: 清理 / 标签]
20. 新镜像打 latest/stable 标签
21. 旧镜像保留 rollback-r<n> 标签（不删）
22. 输出升级摘要 + 后续指引

[失败时]
- 任何 step 失败：自动调用 faq-v2-rollback.sh（除非 --no-auto-rollback）
- 失败时输出详细诊断（容器状态/日志/diff）
```

**Step 完成后：commit**

```bash
git add scripts/faq-v2-upgrade.sh
git commit -m "feat(scripts): 添加 FAQ-V2 升级脚本（6 阶段流程 + 自动回退）"
```

---

### Task 5: 回滚脚本 faq-v2-rollback.sh

**Files:**
- Create: `scripts/faq-v2-rollback.sh`

**用法：**
```bash
./faq-v2-rollback.sh [TARGET_TAG] [OPTIONS]

参数：
  TARGET_TAG              回滚目标镜像 tag（默认: rollback-r<current-1>）

选项：
  --yes                   非交互
  --restore-data BACKUP   同时恢复指定备份的数据卷（如 upgrade-20260613-001234）
  --skip-data             仅回滚镜像，不动数据
  --health-timeout SEC    健康检查超时（默认 90）
```

**流程：**

```
1. 文件锁
2. 列出可用回滚目标（show 当前所有 rollback-* tag + 其 created time）
3. 用户选择（或用参数 TARGET_TAG）
4. 确认（show diff: 当前 vs 目标）
5. 备份当前状态（保险）
6. 停止当前容器
7. 修改 docker-compose.v2.yml 的 image tag → TARGET_TAG
8. （可选）从 BACKUP 还原 openclaw-data + tasks
9. docker compose up -d
10. wait_healthy
11. 调用 verify
```

**Step 完成后：commit**

```bash
git add scripts/faq-v2-rollback.sh
git commit -m "feat(scripts): 添加 FAQ-V2 回滚脚本（基于镜像 tag + 可选数据恢复）"
```

---

### Task 6: 使用文档 docs/runbook/upgrade-rollback-guide.md

**Files:**
- Create: `docs/runbook/upgrade-rollback-guide.md`

**章节：**
1. 总览（脚本职责矩阵）
2. 前置条件（tgz 包路径、磁盘空间、container 健康）
3. 标准升级流程（含交互示例）
4. 静默升级流程（CI/CD 用法）
5. 验证流程（独立 verify、加 baseline 对比）
6. 回滚流程（仅镜像、镜像+数据）
7. 故障排查（常见错误）
8. 操作日志位置 + 备份位置 + 镜像标签策略

**Step 完成后：commit**

```bash
git add docs/runbook/upgrade-rollback-guide.md
git commit -m "docs(runbook): 添加升级回滚操作手册"
```

---

### Task 7: 测试报告 docs/test-reports/faq-v2-scripts-test-2026-06-13.md

**Files:**
- Create: `docs/test-reports/faq-v2-scripts-test-2026-06-13.md`

**测试场景：**

| # | 场景 | 预期 |
|---|---|---|
| 1 | dry-run 升级 | 仅输出，不变更 |
| 2 | 同版本升级（无 --force） | 报错退出 |
| 3 | 升级到不存在的 tgz | 报错退出 |
| 4 | 容器不健康时升级 | 警告并要求人工干预 |
| 5 | 完整升级流程（2026.6.5 → 2026.6.6-beta.2） | 升级 + verify pass |
| 6 | 升级后 verify 失败 → 自动 rollback | 自动恢复 |
| 7 | 手工 rollback | 镜像还原 + healthy |
| 8 | rollback + 数据恢复 | 数据 + 镜像都还原 |
| 9 | 静默模式（--yes）| 无交互完成 |
| 10 | 并发执行 | 第二个被锁拒绝 |

**Step 完成后：commit**

```bash
git add docs/test-reports/faq-v2-scripts-test-2026-06-13.md
git commit -m "docs(test): FAQ-V2 升级脚本测试报告"
```

---

### Task 8: 风险评估文档 docs/risk-assessment/upgrade-scripts-risks.md

**Files:**
- Create: `docs/risk-assessment/upgrade-scripts-risks.md`

**风险矩阵：**

| 风险 | 概率 | 影响 | 缓解措施 |
|---|---|---|---|
| 升级期间 FAQ-V2 不可用 | 高 | 中 | 在低峰期执行、健康检查、自动回退 |
| 数据卷损坏 | 低 | 高 | 升级前 tar 备份、不执行写操作 |
| 镜像 build 失败 | 中 | 低 | tgz 提前下载、build cache、dry-run |
| OpenClaw 新版不兼容 | 中 | 高 | verify 9 维度检查、自动回退 |
| 误操作影响 v1 容器 | 低 | 高 | 脚本只匹配 FAQ-V2 容器名，绝不操作 v1 |
| 误操作影响宿主机 OpenClaw | 低 | 高 | 脚本不动 /usrdata/openclaw-docker |
| 并发执行 | 低 | 中 | flock 文件锁 |
| 数据卷权限错位 | 中 | 中 | 备份/恢复时显式 chown 1000:1000 |

**Step 完成后：commit**

```bash
git add docs/risk-assessment/upgrade-scripts-risks.md
git commit -m "docs(risk): FAQ-V2 升级脚本风险评估"
```

---

### Task 9: 同步到远程并真实测试

**Files:** 无新建

**Steps:**

```bash
# 1. 同步 scripts/ 整个目录到远程
ssh root@115.191.54.21 'mkdir -p /usrdata/faq-v2/scripts/lib'
scp -r scripts/* root@115.191.54.21:/usrdata/faq-v2/scripts/

# 2. 验证 md5
md5 -q scripts/faq-v2-upgrade.sh
ssh root@115.191.54.21 'md5sum /usrdata/faq-v2/scripts/faq-v2-upgrade.sh'

# 3. 远程加权限
ssh root@115.191.54.21 'chmod 755 /usrdata/faq-v2/scripts/faq-v2-{upgrade,verify,rollback}.sh'

# 4. 在 staging 容器跑 dry-run
ssh root@115.191.54.21 '/usrdata/faq-v2/scripts/faq-v2-upgrade.sh 2026.6.6-beta.2 --dry-run'

# 5. 跑 verify（独立验证当前 r4 容器）
ssh root@115.191.54.21 '/usrdata/faq-v2/scripts/faq-v2-verify.sh'
```

**Step 完成后：commit**

```bash
git commit -am "test(scripts): 远程 dry-run + verify 验证通过"
```

---

### Task 10: 最终 push

```bash
git push origin main
```

---

## 实施时间预估（参考用，不是强约束）

| 任务 | 预计 |
|---|---|
| Task 1-2 (lib) | 中等 |
| Task 3 (verify) | 大 |
| Task 4 (upgrade) | 大 |
| Task 5 (rollback) | 中等 |
| Task 6-8 (文档) | 中等 |
| Task 9-10 (远程测试 + push) | 小 |

总计：可分**两个 session** 完成。Session A：Task 1-3；Session B：Task 4-10。

---

## 实施完成时的交付清单 ✅

- [x] 方案 A 完成（commit 3386672）
- [ ] `scripts/lib/common.sh`
- [ ] `scripts/lib/docker-helpers.sh`
- [ ] `scripts/faq-v2-verify.sh`
- [ ] `scripts/faq-v2-upgrade.sh`
- [ ] `scripts/faq-v2-rollback.sh`
- [ ] `docs/runbook/upgrade-rollback-guide.md`
- [ ] `docs/test-reports/faq-v2-scripts-test-2026-06-13.md`
- [ ] `docs/risk-assessment/upgrade-scripts-risks.md`
- [ ] 远程同步 + dry-run 验证
- [ ] git push origin main

---

## 严谨影响评估（用户特别要求）

### 对 FAQ-V2 应用稳定性的影响

| 维度 | 影响 | 缓解 |
|---|---|---|
| **服务可用性** | 升级期间约 30-60s 不可用（容器 recreate） | 仅在低峰期执行 + 健康检查 |
| **数据一致性** | 数据卷不变（仅替换镜像），无丢失风险 | tar 备份双重保险 |
| **配置漂移** | 升级前后 openclaw.json 内容一致（仅镜像换） | 首次启动 entrypoint 检查不会重写已存在配置 |
| **API 兼容** | OpenClaw 跨版本 API 可能变化 | verify 包含 API 调用测试 |

### 对 v1 容器的影响

**零影响**：脚本所有操作都通过 `--filter "name=^FAQ-V2$"` 精确匹配，不会误操作 `app-faq-platform-1`。

### 对宿主机 OpenClaw 的影响

**零影响**：脚本绝不操作 `/usrdata/openclaw-docker/`，所有产物在 `/usrdata/faq-v2/` 内。

---

## 测试计划

### 单元测试
- 每个 lib 函数都有内联调用验证
- bash -n 语法检查
- shellcheck 静态分析（如可用）

### 集成测试（按 task 9）
- dry-run 模式 → 不变更
- verify 模式 → 输出报告
- 完整升级 + 回滚循环

### 生产环境模拟测试
- 在当前 r4 上执行 verify（已部署的真实环境）
- 在当前 r4 上执行 upgrade --dry-run

---

## Plan complete

下一步：从 Task 1 开始按顺序实施。每个 task 完成后 commit。
