# OpenClaw 升级预修方案（pre-fix state DB schema）设计文档

> **日期**: 2026-07-18
> **性质**: 可移植实现方案（设计 + 代码 + 集成点 + 测试），**本身不修改任何脚本**
> **适用**: openclaw-explorer 与 FAQ-V2 两个项目的升级脚本
> **前置阅读**: 根因分析 → [`2026-07-18-openclaw-beta2-upgrade-agent-id-migration.md`](./2026-07-18-openclaw-beta2-upgrade-agent-id-migration.md)
> **一句话**: 在升级脚本的「旧容器已停、新容器未启」窗口，用一个**幂等、按 DB 状态判定**的函数预修 `managed_outgoing_image_records` 缺 `agent_id` 列的问题，让 beta.2 迁移（或 `doctor --fix`）不再撞 `no such column: agent_id`。

---

## 一、背景与问题

升级到 OpenClaw `2026.7.2-beta.2` 时，beta.2 存在一个**迁移排序 bug**（详见根因报告第四节）：

- 旧表 `managed_outgoing_image_records`（beta.1 时代）缺 beta.2 新增的 `agent_id` 列。
- beta.2 的迁移代码**先**执行 `CREATE INDEX ... ON managed_outgoing_image_records(..., agent_id, ...)`，**后**才 `ensureColumn(... "agent_id")` 补列。
- 索引建在还不存在的列上 → 抛 `no such column: agent_id` → 整个迁移中止。

两个项目踩坑的**表现不同**（因为升级脚本结构不同）：

| 项目 | 升级脚本 | 踩坑表现 |
|------|----------|----------|
| **explorer** | 有 pre-migration `doctor --fix` 步骤 | 死在 `doctor --fix`（非零退出），脚本 `die` 中止 |
| **FAQ-V2** | **无** doctor 步骤，Phase 4 直接 `compose_recreate` | 新容器启动时网关迁移失败 → **crash-loop / 健康检查超时** → 触发自动回滚 |

**目标**：让两个项目在升级前就把这个阻塞点消除，而不是「先踩坑再修复」。

---

## 二、目标与非目标

### 目标
1. 提供一个**自包含、可移植**的 bash 函数 `pre_fix_state_db_schema()`，两个项目都能直接用。
2. **幂等**：重复执行安全；已修复 / 上游已修复时自动退化为 no-op。
3. **按 DB 状态判定**（condition-based），**不按版本号判定**（version-gated）——这样上游将来修复 bug 后无需改动脚本。
4. **零数据损失优先**：空表 DROP 重建；有数据则 ALTER 加列。
5. 修改前**强制备份**。

### 非目标
- 不修复上游 beta.2 的迁移排序 bug 本身（那是 OpenClaw 官方的事，见根因报告「七、后续建议 #3」）。
- 不处理姊妹 bug `#110237`（`gateway_restart_handoff` 表 REAL→INTEGER 类型不匹配）——根因不同、表不同，且 FAQ-V2 预检已确认不会踩（该表 0 行）。如需兼容见「十一、边界情况与风险」。
- 不改动 explorer / FAQ-V2 的其余升级流程（备份、构建、验证、回滚逻辑保持原样）。

---

## 三、设计原则

1. **condition-based，而非 version-gated**
   判定依据是「`managed_outgoing_image_records` 表是否存在 + 是否缺 `agent_id` 列」，**不是**「当前版本是否 == beta.1」。原因：
   - 上游修复 bug 后，新版本的迁移会自己补列，表里就有 `agent_id` 了 → 本函数检测到列已存在 → 自动 no-op。**无需改脚本即可兼容上游修复**（详见「十、兼容性分析」）。
   - 版本号判定脆弱（beta.3、rc、正式版号未知），DB 状态判定是事实。
   - ⚠️ 前提：上游修复时**保留 `agent_id` 列名**、只调整迁移顺序（最可能的修法）。若上游改列名，行为见「十、兼容性分析」末行——不报错、不阻断，但有数据时会产生一个无害冗余列。

2. **幂等**
   每个分支都以「当前 DB 状态」为前提判断，重复跑结果一致：第一次 DROP/ALTER，第二次检测到列已存在直接返回。

3. **在正确的窗口执行**
   必须在**旧容器已停止**（释放 state 目录锁、停用 `managed_outgoing_image_records`、WAL 已 checkpoint）**且新容器未启动**之间执行。
   > ⚠️ 严禁在 beta.1 网关运行时 DROP 该表——它用于外发图片记录（如飞书），运行中 DROP 会打断图片发送。

4. **失败即中止（fail-fast）**
   备份失败、读库失败、DROP/ALTER 失败都 `die`，不带着半修好的状态继续升级。

5. **优雅降级**
   宿主机没有 `sqlite3`、或 DB 文件不存在时，`warn` 并跳过（返回 0），不阻断升级——因为也许上游已修复、或该环境本就不需要。

---

## 四、核心实现：`pre_fix_state_db_schema()`

> 直接复制到目标脚本（或两个项目各自的 `lib/`）即可用。依赖 4 个日志函数 `info/warn/ok/die`（`fail` 未直接使用）——**explorer 与 FAQ-V2 都已提供同名同签名的这 4 个函数**（见「五、可复用资产」），无需额外定义。

```bash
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
```

### 关键实现要点

| 要点 | 说明 |
|------|------|
| `local x` 与赋值**分行** | `local x=$(cmd)` 会用 `local` 的退出码（恒 0）掩盖 `cmd` 的失败。分行写 `local x; x=$(cmd) \|\| die` 才能捕获 sqlite3 错误。函数内 `bak_dir`/`tbl_exists`/`col_exists`/`integrity`/`rows` 均遵守此模式。 |
| 变量贴全角字符要加 `{}` | `$tbl（`、`$integrity）` 这类「变量名直接贴全角/CJK 字符」的写法，在 **macOS 自带 bash 3.2** 下会把全角字符首字节误判进变量名（`set -u` 报 `unbound variable`）。一律写 `${tbl}（`、`${integrity}）`。Linux bash 4/5 多字节感知不受影响，但为可移植统一加 `{}`。（本函数已实测修复 2 处） |
| `pragma_table_info('$tbl')` | 表值函数，查列是否存在；比解析 `sqlite_master.sql` 文本可靠。 |
| 备份含 `-wal`/`-shm` | 干净停止后一般无 WAL；但若容器被 kill，WAL 可能未 checkpoint。`-wal` 含真实事务（备份失败会 warn），`-shm` 只是 WAL 索引（失败无害）。用 if-block 而非 `A && B \|\| C`，避免日后把 `true` 改成 `warn` 时误报。 |
| 改前 `PRAGMA integrity_check` | 库已损坏则不在坏页上 DROP/ALTER（根因报告修复时也先跑了 integrity_check）。非 `ok` 即 die，此时备份已生成。 |
| 空表才 DROP | DROP 让 schema 的 `CREATE TABLE IF NOT EXISTS` 按 canonical 定义重建（STRICT + agent_id + 4 索引），最干净。有数据必须 ALTER。 |
| 全部 `\|\| die` | 在 `set -Eeuo pipefail` 下，任何一步失败立即中止，不带伤升级。函数**内部已 fail-fast**（失败即 `die` 非零退出），故调用点写 `pre_fix_state_db_schema ...` 不带 `\|\| die` 也安全；但补上 `\|\| die "..."` 更符合两个脚本「每个外部调用都显式兜底」的既有风格，无害。 |

---

## 五、可复用资产（两个项目各自提供）

`pre_fix_state_db_schema` 只依赖 4 个日志函数，两个项目**都已有同名同签名实现**，直接可用（日志落盘行为略有差异，见下表「额外写 LOG_FILE」）：

| 资产 | explorer（`upgrade-openclaw.sh`） | FAQ-V2（`lib/common.sh`） |
|------|----------------------------------|---------------------------|
| `info/ok/warn/fail/die` | 行 75-79（脚本内联定义） | 行 50-54（`lib/common.sh`，额外写 LOG_FILE） |
| `die` 行为 | `fail` + `exit 1` | 相同 |
| 文件锁 | `acquire_lock`（如有） | `acquire_lock`（`lib/common.sh` 行 79） |
| 备份机制 | `backup-openclaw.sh` / `cp -a data workspace`（行 427-441 备份块） | `backup_data_volumes`（`lib/docker-helpers.sh` 行 197） |

> **结论**：函数体**零改动**即可在两个项目间移植；差异只在「配置变量」和「插入点」（见下两节）。

---

## 六、集成点 A：explorer（`scripts/openclaw-docker/upgrade-openclaw.sh`）

explorer 已有「stop → pre-migration → up」的显式窗口，预修插在 `docker compose stop` 之后、`run_pre_migration_doctor` 之前（这样 `doctor --fix` 才不会撞同一个 bug）：

```
行 755:  docker compose stop "$SERVICE_NAME"
          ── 在此处插入下面 1 行 ──
行 758:  run_pre_migration_doctor
行 760:  docker compose up -d --no-build "$SERVICE_NAME"
```

**插入内容（行 755 之后）：**
```bash
# 预修 state DB（beta.2 agent_id 迁移排序 bug），让后续 doctor --fix 不再撞错
pre_fix_state_db_schema "$PROJECT_DIR/data/state/openclaw.sqlite" "$STATE_DIR"
```

- DB 路径：`$PROJECT_DIR/data/state/openclaw.sqlite` = `/usrdata/openclaw-docker/data/state/openclaw.sqlite`
- 备份目录：`$STATE_DIR`（= `$PROJECT_DIR/.openclaw/upgrade-state/$RUN_ID`，行 197 已赋值）

---

## 七、集成点 B：FAQ-V2（`faq-analysis-platform/faq-analysis-platform/scripts/faq-v2-upgrade.sh`）

FAQ-V2 **没有** doctor 步骤，且 Phase 4 用 `compose_recreate`（stop+start 合一），没有现成的停止窗口。因此需要把 `phase4_switch()` 里的 recreate **拆开**：先 `stop` → 预修 → 再 `recreate`。

> 这也契合 FAQ-V2 的运维哲学「不把 `doctor --fix` 加入自动化」——这里用**外科式 raw-sqlite3 预修**替代 doctor，只修这一个阻塞表，其余迁移交给新网关启动时自己完成。

**当前 `phase4_switch()`（行 328-339）：**
```bash
phase4_switch() {
    section "Phase 4: 切换容器"
    compose_update_image_tag "$NEW_IMAGE_TAG" || die "compose 更新失败"
    info "force-recreate 容器..."
    compose_recreate || die "compose recreate 失败"
    container_wait_healthy "$CONTAINER_NAME" "$HEALTH_TIMEOUT" || die "容器未达到 healthy"
    PHASE_DONE="phase4"
}
```

**改为（插入 stop + 预修 2 步）：**
```bash
phase4_switch() {
    section "Phase 4: 切换容器"

    compose_update_image_tag "$NEW_IMAGE_TAG" || die "compose 更新失败"

    # ── 新增：停旧容器 → 预修 state DB（beta.2 agent_id 迁移排序 bug）──────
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
```

- DB 路径：`$PROJECT_DIR/openclaw-data/state/openclaw.sqlite` = `/usrdata/faq-v2/openclaw-data/state/openclaw.sqlite`（注意 FAQ-V2 是 `openclaw-data/`，explorer 是 `data/`）
- 备份目录：`$BACKUP_DIR`（Phase 2 已赋值为 `$PROJECT_DIR/backup/upgrade-$RUN_ID`）
- `compose_run stop`：`lib/docker-helpers.sh` 行 327 已定义（`docker compose -f ... stop`），但**不像 `compose_up/down/recreate` 那样自带 `tee -a "$LOG_FILE"`**，故调用点补 `2>&1 | tee -a "$LOG_FILE"` 让停止输出落盘。停止后 `compose_recreate`（`up -d --no-build --force-recreate`）会用新 tag 重建并启动。
- 函数定义放哪：**推荐放 `lib/common.sh` 末尾**（`faq-v2-upgrade.sh` / `faq-v2-rollback.sh` / `faq-v2-verify.sh` 三个脚本都 source 它，放一处全局可用；日志函数 `info/ok/warn/die` 也在该文件，同文件内聚）。不建议放 `faq-v2-upgrade.sh` 顶部——那样 rollback/verify 复用时得再拷一份。

---

## 八、两个项目差异对照表

| 维度 | explorer | FAQ-V2 |
|------|----------|--------|
| 脚本 | `tools/netopt/scripts/openclaw-docker/upgrade-openclaw.sh` | `faq-analysis-platform/faq-analysis-platform/scripts/faq-v2-upgrade.sh`（注意**双层嵌套**） |
| `PROJECT_DIR` | `/usrdata/openclaw-docker` | `/usrdata/faq-v2` |
| state DB 路径 | `data/state/openclaw.sqlite` | `openclaw-data/state/openclaw.sqlite` |
| 容器名 | `openclaw-explorer` | `FAQ-V2` |
| 日志函数来源 | 脚本内联（行 75-79） | `lib/common.sh`（行 50-54） |
| 有无 doctor 步骤 | 有（`run_pre_migration_doctor`） | **无** |
| 停止窗口 | 现成（行 755 `compose stop`） | 需拆开 `compose_recreate`，加 `compose_run stop` |
| 踩坑表现 | 死在 `doctor --fix` | 新容器 crash-loop / 健康超时 → 自动回滚 |
| 备份目录变量 | `$STATE_DIR` | `$BACKUP_DIR` |
| **预修函数体** | **完全相同（零改动）** | **完全相同（零改动）** |

---

## 九、测试方案（scratch DB，不碰生产）

在宿主机用临时目录构造 5 种场景，验证函数各分支（**全程不碰生产库**）。先把 `pre_fix_state_db_schema` 及 4 个日志函数定义/source 进来，再跑：

```bash
set -Eeuo pipefail   # 与目标脚本一致，让未捕获的错误立即暴露

T=$(mktemp -d) || { echo "mktemp 失败" >&2; exit 1; }
DB="$T/openclaw.sqlite"
command -v sqlite3 >/dev/null || { echo "无 sqlite3" >&2; exit 1; }

# 场景 1：表不存在 → 应 info 跳过
sqlite3 "$DB" "CREATE TABLE other(x);"
pre_fix_state_db_schema "$DB" "$T"   # 期望: "表 managed_outgoing_image_records 不存在"

# 场景 2：表存在但已含 agent_id → 应 info 跳过（模拟上游已修复）
sqlite3 "$DB" "CREATE TABLE managed_outgoing_image_records(session_key TEXT, agent_id TEXT);"
pre_fix_state_db_schema "$DB" "$T"   # 期望: "已含 agent_id 列"

# 场景 3：表缺列且 0 行 → 应 DROP（模拟 explorer/FAQ-V2 现状）
sqlite3 "$DB" "DROP TABLE managed_outgoing_image_records;"
sqlite3 "$DB" "CREATE TABLE managed_outgoing_image_records(session_key TEXT, created_at INTEGER);"
pre_fix_state_db_schema "$DB" "$T"   # 期望: "已 DROP 空表"
sqlite3 "$DB" "SELECT count(*) FROM sqlite_master WHERE name='managed_outgoing_image_records';"  # 期望 0

# 场景 4：表缺列但有数据 → 应 ALTER 加列且数据保留
sqlite3 "$DB" "CREATE TABLE managed_outgoing_image_records(session_key TEXT, created_at INTEGER);"
sqlite3 "$DB" "INSERT INTO managed_outgoing_image_records VALUES('k1', 123);"
pre_fix_state_db_schema "$DB" "$T"   # 期望: "已加 agent_id 列（保留 1 行）"
sqlite3 "$DB" "SELECT count(*) FROM pragma_table_info('managed_outgoing_image_records') WHERE name='agent_id';"  # 期望 1
sqlite3 "$DB" "SELECT session_key FROM managed_outgoing_image_records;"  # 期望 k1（数据还在）

# 场景 5：表存在但列被改名（模拟上游把 agent_id 改成 agent_uuid）→ 应 ALTER 加 agent_id（冗余列），不报错
sqlite3 "$DB" "DROP TABLE managed_outgoing_image_records;"
sqlite3 "$DB" "CREATE TABLE managed_outgoing_image_records(session_key TEXT, agent_uuid TEXT);"
sqlite3 "$DB" "INSERT INTO managed_outgoing_image_records VALUES('k2','u1');"
pre_fix_state_db_schema "$DB" "$T"   # 期望: "已加 agent_id 列（保留 1 行）"——冗余列，但不报错、不丢数据
sqlite3 "$DB" "SELECT count(*) FROM pragma_table_info('managed_outgoing_image_records') WHERE name='agent_uuid';"  # 期望 1（原列还在）

# 幂等性：场景 3/4 再跑一遍 → 应变为「已含 agent_id 列」跳过
# 备份：每次真正修改后，$T 下应有 openclaw.sqlite.pre-fix
rm -rf "$T"
```

**端到端（生产，低峰期）**：先 `--dry-run`（FAQ-V2 支持）确认预检通过；真正升级时观察日志应出现 `pre-fix: 已 DROP 空表 ...`，随后新容器健康、无 `agent_id` 报错。

---

## 十、兼容性分析（上游修复后如何演进）

| 上游状态 | 本函数行为 | 是否需改脚本 |
|----------|-----------|--------------|
| beta.2（bug 未修） | 检测到缺列 → DROP/ALTER 预修 | 否 |
| beta.3+（**已修** bug：迁移先补列再建索引，**保留 `agent_id` 列名**） | 新网关启动后表里已有 `agent_id`；下次升级时函数检测到列已存在 → **no-op** | **否（自动兼容）** |
| 全新部署（无旧表） | 表不存在 → no-op | 否 |
| 上游把**表**改名/删了 | 函数找不到该表 → **真 no-op**（不会误伤新 schema） | 否 |
| 上游把**列**改名/删了（如 `agent_id`→`agent_uuid`，或新索引不再引用 `agent_id`） | 表仍在、但检测不到 `agent_id` → 空表走 DROP（无害，schema 按新定义重建）；**有数据走 `ALTER ADD COLUMN agent_id`，产生一个无害冗余列——不是 no-op** | 否（但见下方说明） |

**核心优势**：因为判定 keyed 在「DB 实际状态」而非「版本号」，上游修复后本函数**自动失效为 no-op**，无需任何改动——这正回答了「上游修复后脚本如何兼容」。

> ⚠️ **「自动 no-op」的成立前提**：上游修复时**保留 `agent_id` 这个列名**、只调整迁移顺序（先补列再建索引）。这是最可能的修法（列名已被索引和代码引用，改名成本高）。
>
> 若上游**改了列名**（小概率）：本函数不会报错、也不会阻断升级，但行为分两种——
> - **空表**：DROP 后由新 schema 按 canonical 定义重建（含新列名），**完全无害**。
> - **有数据**：`ALTER ADD COLUMN agent_id` 会多加一个新 schema 用不到的冗余列。冗余列本身无害；唯一理论风险是若新 schema 的 STRICT 重建用 `INSERT ... SELECT *`（而非显式列清单），多一列会导致列数不匹配。**OpenClaw 实际用显式列清单重建**（见根因报告 STRICT 重建段），故实际无害。真遇到时，删掉该冗余列即可：`ALTER TABLE ... DROP COLUMN agent_id;`

---

## 十一、边界情况与风险

| 情况 | 处理 | 风险等级 |
|------|------|----------|
| 容器未停就调用 | **不允许**——文档明确要求在停止窗口调用；脚本集成已保证 | 高（已规避） |
| 表有数据 | ALTER 加列（`ADD COLUMN ... TEXT`，可空、无默认值，SQLite 允许） | 低 |
| WAL 未 checkpoint（容器被 kill） | 备份含 `-wal`/`-shm`；sqlite3 打开时会先 replay WAL 再 DROP/ALTER | 低 |
| DB 被占用（`database is locked`） | 另一个宿主机进程持有 SQLite 读/写锁时，任何 `sqlite3` 读写都会报 `database is locked` → `|| die` 中止（**不会**带伤修改）。排查：`fuser "$db"` 或 `lsof "$db"` 找出持锁进程（常见是漏停的容器/残留 doctor），停掉后重跑 | 中 |
| 宿主机无 sqlite3 | warn 跳过，不阻断（但 beta.2 升级会踩坑，需手工补） | 中 |
| 姊妹 bug `#110237`（`gateway_restart_handoff` REAL→INTEGER） | **本函数不处理**（原因见表下说明）。FAQ-V2 预检该表 0 行不会踩；若别的环境踩到，需另写同模式预修（清空该表或修正小数时间戳） | 中 |
| DROP 后 beta.2 仍失败 | 说明还有别的缺列旧表——用根因报告「七、#5 通用排障方法」全量核对 121 个索引 | 低 |
| 备份目录不可写 | `cp -a` 失败 → `die`，不带着无备份的状态修改 | 低（已规避） |

> **为什么 `#110237` 不并进同一个函数一起修？** 单一职责：一个预修函数只管一张表的一个已知问题。若把多张表（`managed_outgoing_image_records` + `gateway_restart_handoff` + 未来更多）塞进同一函数，对其中一张表的误判（比如行数判断错、列类型判断错）会**连带影响另一张表**的修复，排障时也分不清是哪张表出的问题。每个 bug 一个独立的、可按 DB 状态判定的小函数，需要哪个调哪个——这也是「通用排障方法」（根因报告七、#5）推荐的粒度。

---

## 十二、移除策略

上游发布修复版本（预期 beta.3 或正式版）并确认稳定后：

1. 本函数会因「列已存在」自动 no-op，**留着也无害**（每次升级多一次 DB 状态检查，开销可忽略）。
2. 若要彻底移除：删掉函数定义 + 两处调用点（explorer 行 755 后 1 行；FAQ-V2 `phase4_switch` 里 stop+预修 2 行，并把 `phase4_switch` 恢复为直接 `compose_recreate`）。
3. 建议**保留到上游修复版（预期 `2026.8` 正式版）发布、并在本环境稳定跑完至少一次升级之后**再移除，以防回退到 beta.1/beta.2 时再次需要。在此之前留着零成本（no-op）。

---

## 十三、相关文档

- 根因分析：[`2026-07-18-openclaw-beta2-upgrade-agent-id-migration.md`](./2026-07-18-openclaw-beta2-upgrade-agent-id-migration.md)
- 运维 handoff：[`../handoff-2026-07-16-openclaw-ops.md`](../handoff-2026-07-16-openclaw-ops.md)
- explorer 升级脚本：`../../scripts/openclaw-docker/upgrade-openclaw.sh`
- FAQ-V2 升级脚本：`<faq-analysis-platform>/scripts/faq-v2-upgrade.sh`（+ `scripts/lib/common.sh`、`scripts/lib/docker-helpers.sh`）
