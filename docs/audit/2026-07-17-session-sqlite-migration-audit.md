# 会话读取 JSON→SQLite 迁移 · 审计方案（v1.1，含 G-a/G-b 实测）

> ⚠️ **重要更新（v1.1，2026-07-17 服务器实测）**：G-a/G-b 已跑通，**推翻了 v1.0 关于 L4 的悲观判断（F1）**。真相是：`trajectory_runtime_events` 表里承载的**运行期事件格式与旧 `.jsonl` 完全一致**（含 `session.ended`/`model.completed`/`messagesSnapshot.stopReason`），旧 `classifyTerminal`/`extractLastStopReason` 逻辑**无需改动**；`export-trajectory` 的 v1 schema 只是**历史 transcript 的另一套视图**，二者是两条不同的数据。详见 **§9 验证结果**。以下 §1–§8 保留 v1.0 原文（含已被 §9 修订的判断），供审计留痕。

> **日期**：2026-07-17
> **状态**：v1.1（4 维度 review + 代码复核 + G-a/G-b 服务器实测）
> **适用项目**：`faq-analysis-platform`（**非** HQDP_V2；实时/历史会话功能在此仓库）
> **触发背景**：OpenClaw 升级到 `2026.7.2-beta.1 (a911e58)` 后，会话不再以 `.jsonl` 文件落盘，改存 SQLite。现有"实时会话 / 历史会话" tab 依赖直接读 `trajectory.jsonl`，已失效。
> **本文性质**：审计方案（audit plan）——先讲清"审计什么、依据什么证据、判定标准、如何验证"，再据此产出实现计划。**不是实现方案本身。**
>
> **v0.1→v1.0 变更摘要（review 结论）**：
> 1. 新增**第 4 条断裂链路**——agent 终态分类（`session.ended`/`model.completed` 事件在 v1 导出中缺失），v0.1 误判为"type 改名"。
> 2. 纠正 `session.js` `/session` 路由：`sessions tail` **无 `--json`/`--follow`**，对 done 会话返回空 → 历史 tab 对所有已完成任务已返回零事件（v0.1 轻描为"需复核格式"）。
> 3. 纠正 `sessions list --json` 字段台账：缺 `ageMs/abortedLastRun/thinkingLevel/modelProvider`，且 `ageMs`(相对) vs `updatedAt`(绝对) 类型不匹配 → 状态推断失效。
> 4. 补齐运维/进程风险 M1–M7（僵尸子进程、CLI 挂起、锁竞争、磁盘、游标 run_id、并发、空退出歧义）。
> 5. 放行条件从"仅 R1 复测"升级为 7 项 gate（G-a…G-g）。
> 6. 明确 chokepoint 现状"名义存在、实际为空"；adapter 独立成模块；SSE 改造量被低估约一个数量级。
> 7. 新增缓存 / 磁盘清理 / 驱动选型 / CI 契约测试的具体方案。
> 8. 自评分 G1–G5 从"多✅"下调为"多⚠️"。

---

## 0. 一句话结论

`.jsonl` 已归零，SQLite 是唯一真相源；官方 CLI（`sessions list --json` / `export-trajectory --json` / `tail --follow`）是可用标准接口，Gateway HTTP JSON 接口不存在（SPA 兜底）。**但迁移绝非"换数据源"**：历史列表可低成本迁移；历史详情需重写事件适配层；**agent 终态分类链路在新事件模型中疑似无对应字段**（最严重技术盲区）；**实时链路存在"生产路径是否写 runtime 事件"的存在性未知 + 从非托管 web 进程 spawn 长驻子进程的僵尸风险**（最严重运维盲区）。

---

## 1. 审计范围与目标

### 1.1 审计对象（代码侧，已按 review 纠正）

| 文件 | 现状依赖 | 影响判定（v1.0 修订） |
|------|----------|-----------|
| `src/services/trajectoryWatcher.js` | `findTrajectoryBySessionKey()` 扫 `.jsonl`；`startTailing` 用 `fs.statSync/readSync` 字节游标 | **直接失效**（`.jsonl`=0 → 恒 null） |
| `src/routes/tasks/stream.js` | 路由内 `fs.createReadStream` 全量读（:112-121）；SSE 订阅 `.jsonl`（:53/:94/:56） | **直接失效** |
| `src/services/openclawRunner.js` | `_startWatcherPolling`(:519/:522) 挂载文件 watcher；`checkWatcherShortCircuit`→`recordTerminalToMeta` 依赖 watcher 终态事件 | **终态"细分失败分类"失效**；完成判定不受影响（走 `fileManager.checkOutput`，见 §2.5-C1） |
| `src/routes/tasks/session.js` | `/session` 调 `sessions tail --tail 100`（**无 `--json`/`--follow`**，:24-27）；`/agent-info` 调 `sessions list --json`（:92-94） | **`/session` 对 done 会话已返回空**（功能已断，非"待复核"）；`list` 字段不足 |
| `src/routes/tasks/helpers.js` | `inferSessionState` 依赖 `matchedSession.ageMs`(:7,17,24)、`abortedLastRun`(:10) | **状态推断失效**（字段缺失/类型不匹配） |

### 1.2 四条链路（v0.1 只列了三条）

| # | 链路 | 数据源现状 | 迁移路径 |
|---|------|-----------|---------|
| L1 | 历史会话**列表** | `sessions list --json` | 复核字段映射（§4.1） |
| L2 | 历史会话**详情回看** | `export-trajectory --json` + 解析 events.jsonl | 重写事件适配层（§4.2） |
| L3 | **实时**进行中会话 | `.jsonl` 文件 watch（已死） | `tail --follow` / runtime 表游标（§4.3，**高风险**） |
| **L4** | **agent 终态分类** → `meta.failCategory/failReason` → 前端失败展示 | watcher 消费 `session.ended`/`model.completed` 事件 | **无现成路径**（§4.4，**最严重**） |

### 1.3 审计目标（判定项）

- **G1** 证据充分性：结论是否被真实验证，且是否验证了**代码真正依赖的契约**（不止接口存在性）。
- **G2** 接口正确性：CLI 在 beta.1 的真实行为/边界/坑。
- **G3** 覆盖完整性：L1–L4 是否都有可落地路径。
- **G4** 风险暴露：技术 + **运维/进程** 风险是否诚实无遮掩。
- **G5** 可验证性：结论是否附可复现命令，且验证**契约**而非仅"接口存在"。

### 1.4 不在范围

Gateway 私有 RPC/WS 逆向（证伪，放弃）；升级正式版后的行为；HQDP_V2 仓库。

---

## 2. 证据台账（服务器实测，115.191.54.21 / FAQ-V2 / openclaw 2026.7.2-beta.1 a911e58）

### 2.1 文件侧：`.jsonl` 已归零
存活 `.jsonl` = 0，全部 `*.deleted.*`/`*.reset.*`；`*.trajectory-path.json`(schema `openclaw-trajectory-pointer` v1) 指向**已删除**的 `runtimeFile`。→ `findTrajectoryBySessionKey` 恒 null。**成立。**

### 2.2 SQLite 真相源 `agent/openclaw-agent.sqlite`

| 表 | 行数 | 作用 | 游标 |
|----|------|------|------|
| `session_routes` | 42 | `session_key→session_id` | `session_key` |
| `sessions` | 42 | 元数据（含 `updated_at`；**无 `transcript_updated_at` 可用列**由 CLI 暴露） | `session_id` |
| `session_entries` | 42 | 状态 `running/done/failed/killed/timeout` | `session_key` |
| `transcript_events` | 3137 | **完整历史 transcript** | `(session_id, seq)` |
| `trajectory_runtime_events` | **0** | **实时运行期事件**（当前无任务运行） | `(session_id, seq, run_id)` |
| `session_transcript_fts` | 172 | 全文检索 | — |

状态分布：`done 33 / failed 5 / killed 2 / NULL 2`。只读 WAL 打开成功（`python3`，**但仅在 gateway 空闲时验证**）。

### 2.3 标准接口实测

| 命令 | 结果 | 关键发现 |
|------|------|---------|
| `sessions list --agent … --json` | ✅ | 返回 `key/sessionId/status/model/updatedAt`；`sessionFile`=`sqlite:…` |
| `export-trajectory --session-key … --workspace /tmp --json` | ✅ | 重建 `events.jsonl`（134 事件）；schema=`openclaw-trajectory` v1 |
| `tail --session-key <done>` | ⚠️ 空、exit 0 | 读 `trajectory_runtime_events`（done=0），非 transcript；仅实时 |
| `GET /18789/sessions`、`/v1/sessions` | ❌ | 200 但 body 是 Control UI SPA HTML；`/api/sessions`=404 |

### 2.4 `export-trajectory` 产物（v1 事件模型）
`manifest.json`/`events.jsonl`/`session-branch.json`；单会话 134 事件类型分布：
`tool.call 51 / tool.result 51 / assistant.message 28 / user.message 1 / session.model_change 1 / session.thinking_level_change 1 / session.custom 1`。
**关键：无 `session.ended`、无 `model.completed`、无 `terminalError`、无 `stopReason`。**
坑：默认往 `cwd/.openclaw` 写；容器 `/app` 只读 → `EACCES`。**必须 `--workspace <可写>`。**

### 2.5 代码复核（本地实测，非服务器）

- **C1** `openclawRunner` 完成判定走 `fileManager.checkOutput`（decideTerminalState），**不**依赖 trajectory；watcher 只喂"早失败短路 + 失败细分"。故 §1.1 判定为"终态分类失效"，非"完成判定失效"。
- **C2** `session.js:24-27` `sessions tail --tail 100` **无 `--json`/`--follow`** → 对 done 会话按 §2.3 返回空 → 历史 tab 对**所有已完成任务返回零事件**（已实测代码确认）。
- **F1** `trajectoryWatcher.classifyTerminal`(:48-68) 依赖 `session.ended.data.{status,terminalError,aborted,timedOut,idleTimedOut}`；`extractLastStopReason` 依赖 `model.completed.data.messagesSnapshot[-1].stopReason`；`parseChunk`(:116/:120) 只从这两类事件产出终态。§2.4 显示 v1 导出**均无**这些类型 → L4 断裂（已实测代码确认）。
- **C4** `helpers.inferSessionState` 依赖 `ageMs`(相对)/`abortedLastRun`；§2.3 `list --json` 验证字段集**无**二者，且服务器给的是 `updatedAt`(绝对)。`ageMs` 缺失默认 0 → analyzing 任务恒判"processing/0秒活跃"，stalled 永不触发。

---

## 3. 接口选型（含证伪）

> **决策（2026-07-17 定案）**：采用 **OpenClaw 官方 CLI（A `list --json` + B `export-trajectory --json` + C `tail --follow`）作为唯一主读取路径**；直读 SQLite（D）**降级为应急兜底**，且兜底优先用容器现成 `python3` stdlib（零安装），不新增 `sqlite3` CLI / `better-sqlite3` 到镜像（详见 §6.3）。
> 理由：CLI 屏蔽存储实现，beta schema 变动时受影响面最小；D 直接耦合内部表结构（R2）。
> **注意**：选 CLI 是"读取方式"定案，**不代表 L3（实时）/ L4（终态分类）已解决**——L4 的 `session.ended`/`model.completed` 字段在 CLI 的 v1 导出中同样缺失（§2.4/F1），L3 的 runtime 事件存在性（G-a）也与读取方式无关。这两条仍需按 §7 gate 定案。

| 方案 | 用途 | 结论 | 备注 |
|------|------|------|------|
| A. `list --json` | L1 列表 | ✅ 首选 | 需补字段（§4.1） |
| B. `export-trajectory --json` | L2 详情 | ✅ 需适配层 + 缓存 | IO/冷启动税（§6.1） |
| C. `tail --follow` | L3 实时 | ⚠️ 存在性未证 + 僵尸风险 | §4.3 / M1 / G-a |
| D. 直读 SQLite（只读 WAL，seq 游标） | L3 兜底 / L4 状态 | ✅ 但耦合 schema；驱动受限 | §6.3；`run_id` 游标（M5） |
| E. Gateway HTTP JSON | — | ❌ 证伪 | SPA 兜底 |

**Chokepoint 现状纠偏**：`openclawExec()` 是"CLI 未来"的正确单点，但**当前三条读路径全部绕过它**（stream.js 路由内 fs、trajectoryWatcher 自有 fs 栈、openclawRunner watcher 轮询）。在把这三条改成走 CLI 之前，chokepoint 名义存在、实际路由零 trajectory 读。**"统一走 openclawExec" 不是既成事实，是待完成的重写。**

---

## 4. 四条链路迁移判定

### 4.1 L1 历史列表（低风险）
- 源：`list --json`。改动：`session.js`/`helpers.js` 字段映射。
- **必办**：确认/补齐 `ageMs`（可由 `Date.now()-updatedAt` 客户端算，避免依赖服务器相对值）、`abortedLastRun`、`thinkingLevel`、`modelProvider`；否则状态推断错误（C4）。

### 4.2 L2 历史详情（中风险）
- 源：`export-trajectory --json` → 解析 `events.jsonl`。改动：`stream.js` `GET /:taskId/trajectory` 从"读 .jsonl"改为"调 export→解析"；**新建独立 adapter 模块**做 v1→前端模型规范化（不是查表改名，是**事件形状拆合**：`tool.call`/`tool.result` 从旧 `message.content[]` 块变为顶层独立事件；`assistant.message`/`user.message` 需折叠为 `message`+`role`；`session.model_change` ≠ 前端 `model_change`）。
- 必办：`--workspace` 强制可写唯一目录 + 用后清理（§6.2）；缓存（§6.1）。

### 4.3 L3 实时（高风险 / 存在性未证）
- 源优先级：`tail --follow` > 直读 `trajectory_runtime_events`(seq+run_id 游标)。
- **核心未知（G-a）**：FAQ 生产路径是 `openclawRunner` spawn `openclaw agent --message '/skill …'`（直接 CLI 调用），**未必是 gateway 托管会话**。`trajectory_runtime_events` 可能只由 gateway 会话写入。若生产 `/skill` 运行不写该表 → **C 和 D 对真实用例双双失效**。必须用**真实 FAQ 任务**（经 openclawRunner 触发）验证，不能拿 gateway 会话冒充。
- SSE 改造量（被 v0.1 低估约一个数量级）：字节偏移游标模型（trajectoryWatcher:240-268）整体作废；共享 watcher 池（:466-513）需从 `trajectoryPath` 键改 `sessionKey` 键、并从"定时器生命周期"改为"**子进程生命周期**"；stream.js 的"等文件出现"重试语义（:51-65）前提消失。

### 4.4 L4 agent 终态分类（最严重 / 无现成路径）
- 现状：watcher 消费 `session.ended`/`model.completed` → `checkWatcherShortCircuit` → `recordTerminalToMeta` → `meta.failCategory/failReason` → 前端失败展示。
- 断裂：v1 导出无这些事件（§2.4/F1）。
- **候选替代（待验证，非既定）**：
  1. 终态**状态**改由 `session_entries.status`（`done/failed/killed/timeout`）派生——粗粒度，丢失 `length-truncated`/`non-deliverable`/`idle-timeout` 等细分。
  2. 细分原因若仍需，检查 runtime 事件（L3 存在性同一前提）或 `session.custom` 是否承载。
- 结论：L4 **必须在实现计划前定案**，否则失败分类能力静默降级。

---

## 5. 风险台账（技术 + 运维，v1.0 重排）

| # | 风险 | 等级 | 缓解 |
|---|------|------|------|
| R1 | **实时 runtime 事件存在性未证**（非"仅未复测"） | **高** | G-a：真实 FAQ 任务下确认 `trajectory_runtime_events` 被写 |
| M1 | **`tail --follow` 子进程僵尸/孤儿**：FAQ-V2 web 进程为非托管父进程、不 `wait()`；SSE 关闭只 unsubscribe JS watcher，无 `child.kill()`；tail 子进程不在 `_runningChildren` 注册表 | **高** | G-b：SSE 关闭须 kill 子进程并验零僵尸/零 fd 泄漏；子进程纳入注册表 |
| L4 | **终态分类无对应事件**（见 §4.4） | **高** | 实现前定案替代来源 |
| M2 | CLI 挂起无超时 → 卡死 HTTP worker | 中 | `openclawExec` 层强制 per-call 超时 |
| M3 | SQLite/WAL 与在写 gateway 竞争（**仅空闲时验证过**）；`-wal/-shm` 只读映射在写负载下可能报错 | 中 | G-c：在写负载下复测只读打开；连接短开短闭；禁用 `immutable/nolock` |
| M4 | 重复 export 目录撑爆 `/tmp`；并发/崩溃清理竞争 | 中 | §6.2：每次唯一目录 + `finally` 删除 + 启动兜底扫除 |
| M5 | 游标忽略 `run_id`（PK 含 run_id）→ 重试运行 seq 重置 → 重放/漏读 | 中 | run_id 感知游标 |
| M6 | 并发任务 / session-key 复用 → tail 挂错 run | 中 | 每会话隔离 + 唯一性校验 |
| M7 | "空退出 exit 0"歧义（无事件 vs 表错/已完成）+ 3s 无限重试 → spawn 风暴（叠加 M1） | 中 | 明确区分 + 退避上限 |
| R2 | beta 契约不稳（manifest v1 / type 命名） | 中 | adapter 内 `schemaVersion` 硬校验 fail-loud + 契约快照测试 |
| R3 | 容器无 `sqlite3`/`better-sqlite3`（与 R1 耦合：C 失败则 D 成关键路径） | 中→高(条件) | §6.3：优先 `python3` shell-out；查 Node 是否 22+ 内置 `node:sqlite` |
| R7 | gateway 状态目录锁（doctor/compact 失败） | 低 | 系另一套锁，与只读打开 SQLite 无关（见 §6.4）；不在运行时跑 doctor |

---

## 6. 落地要点（review 补充）

### 6.1 性能 + 缓存（L2）
- 真实开销是 **CLI 冷启动 ~300ms–1.5s**（Node bundle boot），非 500KB 数据；每次开 tab 都付。IO 放大：写 3 文件 + 回读 1 文件。
- 缓存：进程内 `sessionId → {updatedAt, adaptedEvents}` LRU（上限 ~50 会话/50MB）；**失效键 = `list --json` 的 `updatedAt`**（列表已取，零边际成本）。终态会话 transcript 不可变 → 永久命中。运行中会话不走此路径。

### 6.2 磁盘清理（L2）
`--workspace /tmp/.openclaw/trajectory-exports/<uuid>`（唯一目录，消除并发覆盖）→ export→读入内存→`finally rm -rf`；启动时 + 低频定时器按 mtime 兜底扫除（防 SIGKILL 漏删）。清理 owner = FAQ-V2 app。

### 6.3 驱动选型（D）
优先 **`python3` shell-out**（容器已有、只读 WAL 已验、零镜像改动、不触发 gateway 停机重启）；`better-sqlite3` 需改 Dockerfile + 重建镜像 + `docker restart`（连带 gateway 短停），暂不值得。**先查镜像 Node 版本**：≥22 可用内置 `node:sqlite`，免原生编译。D 仅作兜底。

### 6.4 锁竞争结论（澄清）
doctor/compact 失败是**状态目录锁**（与 SQLite 文件锁两套，ops 文档明确）——与只读打开 `openclaw-agent.sqlite` **无关**，红鲱鱼。WAL 设计即"1 写 + N 读"，`?mode=ro` 读者不阻塞 gateway、不损坏 DB。**唯一真实失败面**：写负载下 `-wal/-shm` 只读映射的权限/可见性 → 报错（loud，非静默）。故 G-c 必办。

### 6.5 CI 契约测试（R2）
- L1 **fixture/golden 快照**（离线、进 CI）：提交真实 `list --json` / `export-trajectory` 三件套 / `tail` 样本 + 记录 `schemaVersion`，单测 adapter：解析→映射→断言。
- L2 **live 集成测试**（`RUN_OPENCLAW_INTEGRATION=1` 标记、默认跳过、夜间/手动经隧道跑）：断言 live 输出仍匹配 fixture schema，作漂移探测器。
- adapter 内 `schemaVersion` 运行期守卫：未知版本 fail-loud。

---

## 7. 审计判定（v1.0 定稿，含下调）

| 判定项 | v0.1 | **v1.0** | 说明 |
|--------|------|----------|------|
| G1 证据充分性 | ✅ | **⚠️** | 未验证 v1 是否含终态字段（F1）、`list` 是否含 `ageMs/abortedLastRun`（C4） |
| G2 接口正确性 | ✅ | **⚠️** | `tail` 无 `--json` 对 done 返回空已断 `/session`（C2），v0.1 未连线 |
| G3 覆盖完整性 | ⚠️ | **⚠️（更严重）** | L4 终态链路无路径；L2 需真适配层；分层不变量未声明 |
| G4 风险暴露 | ✅ | **⚠️** | 遗漏全部运维/进程失败面（M1 僵尸、M3 锁、M4 磁盘）——在自身架构最易崩处未看 |
| G5 可验证性 | ✅ | **⚠️** | 命令验"接口存在"，未验"代码所需契约"（无 `jq` 断言字段、无终态事件检查） |

**放行条件（7 项 gate，至少 G-a/G-b/G-c 为存在性/运维硬门槛）**：
- **G-a** 真实 FAQ 路径确写 `trajectory_runtime_events`（否则 C+D 作废，停）。
- **G-b** spawn `tail --follow` 后 kill SSE 父进程，验零孤儿/僵尸、零 fd 泄漏。
- **G-c** gateway 在写、任务在跑时复测 `export-trajectory` / `tail` / 只读 SQLite。
- **G-d** 2+ 并发实时任务，验每会话隔离、游标无串扰、`session_key` 唯一。
- **G-e** `openclawExec` 层定义超时，验挂起 CLI 不卡死 HTTP worker。
- **G-f** 重复 L2 视图 + 崩溃中断不留孤儿目录（唯一目录 + TTL/cap）。
- **G-g** `run_id` 感知游标，验重试运行无漏读/重放。
- **L4 定案**：终态分类替代来源（`session_entries.status` 粗粒度 vs runtime/custom 细分）落定。

---

## 9. 验证结果（v1.1，2026-07-17 服务器实测）

> 环境：`115.191.54.21` → 容器 `FAQ-V2`（`faq-v2-openclaw:2026.06.20-r26`），gateway `2026.7.2-beta.1 (a911e58)`。方法：`docker exec` 跑真实 `openclaw agent` + `sessions` CLI，并以 `python3` stdlib 只读 SQLite（WAL 只读，不装驱动）。

### 9.1 G-a：真实 agent 运行确写 `trajectory_runtime_events`（**PASS，推翻 F1/L4 悲观判断**）

- **基线**：全库 42 个历史会话的 `trajectory_runtime_events` 计数均为 **0**（运行期事件已被保留策略清理）。
- **测试**：新建会话 `agent:faq-analysis-v2:gatest-runtime-verify-1`（session id `dcb34486…`），跑一次真实 `openclaw agent` 后：
  - `trajectory_runtime_events`：**0 → 7** 条。
  - `transcript_events`：**6** 条。
- **runtime 事件序列**（7 条）：`session.started` → `trace.metadata` → `context.compiled` → `prompt.submitted` → `model.completed` → `trace.artifacts` → `session.ended`。**与旧 `.jsonl` 事件词表完全一致。**
- **关键字段实测存在**：
  - `model.completed.data.messagesSnapshot`（长度 2），末条 `stopReason = "stop"`。
  - `session.ended.data = { status: "success", aborted: false, terminalError: null }`。
- **结论**：现有 `trajectoryWatcher.js` 的 `classifyTerminal`（读 `session.ended.data.{status,terminalError,aborted,timedOut,idleTimedOut}`）与 `extractLastStopReason`（读 `model.completed.data.messagesSnapshot[-1].stopReason`）**纯事件解析逻辑无需改动**——只需把数据来源从"读 `.jsonl` 文件"换成"读 `trajectory_runtime_events` 表 / `tail` 流"。**v1.0 的 F1（"v1 导出缺终态字段"）与 L4 悲观判断被推翻**：F1 混淆了两套数据——`export-trajectory` 的 v1 schema 是**历史 transcript 视图**，终态字段本就不在那里，而在 **runtime 事件表**里，格式与旧 `.jsonl` 相同。

### 9.2 G-b：`tail` 读取 + 子进程回收（**PASS，含关键运维结论**）

- `openclaw sessions tail`（`--session-key` **必须传完整 key** `agent:<agentId>:<sessionKey>`，短 key 报 "No sessions found"）能正确流出 runtime 事件；`--follow` 对 **done 会话也会阻塞等待**（8s 超时前不退出）——即"未被杀掉的 follow 子进程会永久存活"。
- 早前"tail 对 done 会话返回空"的现象，根因是**保留策略清理**（老会话 runtime 事件被 prune，基线 42 个全为 0），**非 tail 缺陷**。
- ⚠️ `tail` **无 `--json`**，仅人类可读文本（`HH:MM:SS  <type>  <key…>  <summary>`）。结构化实时需自行解析或改直读 runtime 表。
- **子进程回收实测**（M1 定案）：父 shell spawn `openclaw sessions tail --follow`，该 CLI 自身再 fork 一个 `openclaw-sessio` 孙进程（**独立 pgid/会话组**）。
  - 容器 **PID 1 = `tini`**（真正的 init，会 reap 孤儿）→ 对父进程 `SIGKILL` 后**零僵尸**（`Z` 计数始终 0）。
  - **但**：`SIGKILL` 父进程后，`tail` 子树（`openclaw`→`openclaw-sessio`）被 **reparent 到 tini 且继续存活**——即**活体孤儿泄漏**（占 fd/连接，非僵尸）。
  - 对**直接子进程** `SIGTERM` 可**级联杀掉**其孙进程（两者同时消失、零僵尸）。
  - **实现硬约束**：Node SSE 断连/出错/关闭时**必须显式 `child.kill('SIGTERM')`**，绝不能依赖"父死子亡"的 OS 默认行为（在 tini 下不成立）。SIGTERM 打到直接子进程即可级联清理孙进程，无需 process-group kill。

### 9.2b G-c：写负载下并发读（**PASS**）

- 在一次真实 `openclaw agent` 运行（持续写 runtime + transcript）期间，以 python3 stdlib **只读**（`file:…?mode=ro`）对 `trajectory_runtime_events` 连续 **59 次** `count(*)`：**零 `SQLITE_BUSY`/`locked`/解析错**（`ERR=0`）。WAL 只读并发在写负载下安全。
- **真实 DB 路径**：`/home/node/.openclaw/agents/<agent>/agent/openclaw-agent.sqlite`（WAL，附 `-wal`/`-shm`）。35 张表，含 `sessions / session_entries / conversations / session_conversations / transcript_events / trajectory_runtime_events / transcript_event_identities` 等。
- **freshness 陷阱**：轮询期间 `count` 长时间不变、临近结束才跳变（14→21）→ **runtime 事件是分批/收尾刷入表**，非逐条流式落表。**轮询 SQLite 表做实时会有可感延迟；实时应走 `tail --follow` 或 export，而非 poll 表。**
- **`export-trajectory` 实测（L2 关键收获）**：`openclaw sessions export-trajectory --session-key <完整key> --workspace <可写目录> --json`
  - **两个硬前提**：(1) `--session-key` 传**完整 key**；(2) `--workspace` 指向**可写目录**（默认 cwd；`/app` 只读会报 `EACCES: mkdir '/app/.openclaw'`）。
  - 产出一个 bundle 目录（`manifest / events.jsonl / metadata / artifacts / prompts / tools / system-prompt / session-branch`），`--json` 回显 `{outputDir, sessionId, eventCount, runtimeEventCount, transcriptEventCount, files}`。
  - **`events.jsonl` = runtime + transcript 合并有序流（12 条 = 7 runtime + 5 transcript），格式与旧 `.jsonl` 一致**：实测含 `session.started / model.completed(msgSnapshot=2, stopReason=stop) / session.ended(status=success, aborted=false, terminalError=null)` + `user.message / assistant.message`。
  - **结论**：export bundle 的 `events.jsonl` 可作为旧 `trajectory.jsonl` 的**准 drop-in**——**L2（历史详情）与"新鲜 L4（终态）"的解析逻辑几乎免改**，只需换取数入口（跑 export→读 outputDir/events.jsonl）。此进一步夯实 §3「CLI 为主」。对**已被清理**的老会话，`runtimeEventCount=0`，bundle 只剩 transcript（无 `session.ended`）→ 回落 `session_entries.status`，与 §9.3 分层一致。

### 9.3 修订与仍存的开放项

| v1.0 判断 | v1.1 修订 |
|-----------|-----------|
| F1：v1 事件模型缺终态字段，L4 无路径（最严重技术盲区） | **推翻**。终态字段在 `trajectory_runtime_events`，格式同旧 `.jsonl`，`classifyTerminal`/`extractLastStopReason` 免改。 |
| §0/§8：L4 是"尚未打通的硬骨头" | **降级**。L4 数据链路已通；剩余仅"历史终态"取数选择（见下）。 |

**仍需注意的两条真实约束**（非盲区，而是设计约束）：
1. **runtime 事件是易失的**：跑完后会被保留策略清理（基线 42 个会话全为 0）。因此——
   - **实时/刚结束**的终态：读 `trajectory_runtime_events` / `tail`（细粒度，含 `stopReason`/`terminalError`）。
   - **历史**的终态：runtime 事件已不在，须回落到持久来源（`session_entries.status` 粗粒度，或落库时自行快照的 `meta.json`）。**这正是 §7「L4 定案」要落的取数分层**，G-a 未消除它、只是把它从"无路径"降为"分层取数"。
2. **`tail` 无 `--json`**：仅文本输出。若实时 SSE 需要结构化事件，`tail` 文本需自行解析，或改为**直接只读 `trajectory_runtime_events` 表**（应急选项 D 在实时结构化场景反而更顺手）——此点与 §3「CLI 为主」的决策存在张力，留待实现计划权衡。

### 9.4 尚未执行的 gate

G-a/G-b/G-c 已过。剩余 **G-d**（2+ 并发实时任务隔离/游标无串扰）、**G-e**（`openclawExec` 超时不卡 HTTP worker）、**G-f**（磁盘/孤儿导出目录治理——export 每次新建 `trajectory-exports/<id>`，需 TTL/清理）、**G-g**（`run_id` 感知游标，重试无漏读/重放）**未跑**，可并行于实现早期。**已无阻断性未知项**——可进入实现计划阶段。

---

## 8. 结论

历史列表（L1）可低成本迁移；历史详情（L2）需独立 adapter + 缓存 + 磁盘治理；**实时（L3）与终态分类（L4）是两个尚未打通的硬骨头**——L3 卡在"生产路径是否写 runtime 事件"的存在性 + 从非托管 web 进程 spawn 长驻子进程的僵尸风险；L4 卡在新事件模型疑似不含终态字段。**在 G-a/G-b/G-c 通过且 L4 定案前，不进入实现计划阶段。** dead code（`.jsonl` fs 访问路径）应删除（生产已零文件、分支不可测），仅保留纯事件函数迁入 adapter；不保留运行期 `.jsonl` 回退分支（靠 git 回滚 + 契约快照，而非常驻双源 shim）。

---

## 附：本审计的证据来源
- 服务器实测：`docker exec FAQ-V2 openclaw sessions …` / `python3` 只读 SQLite（115.191.54.21，2026-07-17）。
- 代码复核：`faq-analysis-platform/src/{services/trajectoryWatcher.js, routes/tasks/{stream,session,helpers}.js, services/openclawRunner.js}`。
- 运维基线：`tools/netopt/docs/handoff-2026-07-16-openclaw-ops.md`。
- 4 维度 review：技术可行性 / 风险鲁棒性 / 架构可维护性 / 运维性能。
