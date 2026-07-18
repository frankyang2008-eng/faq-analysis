# 会话读取 JSON→SQLite 迁移 · 实现方案与计划（v1.0）

> **日期**：2026-07-18
> **状态**：✅ 已实现并通过全量测试（`npm test` 460/460 绿，25 suites）；本文档保留原设计，落地差异见下方「实施状态」
> **适用项目**：`faq-analysis-platform`（FAQ-V2 Node 编排层；实时/历史会话功能在此仓库）
> **上游环境**：OpenClaw `2026.7.2-beta.2` (build 54d98a4) —— 服务器 115.191.54.21 已运行
> **前置审计**：`docs/audit/2026-07-17-session-sqlite-migration-audit.md` v1.1（证据台账 + 4 维度 review + G-a/G-b/G-c 服务器实测），本方案为其**实现落地**，不重复举证。
> **关键决策（本次定案）**：
> - L3（实时）取数 = **直读 `trajectory_runtime_events` 表**（python3 只读 WAL，seq 游标），非 `tail --follow`。理由见 §3.2。
> - L1/L2 走官方 CLI（`sessions list --json`）；L2 详情直读 `transcript_events` 表；直读 SQLite 用于 L2/L3/L4。
>
> **实施状态（P0-B 复验后的落地差异）**：
> - **游标简化**：runtime 表 PK=(session_id, seq)，seq 按 session 单调，游标降为 `{seq}`（原设计的 (run_id, seq) 复合游标无必要）。
> - **L2 免适配器**：`export-trajectory` 在 beta.2 已移除、`transcripts` CLI store 返回空；改为直读 `transcript_events`，其事件已是前端可渲染形状（message/model_change/session），故 **删除 `trajectoryAdapter` + LRU 缓存 + 磁盘治理**（原 P3 简化）。
> - **L4**：`_startWatcherPolling` 由「文件 watcher」重写为「runtime SQLite 轮询器」，复用 `sessionStore.pollRuntimeOnce` 填 `state.watcherTerminal`，短路/快照机制不变。
> - **死代码清理**：删除 `trajectoryAdapter.js`、runner 内 `.jsonl` 预览段与 `TRAJECTORY_BASE_DIR`、失效的 `GET /:taskId/session`（`sessions tail` 在 beta.2 不可用，前端未使用）。
>
> **⚠️ L3 实时数据源修订（2026-07-18 真实 E2E 暴露，已修复并线上验证）**：
> - 原设计（§3.2/§4.3）假设 L3 实时事件写入 `trajectory_runtime_events`。**真实 E2E 证伪**：beta.2 gateway 驱动的运行期会话把实时事件**增量追加到 `transcript_events`**（实测持续增长），而 `trajectory_runtime_events` 对 gateway 会话**恒空**（全库仅少量旧 TUI 遗留行）。→ 原 `/stream` 读空表，SSE 永远推 0 事件。
> - 同时 `session_entries.status` / `sessions.status` 运行结束后**不翻转**（恒为 running），原基于 status 的终态判定永不触发。
> - **修复**：`stream.js` 的 `/stream` 改用 `readTranscriptEvents`（seq 游标增量）作为实时源；终态改用 **FAQ 侧 `meta.status`**（`metaToTerminal`：completed→success / runtimeExitedAt·failCategory→失败 / analyzing→继续轮询），不再依赖 session SQLite status。终态判定前再冲刷一次尾部避免漏事件。
> - **线上验证**：task-20260718-003 E2E 全通过 —— SSE 实时推 42 条 trajectory + `terminal{category:success}`，3 文件产出齐全，L1/L2/L4 复验正常。新增 `tests/unit/streamTranscript.test.js`（9 单测），全量 `npm test` 469/469 绿。

---

## 0. 一句话结论

`.jsonl` 已归零，SQLite 是唯一真相源。**症状**：历史会话 tab 全空、实时会话 tab 卡在"实时同步中"永不出事件（截图），根因是三条读路径全部 key 在已不存在的 `.jsonl` 文件上。**方案**：新建一个数据访问适配层（`sessionStore`），把 L1 列表 / L2 详情改走官方 CLI + 适配器 + 缓存；L3 实时改为直读 `trajectory_runtime_events`（结构化、格式同旧 `.jsonl`，`classifyTerminal` 免改）；L4 终态"新鲜"走 runtime 事件、"历史"回落 `session_entries.status` + 落库时写入 `meta.json` 终态快照。删除 `.jsonl` fs 死代码，纯事件解析函数迁入 adapter。

---

## 1. 背景与根因（复核确认，非重新举证）

### 1.1 失效链路（代码定位）

| 链路 | 失效点（file:line） | 现象 |
|------|--------------------|------|
| L3 实时 SSE | `stream.js:53` → `trajectoryWatcher.findTrajectoryBySessionKey()` 扫 `sessions/*.jsonl`，恒 null → 从不 `subscribe` | 前端 EventSource 连上（`connected`→"实时同步中"）但**永不收到 `trajectory` 事件**，转录区恒空（截图） |
| L2 历史详情 | `stream.js:112` `/trajectory` `fs.createReadStream` 读 `.jsonl` | 找不到文件 → `events:[]` → "分析结果/实时会话"历史区空 |
| L1+详情 | `session.js:24` `/session` 用 `sessions tail --tail 100`（**无 `--json`/`--follow`**） | 对 done 会话返回空（beta.1 已实测，beta.2 未变） |
| 状态推断 | `helpers.js:7/10` `inferSessionState` 依赖 `matchedSession.ageMs`/`abortedLastRun` | `sessions list --json` 无这两字段 → analyzing 任务恒判"活跃 0 秒"，stalled 永不触发 |
| L4 终态细分 | `openclawRunner.js:519` `_startWatcherPolling` 挂文件 watcher → `state.watcherTerminal` | watcher 永不挂载 → `failCategory`/`failReason` 细分静默丢失（完成判定不受影响，走 `fileManager.checkOutput`，见审计 C1） |

> 截图里"任务未在运行，无法发送消息"是**已完成任务禁用输入框的正常态**，非本 bug；本 bug 是其上方转录区恒空。

### 1.2 beta.1 → beta.2 的影响边界

- beta.2 升级失败根因是**共享状态库 `state/openclaw.sqlite` 的迁移排序 bug**（`managed_outgoing_image_records` 缺 `agent_id` 列），见 `docs/reports/2026-07-18-openclaw-beta2-upgrade-agent-id-migration.md`。**该 bug 属状态库 schema，与会话事件模型无关。**
- 会话数据仍在**每 agent 独立库** `agents/<agentId>/agent/openclaw-agent.sqlite`（`transcript_events` + `trajectory_runtime_events`），模型与 beta.1 一致。
- ∴ 审计 v1.1 在 beta.1 (a911e58) 上验证的 G-a/G-b/G-c 结论**继续成立**；但本方案把"beta.2 上重跑 G-a/G-b/G-c"列为**实现前置门槛**（§10），因为审计是在 beta.1 上跑的。

---

## 2. 目标与非目标

**目标**
- G1 历史会话列表/详情、实时会话 tab 恢复到 `.jsonl` 时代的信息量（含终态细分）。
- G2 读取路径统一，屏蔽 beta schema 波动；死代码清除。
- G3 无子进程僵尸/孤儿、无磁盘泄漏、无 HTTP worker 卡死。

**非目标**
- 不逆向 Gateway 私有 RPC/WS（审计已证伪）。
- 不改 OpenClaw 完成判定契约（3 文件 output 仍是完成真相源）。
- 不引入数据库到 FAQ-V2 自身（任务状态仍是 `meta.json`）。
- 不在镜像里新增 `sqlite3` CLI / `better-sqlite3` 原生驱动（用容器现成 `python3`）。

---

## 3. 架构决策

### 3.1 读取路径分工

| 链路 | 主路径 | 兜底 | 依据 |
|------|--------|------|------|
| L1 列表 | `sessions list --agent <id> --json` | — | 审计 §4.1；CLI 屏蔽 schema |
| L2 历史详情 | `export-trajectory --session-key <完整key> --workspace <可写唯一目录> --json` → 读 `events.jsonl` | — | 审计 §9.2b：`events.jsonl` = runtime+transcript 合并流，格式同旧 `.jsonl`，准 drop-in |
| **L3 实时** | **直读 `trajectory_runtime_events`**（python3 只读 WAL，`(seq,run_id)` 游标） | `session_entries.status` 轮询 | 本次定案：结构化、免解析文本、`classifyTerminal` 免改；避免 `tail --follow` 子进程僵尸（审计 M1/G-b）|
| L4 终态 | 新鲜：runtime 事件 `session.ended`/`model.completed` | 历史：`session_entries.status` + `meta.json` 终态快照 | 审计 §9.3：runtime 事件易失（跑完被保留策略清理），须落库快照 |

### 3.2 为什么 L3 选"直读表"而非 `tail --follow`

审计 §9.1/§9.2 实测：
- runtime 事件**格式与旧 `.jsonl` 完全一致**（`session.started/model.completed(messagesSnapshot.stopReason)/session.ended(status,aborted,terminalError)`）→ `parseChunk`/`classifyTerminal`/`extractLastStopReason` **纯解析逻辑零改**。
- `tail` **无 `--json`**（仅人类可读文本），实时结构化反而要重写解析；且 `tail --follow` 会 spawn 一个**独立会话组的孙进程**，容器 PID1=tini 不会因父进程被杀而级联清理 → **活体孤儿泄漏**，必须显式 `SIGTERM` 直接子进程才能级联。风险面大。
- 直读表：只读 WAL 在写负载下实测零 `SQLITE_BUSY`（G-c，59 次连续读 ERR=0），短开短闭、无常驻子进程。
- **代价（已知并接受）**：runtime 事件是**分批/收尾刷入**（G-c freshness 陷阱），轮询有秒级可感延迟；轮询间隔定 1.5s，对"实时观看 agent 思考"够用（本就非逐 token 流）。

### 3.3 数据访问收口：新建 `sessionStore` 适配层

现状三条读路径各自造轮子（stream 路由内 fs、trajectoryWatcher 自有 fs 栈、runner watcher 轮询）。本方案**新建单一模块** `src/services/sessionStore.js` 作为唯一数据访问点，对上暴露稳定语义、对下封装 CLI + SQLite：

```
sessionStore
├── listSessions(agentId)              → L1（CLI list --json，字段规范化）
├── getTranscript(agentId, sessionKey) → L2（CLI export-trajectory → adapter → LRU 缓存）
├── streamRuntime(agentId, sessionKey, onEvent, onTerminal) → L3（直读 runtime 表，游标轮询）
├── getStatus(agentId, sessionKey)     → L4 历史（session_entries.status）
└── (内部) sqliteReader / cliRunner / trajectoryAdapter
```

`openclawExec()` 保留为 CLI 单点；SQLite 只读走内部 `sqliteReader`（python3 shell-out）。

---

## 4. 分层实现设计

### 4.1 L1 历史列表（低风险）

- 源：`sessions list --agent <id> --json`（实测字段：`key/sessionId/status/model/updatedAt/sessionFile`）。
- 改 `session.js#/agent-info`、`helpers.js`：
  - `ageMs` **改客户端/服务端由 `Date.now() - Date.parse(updatedAt)` 计算**，不再依赖服务器相对值（缺失即恒 0 的 bug）。
  - `abortedLastRun` 缺失 → 由 `status ∈ {failed,killed,timeout}` 派生。
  - `thinkingLevel/modelProvider` 缺失 → 允许为 null，前端降级展示，不因缺失报错。
- `inferSessionState`：用新 `ageMs` 计算 + `status` 派生，恢复 processing/stalled/failed 判定。

### 4.2 L2 历史详情（中风险）

- 源：`export-trajectory --session-key <完整key> --workspace <唯一可写目录> --json` → 读 `outputDir/events.jsonl`。
- 硬前提（审计 §9.2b）：
  - `--session-key` 传**完整 key** `agent:<agentId>:<sessionKey>`（短 key 报 "No sessions found"）。
  - `--workspace` 指**可写目录**（`/app` 只读会 `EACCES`）→ 用 `/tmp/.openclaw/trajectory-exports/<uuid>`。
- **`trajectoryAdapter`（新建）**：把 export 的 `events.jsonl` 规范化为前端事件模型。审计 §4.2 明确这是**事件形状拆合**，非改名：
  - `tool.call`/`tool.result` 从顶层独立事件（旧 `.jsonl` 亦是顶层）→ 保持。
  - `assistant.message`/`user.message` → 折叠为 `{type:'message', role}`。
  - `session.model_change`/`thinking_level_change`/`custom` → `system`。
  - `schemaVersion` 硬校验：`manifest` 非 `openclaw-trajectory` v1 → **fail-loud**（不静默降级）。
- **缓存**：进程内 LRU `sessionId → {updatedAt, adaptedEvents}`，上限 ~50 会话/50MB；失效键 = L1 列表的 `updatedAt`（终态 transcript 不可变 → 永久命中；运行中会话不走此路径，走 L3）。
- **磁盘治理**：export → 读入内存 → `finally rm -rf <uuid目录>`；进程启动时 + 低频定时器按 mtime 兜底扫除 `trajectory-exports/`（防 SIGKILL 漏删）。
- 改 `stream.js#/trajectory`：从"读 .jsonl"改为"`sessionStore.getTranscript()`"。

### 4.3 L3 实时（本次核心，直读 runtime 表）

- **DB 路径**：`${OPENCLAW_AGENTS_DIR||$HOME/.openclaw/agents}/<agentId>/agent/openclaw-agent.sqlite`（WAL，附 `-wal/-shm`）。
- **session_id 解析**：先 `session_routes` 用 `session_key` 查 `session_id`（或从 L1 `list --json` 的 `sessionId` 拿，避免多一次查询）。
- **读取（python3 stdlib，只读 WAL）**：
  ```
  URI = file:<db>?mode=ro   # 只读，不阻塞 gateway、不损坏 WAL
  SELECT seq, run_id, payload FROM trajectory_runtime_events
   WHERE session_id = ? AND (run_id > ? OR (run_id = ? AND seq > ?))
   ORDER BY run_id, seq;
  ```
  - **游标 = `(run_id, seq)` 复合**（审计 M5：PK 含 run_id，重试运行 seq 会重置 → 必须 run_id 感知，否则重放/漏读）。
  - `payload` 即事件 JSON（格式同旧 `.jsonl` 单行），直接喂 `parseChunk`。
- **SSE 改造（`stream.js` + `sessionStore.streamRuntime`）**：
  - 删除 `findTrajectoryBySessionKey` + 字节偏移 `fs.statSync/readSync` 模型（trajectoryWatcher:240-268 整体作废）。
  - 共享 watcher 池键从 `trajectoryPath` 改为 `sessionKey`；生命周期从"定时器"改为"轮询器 + 引用计数"，`req.on('close')` 时 refCount 归零即停轮询（无子进程，无 kill 负担）。
  - 轮询间隔 1.5s；收到 `session.ended` → emit `terminal`（复用 `classifyTerminal`）后停轮询。
  - **空退出歧义处理**（审计 M7）：表查询 0 行分三态——① 会话 running 但事件未刷入（继续轮询）② 会话已 done 且 runtime 已被 prune（改读 transcript/终态，停轮询）③ 会话不存在（报错）。用 `session_entries.status` 判别，不做无限 3s 重试。
- **freshness**：轮询 SQLite 有秒级延迟（G-c），SSE 前端已有"实时同步中"状态提示，可接受。

### 4.4 L4 终态分类（分层取数）

- **新鲜终态**（任务刚跑完，runtime 事件尚在）：`openclawRunner` CLI 退出后，一次性 `sessionStore` 读该 `session_id` 的 runtime 事件 → `classifyTerminal`/`extractLastStopReason`（免改）→ 得 `{category, reason, stopReason}`。
- **落库快照（关键）**：把该终态**写入 `meta.json`**（`failCategory/failReason/terminalError/stopReason` + `terminalSnapshotAt`）。因 runtime 事件易失（跑完被清理），这份快照是**历史 L4 的持久真相**。
- **历史终态**（runtime 已被 prune）：优先读 `meta.json` 快照；无快照的旧任务回落 `session_entries.status`（粗粒度 done/failed/killed/timeout）。
- 改 `openclawRunner._startWatcherPolling`：从"文件 watcher"改为"CLI 退出后一次性 runtime 读 + 快照"，或运行期用 L3 轮询器复用（二选一，倾向前者——更简单，完成判定本就在 `checkOutput` 收口，终态只需退出后补一刀）。

---

## 5. 文件改动清单

| 文件 | 动作 | 说明 |
|------|------|------|
| `src/services/sessionStore.js` | **新建** | 数据访问收口（L1-L4） |
| `src/services/trajectoryAdapter.js` | **新建** | export events.jsonl → 前端事件模型 + schemaVersion 守卫 |
| `src/services/sqliteReader.js` | **新建** | python3 shell-out 只读 WAL 查询封装（超时、只读 URI、游标） |
| `src/services/trajectoryWatcher.js` | **改造** | 删 `findTrajectoryBySessionKey`/字节游标/文件 tail；保留 `parseChunk`/`classifyTerminal`/`extractLastStopReason`/`buildTerminalEmitPayload`（迁移语义至 adapter/store 复用） |
| `src/routes/tasks/stream.js` | **改造** | `/stream` 走 `sessionStore.streamRuntime`；`/trajectory` 走 `sessionStore.getTranscript` |
| `src/routes/tasks/session.js` | **改造** | `/session` 弃 `sessions tail`，走 `getTranscript`（或 `list`）；`/agent-info` 字段映射修正 |
| `src/routes/tasks/helpers.js` | **改造** | `inferSessionState` 用 `updatedAt` 算 `ageMs` + `status` 派生 `abortedLastRun` |
| `src/services/openclawRunner.js` | **改造** | `_startWatcherPolling` 改 runtime 读 + `meta.json` 终态快照 |
| `public/js/app.js` | **小改** | 事件模型若微调则同步；空退出提示文案 |
| `tests/**` | **新增** | adapter golden fixture + sqliteReader 单测 + live 集成（默认跳过） |
| `Dockerfile.v2` | **不改** | 复用容器现成 `python3`，零镜像改动 |

---

## 6. 横切治理

- **超时**（G-e）：`openclawExec` 与 `sqliteReader` 每次调用强制 per-call 超时（CLI 10-15s、SQLite 读 5s），挂起不卡 HTTP worker。
- **游标**（G-g）：`(run_id, seq)` 复合游标；单测覆盖"重试运行 seq 重置"不漏读/重放。
- **并发**（G-d）：每会话独立轮询器 + `session_key` 唯一性校验；2+ 并发任务游标不串扰。
- **磁盘**（G-f）：export 唯一目录 + `finally` 删除 + 启动/定时兜底扫除。
- **只读安全**（G-c）：`file:...?mode=ro`，禁用 `immutable/nolock`；连接短开短闭。
- **fail-loud**：schemaVersion 未知、DB 路径缺失、CLI 非零退出 → 显式错误码（前端可提示"实时数据不可用"），不伪装 200+空。

---

## 7. 灰度与死代码

- **feature flag**：`ENABLE_TRAJECTORY_WATCHER` 复用/更名为 `SESSION_SOURCE=sqlite|legacy`，默认 `sqlite`；出问题可回 `legacy`（但 legacy 已零文件，回退仅为紧急止血）。
- **死代码删除**（审计 §8）：`.jsonl` fs 访问路径（`findTrajectoryBySessionKey`、字节游标 tail、`stream.js` 内 `createReadStream`）删除，不保留常驻双源 shim；靠 git 回滚 + 契约快照测试兜底。

---

## 8. 测试策略

- **adapter golden（进 CI，离线）**：提交真实 `list --json` / `export-trajectory` bundle / runtime 事件样本 + 记录 `schemaVersion`；单测 adapter 解析→映射→断言。
- **sqliteReader 单测**：用临时 SQLite 造 `trajectory_runtime_events`，验游标、run_id 重置、只读 URI、超时。
- **live 集成**（`RUN_OPENCLAW_INTEGRATION=1`，默认跳过，经隧道/服务器手动跑）：断言 live schema 仍匹配 fixture（漂移探测器）。
- 遵守 `AGENTS.md`：`tests/` 下、`testTimeout` 内；改 `src/` 后 `npm test`。

---

## 9. 分阶段落地计划

| 阶段 | 内容 | 出口标准 |
|------|------|---------|
| P0 前置 | beta.2 上重跑 G-a/G-b/G-c（§10）；确认 DB 路径/表/列 | 3 gate PASS，无阻断未知 |
| P1 | `sqliteReader` + `sessionStore` 骨架 + 单测 | 只读查询通过、游标正确 |
| P2 (L1) | `list --json` 字段映射 + `helpers` 状态推断修复 | 历史列表/状态恢复 |
| P3 (L2) | `trajectoryAdapter` + `getTranscript` + 缓存 + 磁盘治理 | 历史详情 tab 恢复、golden 通过 |
| P4 (L4) | runner 退出后 runtime 读 + `meta.json` 终态快照 | 失败细分恢复、历史终态可查 |
| P5 (L3) | `streamRuntime` 轮询器 + SSE 改造 + 空退出歧义 | 实时 tab 出事件、G-d/G-g 通过 |
| P6 | 删死代码 + `Dockerfile.v2` 复核 + 全量测试 + 部署验证 | `npm test` 绿、E2E fixture 端到端通过 |

> 注：本文不写代码；批准后按阶段实现，每阶段 `npm test` + 关键路径人工验证。

## 10. 剩余 gate（实现前/早期必过）

- **beta.2 复验 G-a/G-b/G-c**（审计在 beta.1 跑）：真实 FAQ 任务确写 `trajectory_runtime_events`；写负载下只读并发零 BUSY；DB 路径/表结构不变。
- **G-d** 2+ 并发实时任务隔离、游标无串扰。
- **G-e** `openclawExec`/`sqliteReader` 超时不卡 worker。
- **G-f** 重复 L2 视图 + 崩溃不留孤儿导出目录。
- **G-g** `run_id` 感知游标重试无漏读/重放。

## 11. 回滚

- 每阶段独立 commit；出问题 `git revert` 该阶段。
- `SESSION_SOURCE=legacy` 紧急开关（仅止血，legacy 已无数据）。
- 不触碰服务器数据/容器（`AGENTS.md`：任务运行时只读查询）；部署走 `docker-compose.v2.yml` 标准流程。

---

## 附 A：严格 Review（5 维度 + 自评 + 残留风险）

| 维度 | 评级 | 说明 |
|------|------|------|
| 技术可行性 | ✅ | L1-L4 均有审计实测背书；L3 直读表 = 审计 G-a/G-c 已过的路径，`classifyTerminal` 免改 |
| 风险鲁棒性 | ⚠️→✅ | 已纳入 M2-M7 全部缓解（超时/游标/并发/磁盘/空退出）；残留：runtime freshness 秒级延迟（已接受、有 UI 提示） |
| 架构可维护性 | ✅ | 数据访问收口 `sessionStore`，CLI/SQLite 双下游隔离；schemaVersion fail-loud + golden 契约测试防 beta 漂移 |
| 运维/性能 | ✅ | 零镜像改动（复用 python3）、无常驻子进程（规避 tini 孤儿）、只读 WAL 不停 gateway；L2 有 LRU 缓存降 CLI 冷启动税 |
| 证据充分性 | ⚠️ | 审计 G-a/G-b/G-c 在 **beta.1** 跑，beta.2 未复验 → **列为 P0 前置门槛**，不默认沿用 |

**自评分**：G1 覆盖 ✅ / G2 风险 ✅（残留 freshness 已知）/ G3 可维护 ✅ / G4 运维 ✅ / G5 证据 ⚠️（beta.2 复验待做）。

**残留风险与开放项**
1. **beta.2 未复验**（最高优先）：schema 表/列、runtime 事件写入行为须在 beta.2 上重跑 G-a/G-c 确认后方可编码。
2. **L3 freshness**：直读表有秒级批量刷入延迟；若产品要求"逐 token 级"实时，需回评 `tail --follow`（但要承担孤儿子进程治理）。当前判定：分析类任务无此需求。
3. **历史 L4 粒度**：无 `meta.json` 快照的**存量旧任务**只能回落 `session_entries.status`（丢 length-truncated/non-deliverable 细分）——不可逆（历史 runtime 已被 prune），仅影响历史回看，新任务不受影响。
4. **beta 契约漂移**：靠 adapter `schemaVersion` 守卫 + CI golden + live 漂移探测器；正式版发布后需回归。

---

## 附 B：关键命令 / 路径速查

| 目的 | 命令/路径 |
|------|-----------|
| 每 agent 会话库 | `<agents>/<agentId>/agent/openclaw-agent.sqlite`（WAL） |
| 共享状态库（与会话无关） | `<data>/state/openclaw.sqlite` |
| L1 列表 | `openclaw sessions list --agent <id> --json` |
| L2 导出 | `openclaw sessions export-trajectory --session-key agent:<id>:<key> --workspace /tmp/.openclaw/trajectory-exports/<uuid> --json` |
| L3 只读查询 | `python3` + `file:<db>?mode=ro` + `SELECT ... FROM trajectory_runtime_events WHERE session_id=? AND (run_id,seq)>(?,?)` |
| runtime 事件序列 | `session.started→trace.metadata→context.compiled→prompt.submitted→model.completed→trace.artifacts→session.ended` |
| 终态字段 | `session.ended.data.{status,aborted,terminalError,timedOut,idleTimedOut}`；`model.completed.data.messagesSnapshot[-1].stopReason` |

---

## 附 C：来源

- 审计：`docs/audit/2026-07-17-session-sqlite-migration-audit.md` v1.1（G-a/G-b/G-c 实测）。
- beta.2 升级根因：`docs/reports/2026-07-18-openclaw-beta2-upgrade-agent-id-migration.md`。
- 运维 handoff：`docs/handoff-2026-07-16-openclaw-ops.md`。
- 代码：`src/services/{trajectoryWatcher,openclawRunner}.js`、`src/routes/tasks/{stream,session,helpers,agent}.js`、`public/js/app.js`。
