# 会话读取 JSON→SQLite 迁移 · Handoff 交接总结

> **日期**：2026-07-18
> **分支/提交**：`main` = `skill-optimization` = `e7f25fe`（本地与 `origin` 均已同步）
> **状态**：✅ 已实现并全量测试通过（`npm test` 469/469 绿，26 suites）；已同步生产容器（115.191.54.21 `/usrdata/faq-v2`）并完成 L1–L4 + E2E 实测
> **关联文档**：
> - 设计方案：`docs/plans/2026-07-18-session-sqlite-migration-plan.md`
> - 前置审计：`docs/audit/2026-07-17-session-sqlite-migration-audit.md`
> - 升级配套：`docs/reports/2026-07-18-openclaw-beta2-upgrade-agent-id-migration.md`、`docs/reports/2026-07-18-openclaw-upgrade-preflight-fix-design.md`

---

## 0. 一句话结论

OpenClaw 升级到 `2026.7.2-beta.2` 后，会话数据从 `trajectory.jsonl` 文件改为按 agent 的 `openclaw-agent.sqlite`，导致 FAQ-V2 的历史会话（L2）与实时会话（L3）读取全部失效。本次改造用 **python3 只读 SQLite** 重写了会话读取链路（L1 列表 / L2 历史 / L3 实时 SSE / L4 终态轮询），并把实时终态判定从「不可靠的 session 状态字段」改为「FAQ 侧 `meta.json` 状态」，全链路 TDD 覆盖并在生产实测通过。

---

## 1. 背景与问题根因

### 1.1 上游变更
OpenClaw `2026.7.2-beta.2`（build 54d98a4）不再把会话轨迹写入 `~/.openclaw/agents/<agentId>/sessions/*.jsonl`，改为写入按 agent 的 SQLite 库：

```
~/.openclaw/agents/<agentId>/agent/openclaw-agent.sqlite   (+ -wal / -shm)
```

FAQ-V2 原来的会话功能全部依赖 `trajectory.jsonl`（`trajectoryWatcher` 文件监听 + `sessions tail` CLI），升级后这些数据源要么不存在、要么 CLI 子命令被移除，导致：
- **L2 历史详情**：读不到任何事件。
- **L3 实时 SSE**：推送 0 条事件。
- **L4 终态轮询**：文件 watcher 永远等不到文件。

### 1.2 两个致命的隐藏坑（本次最关键的发现）

**坑 A — 实时事件写在哪张表？**
最初（审计阶段）假设 gateway 驱动的一次性（one-shot）运行会把实时事件写入 `trajectory_runtime_events`。**实测证伪**：
- gateway one-shot 会话的实时增量事件写入的是 **`transcript_events`**（运行过程中该表行数持续增长）。
- `trajectory_runtime_events` 对 gateway 会话**恒为空**（服务器上仅有 28 行，全是旧 TUI 交互会话的遗留）。

→ 若 L3 轮询 `trajectory_runtime_events`，实时推送永远是空。

**坑 B — 终态信号不可靠。**
`session_entries.status` / `sessions.status` 在 gateway 运行结束后**不会翻转**，始终停在 `running`。
→ 若依赖该字段判定「结束」，终态永远不触发，SSE 无法收口。

---

## 2. 设计决策

| 层 | 数据源（beta.2 修订后） | 关键决策 |
|----|------------------------|----------|
| **L1 会话列表** | 官方 `sessions list --json` | 字段 `updatedAt` 实测为 epoch-ms 数字（非 ISO），`abortedLastRun` 不稳定 → 新增 `normalizeSession()` 归一化并从 `status` 派生 |
| **L2 历史详情** | 直读 `transcript_events` | 事件已是前端可渲染形状（message/model_change/session），**无需适配器**；删除原 `trajectoryAdapter` + LRU 缓存 |
| **L3 实时 SSE** | 轮询 `transcript_events` 增量（seq 单游标） | 终态改由 **FAQ `meta.json`** 判定，完全不依赖 SQLite 内 session 状态 |
| **L4 终态轮询** | 轮询 `trajectory_runtime_events`（旁路只读） | 复用 `sessionStore.pollRuntimeOnce` 填 `state.watcherTerminal`；对 gateway 会话该表为空 → 该路径实际惰性，终态由 CLI-exit 主路径兜底 |

### 关键设计原则
- **只读访问**：用 `file:<db>?mode=ro` URI 打开，绝不写、不阻塞 gateway 的写、不损坏 WAL。
- **零镜像改动**：复用容器现成的 python3 stdlib `sqlite3`，不装 `better-sqlite3` / `sqlite3` CLI，避免 rebuild。
- **短开短闭**：每次查询独立 python3 子进程，5s 强制超时，用后即关，不拖垮 HTTP worker。
- **seq 单游标**：`transcript_events`/`trajectory_runtime_events` 两表 PK 均为 `(session_id, seq)`，`seq` 在同一 session 内全局单调递增（跨 run 不重置）→ 游标只需 `{seq}`，保证不漏读/不重放。
- **终态与 no-auto-fail 解耦**：`metaToTerminal()` 从 FAQ `meta.json` 派生终态（`meta.status=completed`→success；`runtimeFailed/runtimeFailedAt/runtimeExitedAt`→failCategory；`completedAt+failCategory`→不完整产物），不触碰「CLI 失败不自动置 failed」的既有不变量。

---

## 3. 代码实现清单

### 新增文件

**`src/services/sqliteReader.js`** — 只读 SQLite 访问底座
- `queryReadOnly(dbPath, sql, params, opts)`：参数化只读查询，走 python3 子进程（`execFile`，5s 超时，64MB maxBuffer），输出 JSON 行数组。
- `readSeqEvents(dbPath, table, sessionId, cursor)`：按 `seq > cursor.seq` 增量读事件表，逐行 `JSON.parse(event_json)`，单行解析失败不整体失败（容错损坏行）。
- `readRuntimeEvents` / `readTranscriptEvents`：分别读 `trajectory_runtime_events` / `transcript_events`。

**`src/services/sessionStore.js`** — 会话编排 + 路径解析
- `resolveDbPath(agentId)`：`<baseDir>/<agentId>/agent/openclaw-agent.sqlite`。
- `resolveSessionId(fullSessionKey, {query})`：先查 `session_routes`（权威路由表），未命中回落 `sessions` 表。
- `getTranscript(...)`：L2 编排 = session_key → session_id → 读 transcript。
- `pollRuntimeOnce(...)`：L4 单次 tick，扫描 `model.completed`/`session.ended` 判定终态；空退出时借 `session_entries.status` 做三态消歧（保留但对 gateway 会话惰性）。

### 修改文件

**`src/routes/tasks/stream.js`**（L3 实时 SSE，本次核心修复）
- 新增 `metaToTerminal(meta)`：从 FAQ meta 派生终态，替代对 SQLite session 状态的依赖。
- 新增 `pollTranscriptOnce({readEvents, cursor, getMeta})`：读 `transcript_events` 增量 → 查 meta 终态 → 命中终态时补拉一次 tail 再收口（`done:true`）。
- `/stream` 的 `pollOnce` 改用 `pollTranscriptOnce`，`readEvents` 指向 `readTranscriptEvents`，`getMeta` 指向 `fileManager.getMeta(taskId)`。
- **删除** `readEntryStatus`（原读 `session_entries.status`）。
- 导出 `pollTranscriptOnce` / `metaToTerminal` 供单测。

**`src/routes/tasks/helpers.js`**（L1）
- 新增 `normalizeSession(raw, now)`：归一化 `sessions list --json` 字段，`updatedAt`(epoch-ms/ISO 兼容)→`ageMs`，从 `status∈{failed,killed,timeout}` 派生 `abortedLastRun`。

**`src/routes/tasks/session.js`**（L1/清理）
- `agent-info` 用 `normalizeSession` 处理匹配到的 session。
- **删除**失效的 `GET /:taskId/session`（依赖 beta.2 已移除的 `sessions tail`，前端未使用）。

**`src/services/openclawRunner.js`**（L4）
- 移除 `trajectoryWatcher` 依赖与 `TRAJECTORY_BASE_DIR`。
- `_startWatcherPolling` 由「文件 watcher」重写为「runtime SQLite 轮询器」（2.5s tick，`inflight` 防重入，命中终态写 `state.watcherTerminal` 并停轮询）。
- 新增 `_runtimeTerminalTick`（纯逻辑，惰性解析 session_id，便于单测）与 `_readEntryStatus`。
- 删除 runAnalysis 内的 `.jsonl` 预览段。

### 死代码清理
- 删除 `trajectoryAdapter.js`、`trajectoryWatcher` 的 runner 引用、`TRAJECTORY_BASE_DIR`、失效的 `/:taskId/session` 路由。

---

## 4. 实现过程中遇到的问题与解决方案

| # | 问题 | 根因 | 解决方案 |
|---|------|------|----------|
| 1 | L3 实时推送 0 条事件 | 轮询了空表 `trajectory_runtime_events` | 改读 gateway 实际写入的 `transcript_events` |
| 2 | 终态永不触发，SSE 不收口 | `session_entries.status` 结束后不翻转，恒为 `running` | 终态改由 FAQ `meta.json` 判定（`metaToTerminal`） |
| 3 | 诊断脚本误报「只读模式读不到 WAL」 | shell 引号转义错误，`mode=ro` URI 没正确传入 python | 修正引号后复测确认只读可正常读 WAL 增量 |
| 4 | 首次 E2E 触发被 gateway 拒绝 | beta.2 拒绝 legacy workspace | 停 gateway 后 `openclaw doctor --fix` 迁移，容器重启后正常 |
| 5 | 首次 SSE 抓包得到「任务尚未触发分析（无 sessionKey）」 | SSE 在 trigger 之前就连上了，meta 还没有 sessionKey | 在 trigger 且 sessionKey 落地后再重连 SSE |
| 6 | 服务器 `curl` health 退出码 7（连接拒绝） | app 监听容器内部端口 33991，非 8080 | 用 `echo $PORT` 确认端口，在容器内 curl 内部端口 |
| 7 | 容器内无 `/app/test-files` | 测试夹具未随镜像打包 | 本地 `scp` 到服务器 `/tmp`，再 `docker cp` 进容器 |
| 8 | `sessions list --json` 状态误判 | beta.2 `updatedAt` 是 epoch-ms 数字、`abortedLastRun` 缺失 | `normalizeSession` 归一化并派生 |

---

## 5. 踩过的坑（供后续同类改造参考）

1. **不要假设「实时表」名字符合直觉**：`trajectory_runtime_events` 听起来该存实时事件，但 gateway one-shot 实际写 `transcript_events`。**先在真实运行中用行数增长实测，再定数据源**。
2. **不要信任 SQLite 内的 session 状态做终态判定**：beta.2 结束后 status 不翻转。终态用你自己可控的信号（FAQ `meta.json`）。
3. **只读一定要用 `file:...?mode=ro` URI + `uri=True`**：普通 `sqlite3.connect(path)` 会尝试创建/加写锁，可能与 gateway 的写竞争或破坏 WAL。
4. **shell 传 python 脚本时小心引号**：`mode=ro` 这类 URI 参数被引号吞掉会静默降级，表现为「读不到数据」而非报错，极难排查。
5. **seq 游标够用，别过度设计复合游标**：两表 seq 在 session 内单调，`{seq}` 单游标即可；原设计的 `(run_id, seq)` 复合游标是无必要的复杂度。
6. **SSE 抓包要在 sessionKey 落地后**：trigger 与 sessionKey 写入 meta 之间有时间差，过早连接只会拿到 400。
7. **容器端口不等于对外端口**：验证要用 `$PORT`（33991），不是 compose 里映射的对外端口。

---

## 6. 验证结果

### 本地
- `npm test`：**469/469 绿，26 suites**。
- 新增单测：`streamTranscript.test.js`（9）、`sessionStore.test.js`、`sqliteReader.test.js`、`helpers.test.js`、`openclawRunner.test.js`（+96）、`trajectory-sqlite.test.js`。
- 全程 TDD（Red→Green）：`pollTranscriptOnce is not a function` 的 RED 已见证后再实现。

### 服务器（115.191.54.21，实测 task-20260718-003）
- **L1** `/agent-info`：正常返回归一化 session。
- **L2** `/trajectory`：`success=true`，`eventCount=42`，与 SSE 推送数一致。
- **L3** `/stream`：`connected → subscribed → 42 条 trajectory → terminal{category:success, reason:meta.status=completed}`（修复前为 0 事件）。
- **L3 失败路径**：用夹具 task-20260718-999（`runtimeExitedAt`/`failCategory`）实测 → SSE 推 `terminal{category:cli-error}`，夹具已清理。
- **L4** 终态经 CLI-exit 主路径正确落地。
- **E2E**：三个核心产物齐全（`revised-faq.md` / `analysis-report.md` / `score-summary.json`），`meta.status=completed`。
- **代码一致性**：本地与服务器 `src/` 全树逐文件 md5 比对，**23 文件全部一致**。

---

## 7. 已知风险 / 后续待办

- [ ] **前端无 `terminal` SSE 监听器**：`public/js/app.js` 只监听 `connected`/`trajectory`/`warning`，完成态目前靠独立的 status 轮询感知。后端已发 `terminal` 事件，前端可按需接入以更即时地收口。
- [ ] **L4 runtime 轮询对 gateway 会话惰性**：`trajectory_runtime_events` 恒空，该 poller 实际读不到东西；终态正确性由 CLI-exit 主路径保证（已实测）。若未来 gateway 改为写该表，此路径可自动生效。
- [ ] **非 OpenClaw 进程直读 SQLite 的锁竞争**：只读 + WAL 已大幅降低风险，但高并发下仍建议加重试+退避。
- [ ] **Node 长轮询 SQLite 的 python 子进程回收**：确认异常路径不残留僵尸子进程（当前 `execFile` + 超时应能回收，建议压测确认）。
- [ ] **`config/openclaw.json` 内 `TAVILY_API_KEY` 明文入库**：历史遗留，建议轮换并迁移到 env。

---

## 8. 关联文件索引

- `src/services/sqliteReader.js`（新）
- `src/services/sessionStore.js`（新）
- `src/routes/tasks/stream.js`（改，L3 核心）
- `src/routes/tasks/helpers.js`（改，L1）
- `src/routes/tasks/session.js`（改，删 `/session`）
- `src/services/openclawRunner.js`（改，L4）
- `tests/unit/{streamTranscript,sessionStore,sqliteReader,helpers,openclawRunner}.test.js`
- `tests/integration/trajectory-sqlite.test.js`
- 生产：`/usrdata/faq-v2/src/...`（已同步，md5 一致）；迁移前备份 `/usrdata/faq-v2/_backup_pre_sqlite_20260718-212250.tar.gz`
