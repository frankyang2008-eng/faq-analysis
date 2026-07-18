# OpenClaw 2026.7.2-beta.2 升级失败根因分析与修复报告

> **日期**: 2026-07-18
> **服务器**: 115.191.54.21
> **环境**: `/usrdata/openclaw-docker`（容器 `openclaw-explorer`）
> **升级路径**: 2026.7.2-beta.1 → **2026.7.2-beta.2** (build 54d98a4)
> **结果**: ✅ 已修复，网关健康运行于 beta.2
> **性质**: OpenClaw beta.2 自身的**迁移排序 bug**（非升级脚本问题，非 beta.1 FTS 触发器问题）

---

## 一、问题现象

用升级脚本 `scripts/openclaw-docker/upgrade-openclaw.sh` 升级到 beta.2 时失败：

1. 脚本流程：构建镜像 → 改写 compose/Dockerfile 到 beta.2 → `docker compose stop` → **pre-migration `openclaw doctor --fix`** → 切换容器 → 健康检查。
2. 脚本死在 **`doctor --fix` 这一步**：该命令报错、非零退出，脚本 `die` 中止。
3. 由于 compose 已被改写到 beta.2，之后容器以 beta.2 启动时**崩溃循环（crash-loop）**。

### 关键报错（循环死锁）

```
Failed migrating shared state database schema at /home/node/.openclaw/state/openclaw.sqlite:
    Error: no such column: agent_id
Config health-state write failed: ... has a legacy operator approval schema;
    run openclaw doctor --fix to migrate it.
Reason: OpenClaw startup migrations did not complete cleanly;
    refusing to report the gateway ready.
```

**死锁点**：网关提示「跑 `doctor --fix` 修复」，但 `doctor --fix` 撞上**同一个** `no such column: agent_id` 错误也非零退出 → 两者互相等待，都无法推进。

---

## 二、环境信息

| 项 | 值 |
|----|----|
| 容器 | `openclaw-explorer`（网关 = 容器主进程，`unless-stopped` 自动拉起） |
| 镜像 | `openclaw-explorer:2026.7.2-beta.2`（996MB） |
| bind mount | `/usrdata/openclaw-docker/data` → `/home/node/.openclaw` |
| 状态库 | `/usrdata/openclaw-docker/data/state/openclaw.sqlite`（6,914,048 字节） |
| 宿主机工具 | `python3` + `sqlite3`（`/usr/bin`）；容器内有 `python3` 但**无 `sqlite3` CLI** |
| 备份 | `/usrdata/openclaw-docker/data/state-backup-20260718-0735/openclaw.sqlite` |

---

## 三、分析过程（如何定位根因）

### 1. 排除误诊
最初怀疑是 beta.1 已知的 FTS 触发器 / compact 问题（见记忆 `openclaw-fts-trigger-noncanonical`）。**登服务器实测后排除**——本次是完全不同的新报错 `no such column: agent_id`，且发生在 schema 迁移阶段，与 FTS 触发器无关。

### 2. 定位失败点
- 升级状态目录里有 `pre-migration-doctor.log` 但**没有** `pre-migration-compact.log` → 确认脚本死在 `doctor --fix`，而非其后的 compact 步骤。
- `OPENCLAW_DEBUG=1 doctor --fix` 仍把错误捕获为 warning 返回（无堆栈），改为**人工追代码**。

### 3. 追 beta.2 迁移代码
文件：`dist/openclaw-state-db-K4tpu13S.js`
- `repairOpenClawStateDatabaseSchema()` 顺序：`repairAgentDatabasesCompositePrimaryKey` → `repairAuditEventsSchema` → `repairOperatorApprovalSchema` → `assertCanonicalStateSchemaShape` → `ensureAdditiveStateColumns` + `db.exec(OPENCLAW_STATE_SCHEMA_SQL)` + STRICT 重建。
- `repairOperatorApprovalKinds()`（~line 2924）**末尾先执行了一次** `db.exec(OPENCLAW_STATE_SCHEMA_SQL)`（line 2938）。
- 错误信息 `no such column: agent_id` 是 SQLite 原始报错 → 来自某个 `CREATE INDEX` 引用了表里不存在的 `agent_id` 列。

### 4. 锁定问题表
对线上库逐表核查 `agent_id` 列：

| 表 | agent_id 列 |
|----|------------|
| audit_events | ✅ 有 |
| commitments | ✅ 有 |
| cron_jobs | ✅ 有 |
| worker_session_placements | ✅ 有 |
| **managed_outgoing_image_records** | ❌ **缺失** |

### 5. 全量校验（确认唯一性）
提取完整 `OPENCLAW_STATE_SCHEMA_SQL`（60KB，121 个 `CREATE INDEX`），逐个核对索引引用的列是否存在于线上表：

```
PROBLEM INDEXES: 4
  workspace_path_aliases        -> <TABLE MISSING>   (正常，CREATE TABLE 会新建)
  workspace_attestations        -> <TABLE MISSING>   (正常，CREATE TABLE 会新建)
  managed_outgoing_image_records -> missing cols: agent_id   ← 唯一真实问题（×2 个索引）
```

**结论：全部 121 个索引里，只有 `managed_outgoing_image_records` 这一张表缺索引列。**

---

## 四、根因详解

**beta.2 的迁移排序 bug：**

1. `managed_outgoing_image_records` 是 **beta.1 时代的旧表**，缺少 beta.2 新增的 `agent_id` 列（还缺 `original_media_root`、`cleanup_pending`）。
2. `repairOperatorApprovalKinds()` 在 line 2938 **先**执行 `db.exec(OPENCLAW_STATE_SCHEMA_SQL)`，其中包含：
   ```sql
   CREATE INDEX IF NOT EXISTS idx_managed_outgoing_images_agent_session
     ON managed_outgoing_image_records(session_key, agent_id, created_at DESC, attachment_id);
   ```
3. 而补列的 `ensureColumn(db, "managed_outgoing_image_records", "agent_id TEXT")`（line 3917）排在**后面**的 `ensureAdditiveStateColumns` 阶段才执行。
4. `CREATE TABLE IF NOT EXISTS` 因表已存在而**跳过**（不会 ALTER 加列），于是索引建在还不存在的 `agent_id` 列上 → 抛 `no such column: agent_id` → 整个迁移中止。

**一句话**：补列操作（ensureColumn）排在建索引操作（schema exec）之后，时序颠倒，导致旧表升级时索引引用了一个还没被加上的列。

---

## 五、修复方案与步骤

该表 **0 行**（`SELECT count(*)` = 0），因此采用最干净的方案：**DROP 旧表，让 schema 的 `CREATE TABLE IF NOT EXISTS` 按 canonical 定义重建**（STRICT + `agent_id` + 全部 4 个索引）。零数据损失。

> ⚠️ **若该表有数据，DROP 不适用**，应改用 `ALTER TABLE ... ADD COLUMN`（见「七、后续建议」）。务必先查行数。

### 实际执行步骤

```bash
# 0. 备份（容器已停，库已 checkpoint，无 WAL/SHM）
cp -a /usrdata/openclaw-docker/data/state/openclaw.sqlite \
      /usrdata/openclaw-docker/data/state-backup-20260718-0735/openclaw.sqlite

# 1. 确认 0 行 + 完整性
sqlite3 $DB "SELECT count(*) FROM managed_outgoing_image_records;"   # 0
sqlite3 $DB "PRAGMA integrity_check;"                                 # ok

# 2. 修复：DROP 空旧表
sqlite3 $DB "DROP TABLE IF EXISTS managed_outgoing_image_records;"

# 3. 用 beta.2 镜像跑 doctor --fix（复刻升级脚本的 doctor_oneshot）
docker run --rm \
    -v /usrdata/openclaw-docker/data:/home/node/.openclaw \
    -v /usrdata/openclaw-docker/workspace:/home/node/.openclaw/workspace \
    -e HOME=/home/node \
    -e OPENCLAW_CONFIG_DIR=/home/node/.openclaw \
    -e OPENCLAW_WORKSPACE_DIR=/home/node/.openclaw/workspace \
    -e OPENCLAW_LOG_DIR=/home/node/.openclaw/logs \
    -e TZ=Asia/Shanghai \
    openclaw-explorer:2026.7.2-beta.2 \
    openclaw doctor --fix --non-interactive --yes
# → exit 0

# 4. 启动网关并验证健康
cd /usrdata/openclaw-docker && docker compose up -d --no-build
docker exec openclaw-explorer curl -s -m 3 http://127.0.0.1:18789/healthz
# → {"ok":true,"status":"live"}
```

> 说明：跳过了升级脚本里可选的 `compact` 步骤（维护操作，启动不需要；网关无它也健康）。

---

## 六、验证结果

| 验证项 | 修复前 | 修复后 |
|--------|--------|--------|
| `doctor --fix --non-interactive --yes` (beta.2) | ❌ 非零退出 | ✅ **exit 0** |
| `PRAGMA user_version` | 2 | ✅ **3**（strict-tables-v3 完成） |
| `managed_outgoing_image_records` | 旧 schema，缺 `agent_id`，非 STRICT | ✅ 重建为 STRICT，含 `agent_id` + 4 索引 |
| `operator_approvals` kind CHECK | 仅 `('exec','plugin')` | ✅ 含 `system-agent` |
| 新表 `workspace_path_aliases` / `workspace_attestations` | 不存在 | ✅ 已创建 |
| 网关版本 | beta.1（崩溃循环） | ✅ **OpenClaw 2026.7.2-beta.2 (54d98a4)** |
| healthz | 无法就绪 | ✅ `{"ok":true,"status":"live"}`，Docker `(healthy)` |
| 稳定性 | crash-loop | ✅ 持续运行无重启，日志无 migration/ready/error/agent_id 报错 |

`doctor --fix` 输出中剩余的告警均为**良性**：网关已停（预期）、ollama embeddings 提示（配置项）、service 未安装（容器内预期）。

---

## 七、后续建议

### 1. 若 `managed_outgoing_image_records` 有数据（非空）
DROP 会丢数据，改用加列方案（让后续 ensureColumn / STRICT 重建处理其余列）：
```sql
ALTER TABLE managed_outgoing_image_records ADD COLUMN agent_id TEXT;
-- 然后再跑 doctor --fix
```
**操作前务必先 `SELECT count(*)` 确认行数。**

### 2. 升级脚本无需修改
`upgrade-openclaw.sh` 行为**正确**——它如实地暴露了 beta.2 的迁移 bug，并非脚本缺陷。其 pre-migration doctor 设计（网关停止后跑一次性容器修复数据）是合理的。

### 3. 向上游反馈
这是 OpenClaw beta.2 的**迁移排序 bug**（ensureColumn 应在 schema exec 建索引之前执行，或对缺列的旧表先补列再建索引）。建议向 OpenClaw 官方报告，附本报告第四节根因。

> ⚠️ **注意区分上游 issue #110237**：`openclaw/openclaw#110237`（"Doctor upgrade fails on fractional restart handoff timestamps"）是**另一个** beta.1→beta.2 STRICT 迁移 bug——表 `gateway_restart_handoff` 的小数（REAL）时间戳塞不进 INTEGER 列，报 `cannot store REAL value in INTEGER column`，由 PR #110231 修复。它与本报告的 `agent_id` 缺列 bug **表象相似**（都让 doctor --fix 失败、user_version 卡 2）但**根因不同**（类型不匹配 vs 迁移排序），是两个独立 bug。

### 4. FAQ-V2 升级预检（2026-07-18，只读）
FAQ-V2 容器仍停 beta.1（`user_version=2`），将来升 beta.2 时：
- ⚠️ **会踩本报告的 `agent_id` bug**：`managed_outgoing_image_records` 存在、缺 `agent_id`、**0 行** → 升级窗口期停网关后用同样的 `DROP TABLE` 修复。
- ✅ **不会踩 #110237**：`gateway_restart_handoff` **0 行**、无 REAL 值 → STRICT 重建安全。

### 5. 通用排障方法（可复用）
遇到「`no such column: X` 导致迁移失败」类问题：
1. 提取目标版本的 `OPENCLAW_STATE_SCHEMA_SQL`；
2. 对所有 `CREATE INDEX ... ON tbl(cols)`，核对 `cols` 是否存在于线上 `tbl`（`PRAGMA table_info(tbl)`）；
3. 「表已存在但缺列」= 真实问题；「表不存在」= 正常（CREATE TABLE 会新建）；
4. 空表 → DROP 重建；有数据 → ALTER 加列。

---

## 八、关键命令速查

| 目的 | 命令 |
|------|------|
| 查表行数 | `sqlite3 $DB "SELECT count(*) FROM managed_outgoing_image_records;"` |
| 查表是否有某列 | `sqlite3 $DB "SELECT count(*) FROM pragma_table_info('<t>') WHERE name='agent_id';"` |
| 查表 schema | `sqlite3 $DB "SELECT sql FROM sqlite_master WHERE name='<t>';"` |
| 查 user_version | `sqlite3 $DB "PRAGMA user_version;"` |
| 完整性检查 | `sqlite3 $DB "PRAGMA integrity_check;"` |
| 一次性 doctor | 见「五」第 3 步 `docker run ... openclaw doctor --fix` |
| 网关健康 | `docker exec openclaw-explorer curl -s -m 3 http://127.0.0.1:18789/healthz` |
| 重启网关 | `docker restart openclaw-explorer` |

---

## 九、相关文档与记忆

- 运维 handoff：`docs/handoff-2026-07-16-openclaw-ops.md`（两容器架构、FAQ-V2 重启禁忌、FTS 触发器问题）
- 记忆 `openclaw-2026-7-2-beta2-agent-id-migration` — 本根因与修复（新增）
- 记忆 `openclaw-fts-trigger-noncanonical` — beta.1 FTS 触发器问题（本次已排除）
- 记忆 `openclaw-2026-7-1-migration-fatal` — 2026.7.1 迁移致命错误（legacy sidecar，不同问题）
- 记忆 `openclaw-ops-handoff-2026-07-16` — 运维操作手册

---

## 十、一句话总结

beta.1→beta.2 升级失败是 **OpenClaw beta.2 的迁移排序 bug**：补列（ensureColumn）排在建索引（schema exec）之后，导致旧表 `managed_outgoing_image_records` 上引用新列 `agent_id` 的索引建不出来，报 `no such column: agent_id`，网关与 `doctor --fix` 互相死锁。该表为空，**DROP 重建**后 `doctor --fix` exit 0，网关健康运行于 beta.2。升级脚本无 bug，建议向上游反馈此迁移时序问题。
