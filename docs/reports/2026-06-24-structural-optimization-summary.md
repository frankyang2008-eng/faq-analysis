# 2026-06-24 结构性优化总结（7 阶段 + 测试补强）

## 一、优化背景

基于 codebase-memory-mcp 知识图谱（去噪后 2114 节点 / 3130 边）对 `src/` 的结构性 review，识别出 7 项优化空间：高复杂度函数、启动恢复路径过重、终态判定重复、队列状态机无重入保护且无单测、配置同步阻塞 + 静默漂移、死代码。分 7 个独立可交付、可单测、可回滚的阶段落地，全程不破坏 **no-auto-fail 核心不变量**（永不写 `status='failed'`，只释放槽位 + 保持 `analyzing`）。

## 二、执行原则

- **测试先行**：行为变更模块先有测试锁定现状再加改动（阶段 1 在阶段 5 之前）。
- **纯函数先行**：纯函数抽取优先于行为变更（阶段 2/3/4 在阶段 5 之前）。
- **低风险先行**：死代码清理（阶段 0）最先，行为变更（阶段 5/6）后置。
- **每阶段独立 commit，任一可单独 `git revert`**。

## 三、各阶段改动

### 阶段 0 — P3-B: larkBot 死代码清理（258c2f8）
- 删除 `src/services/larkBot.js`（全 `src/` 无 require，确认死代码）。
- `jest.config.js` 删除 `!src/services/larkBot.js` 排除行，`collectCoverageFrom` 收敛为 `src/**/*.js`。
- `package.json` 移除 `@larksuiteoapi/node-sdk` 依赖。
- 不动 `src/utils/config.js` 的 `config.lark` 配置读取（配置层，避免误伤）。

### 阶段 1 — P3-A: queueManager 单测补齐（e54d3c3）
- 新建 `tests/unit/queueManager.test.js`（304 行）。
- 单例（`module.exports = new QueueManager()`）用 `jest.isolateModules` 每用例独立实例。
- 覆盖全部公开方法：enqueue / tryDispatch / markRunning / complete / fail / cancel / getQueueStatus / getTaskPosition / getAgentLoad / isRunning / restore / setPersistCallback。
- **queueManager 覆盖率从 0 提升至 100%**，为阶段 5 建立回归基线。

### 阶段 2 — P1-C: runAnalysis 终态判定抽取（734df29）
- 新增纯函数 `decideTerminalState(outputCheck, ctx)`，返回 `{terminal, patch, releaseSlot}`，schema 强制无 `'failed'`。
- `runAnalysis` 正常路径与 catch 路径共用同一判定，消除两处漂移。
- catch-completed 分支（openclawRunner.js 原 L795-808）此前**无覆盖**，新增用例填补：mock spawn 抛错 + checkOutput 返回 complete:true → 断言 `meta.status==='completed'`。
- 副作用（duration/completedAt/cleanupWatcher）留在 runAnalysis，纯函数不碰时间。

### 阶段 3 — P1-B: restoreQueue 纯函数化（07e42ce）
- 新建 `src/services/restoreClassifier.js`，纯函数 `classifyTaskForRestore(meta, outputCheck, ctx)` 返回 `{action:'reenqueue'|'complete'|'hold', patch, incomplete}`。
- hold 路径（产物不完整/无输出）**绝不写 `status='failed'`**，只记 `failReason`/`failCategory`。
- `src/server.js#restoreQueue` 重写为编排：循环 → checkOutput → classifyTaskForRestore → 按 action 分流 + 落 patch。
- 保留 90s `setTimeout` 延迟复查、FIFO 排序、`restore` + `tryDispatch` 链。
- 新建 `tests/unit/restoreClassifier.test.js`（9 用例）覆盖四分支 + 边界。

### 阶段 4 — P1-A: trajectoryWatcher.watch 拆分（a8fc131）
- 抽纯函数 `parseChunk(chunkText, ctx)` → `{events, modelCompleted, sessionEnded, terminals, ctx}`，ctx 含 `pendingLastStopReason`/`lastEmittedTerminalTs`。
- 抽 `buildTerminalEmitPayload(cls, evt, stopReason)` 组装载荷。
- `watch()` 瘦身为编排，**严格保留 setImmediate 时序契约**（首次消化历史在 setImmediate 内，确保 `.on()` 先注册）。
- 外部契约不变：`emitter.close`、`watch()` 返回形状、`subscribe()` 共享池、`classifyTerminal` 行为。
- 新增 9 个 parseChunk 用例（多行/stopReason 刷新/terminal 触发/重置/防重复 ts/跨 chunk ctx/容错/空输入/载荷形状）。

### 阶段 5 — P2-A: queueManager 状态机重入守卫（d69c079）
- 构造器加 `_dispatching` / `_pendingSlotOps` 字段。
- `tryDispatch` 期间置守卫；`complete`/`fail` 若在守卫内被调，推入 `_pendingSlotOps` 延迟到 emit 返回后执行，避免 running Map 在 `emit('dispatch')` 监听器链中被同步改写。
- `_drainPendingSlotOps` 同步循环排空，drain 期间再置守卫防嵌套，末尾递归检测新累积 op。
- drain 用同步循环（非 setTimeout），延迟为微秒级，不改变槽位释放时序语义。
- not-found 早退语义在延迟路径保持（drain 重查 `running.get` 不在则跳过）。
- 新增 5 个重入守卫用例 + 2 个嵌套 drain 用例（阶段 3e659cc 补）。

### 阶段 6 — P2-B: configManager 异步化与 drift 检测（9dc1f19）
- `backupConfig` → async，`fsPromises.copyFile`（ENOENT 首次写入正常跳过）。
- `_saveConfig` → `await fsPromises.writeFile`，非阻塞事件循环。
- `_syncToOpenclawJson` → async，`execSync` → promisified `exec`（5s timeout + SIGTERM）。
- 失败不再吞错/抛出，返回 drift 描述记 `log.warn`；agents.json 已写成功不回滚（source of truth）。
- schema 校验失败保留异步回滚，避免容器重启时 Gateway 启动失败。
- `src/services/configManager.js` 已无 `execSync`/`writeFileSync`（仅 getConfig 缓存用的 statSync/readFileSync）。
- 新增 3 个 drift 用例 + 4 个成功/跳过路径用例（阶段 3e659cc 补）。

## 四、测试卫生修复（8640894）

**问题**：本机真实 `~/.openclaw/openclaw.json` 存在 → configManager 注册校验 `_getRegisteredOpenClawAgentIds` 读到真实注册表 → 拒绝测试用 id（agent-backup/agent-new 等）→ `npm test` 本机 8 failed。

**根因**：测试未隔离 `OPENCLAW_CONFIG_FILE`。`configManager.js` L17 在模块加载时固化 `OPENCLAW_JSON` 常量。

**修复**：`tests/unit/configManager.test.js` 顶层 beforeEach + `tests/integration/settings.test.js` beforeAll 在 `require` server/configManager **之前**设 `OPENCLAW_CONFIG_FILE` 指向不存在路径，使注册校验返回 null 跳过、`_syncToOpenclawJson` access 失败跳过同步。drift 测试块自管 env 指向真实临时 openclaw.json 测 drift 路径。afterEach/afterAll 还原 env。

**结果**：`npm test` 本机 **404/404 通过，21 suite，退出码 0**。

## 五、测试补强（3e659cc）

针对修改代码的直接测试缺口补强：

- **缺口 1（configManager drift 成功/跳过路径）**：4 用例覆盖 L214-221 成功同步、L208 touched===0 跳过、L178-179 JSON 损坏 drift、L202-205 timeoutSecondsDefault schema 守护。configManager 覆盖 stmts 82.02→85.71、lines 85.26→88.94。
- **缺口 2（queueManager 嵌套 drain L157）**：2 用例覆盖 drain 期间产生新 pending op 时的递归排空与链式调度。
- **诚实标注**：L181「schema 不符跳过」分支经分析在 saveAgents 路径下**不可达**（注册校验与同步校验读同一 list，要求一致），未硬造用例覆盖，属防御性死分支。

## 六、未做项（暂缓）

- **缺口 3（阶段 3 restoreQueue 集成测试）**：classifyTaskForRestore 纯函数有单测，但 server.js restoreQueue 编排（90s setTimeout 复查、FIFO、restore+tryDispatch）只靠既有集成测试间接覆盖，未新增针对重构后编排的测试。工作量大，暂缓。
- **缺口 4（阶段 4 watch 时序契约显式断言）**：watch 端到端用例是旧回归用例，setImmediate 时序靠继承覆盖，未新增显式时序断言。工作量大，暂缓。
- **configManager branches 拉过 75%**：当前 70.86<75，剩余未覆盖多为异常路径（acquireLock 重试循环 L64-75、EACCES 权限分支 L129-136、各校验错误分支），需补异常路径用例，工作量中等，暂缓。
- **阶段 7（前端 app.js 拆分）**：可选/低优先，前端无自动化测试网，建议有 e2e/冒烟脚本前不强行推进。

## 七、验证结论

- `npm test`：**404/404 通过，21 suite，退出码 0**。
- `npm run test:coverage`：全局阈值仍红灯（statements 72.26 / branches 60.51 / lines 73.72），但这是**项目预存状态**（基线 ade30a5 退出码也是 1：67.76/56.12/73.85/69.5），本次 7 阶段持续抬升了所有指标（functions 已跨过 80 阈值）。全局阈值不过因 `src/` 多个文件覆盖偏低拖累均值，填平需更大范围补测。
- **no-auto-fail 不变量**：`grep "status: 'failed'" src/` 零结果。
- **零回归**：阶段 6 vs 阶段 5 基线 worktree 对比，失败数 8→8 不变（皆环境耦合），通过数持续上升。

## 八、commit 清单

```
3e659cc test: 补 configManager drift 成功路径 + queueManager 嵌套 drain 用例
8640894 test: 隔离本机真实 ~/.openclaw/openclaw.json，本机 npm test 全绿
9dc1f19 refactor(stage6): configManager 异步化 + drift 检测
d69c079 refactor(stage5): queueManager 加重入守卫，消除 running Map 迭代中被改写隐患
a8fc131 refactor(stage4): 拆分 trajectoryWatcher.watch，抽取 parseChunk 纯函数
07e42ce refactor(stage3): 抽取 classifyTaskForRestore，restoreQueue 纯函数化
734df29 refactor(stage2): 抽取 decideTerminalState，消除 runAnalysis 终态判定漂移
e54d3c3 test(stage1): 补 queueManager 单测，覆盖率从 0 提升至 100%
258c2f8 refactor(stage0): 移除 larkBot 死代码及 @larksuiteoapi/node-sdk 依赖
```

## 九、对后续开发的指导

1. **改 configManager 前必跑 `npm test`**：注册校验读真实 openclaw.json，测试已隔离 env；若新增校验逻辑，注意 `_getRegisteredOpenClawAgentIds`（同步 fs）与 `_syncToOpenclawJson`（异步 fsPromises）读同一文件的不同 catch 行为。
2. **改 queueManager 状态机**：complete/fail 的延迟语义由 `_dispatching` 守卫保证；新增触发 dispatch 的方法时，若在 `emit('dispatch')` 监听器内同步调用，会被自动推迟，无需手动处理。
3. **no-auto-fail 守护点**：`decideTerminalState`（openclawRunner）与 `classifyTaskForRestore`（restoreClassifier）是两道纯函数安全网，schema 强制无 `'failed'`；新增终态判定路径应复用它们，不要另写。
4. **trajectoryWatcher 时序**：`watch()` 的 setImmediate 契约不可破——首次消化历史必须在 setImmediate 内，否则 `.on('terminal')` 注册晚于首次 emit 会丢事件。
5. **configManager 同步失败不再致命**：openclaw.json sync 失败只记 drift 日志，agents.json 照常写；排查「OpenClaw UI 显示旧 model」时先看 `[configManager] drift` warn。
6. **覆盖率门禁红灯是预存债**：全局阈值未达非本次引入，后续补测应优先 routes/middleware 等低覆盖文件。
