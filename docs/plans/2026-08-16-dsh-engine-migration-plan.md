# dsh 引擎迁移实施计划

> **For Claude:** REQUIRED SUB-SKILL: Use superpowers:executing-plans to implement this plan task-by-task.

**Goal:** 为 FAQ-V2 平台新增 dsh（deepseek-harness）第三执行引擎，与 openclaw/pi 共存，走 SDK JSON-RPC 命名会话路线。

**Architecture:** 镜像式新增 DshEngine + DshSessionInspector（对照 PiEngine/PiSessionInspector 结构），全局把 `=== 'pi'` 判定扩展为 `['pi','dsh'].includes()`；auto-fail 语义；独立 Dockerfile.dsh 部署。设计依据：`docs/plans/2026-08-16-dsh-engine-migration-design.md`（已批准）。

**Tech Stack:** Node.js/CommonJS、Jest、`@deepseek-ai/dsh-sdk-client`（锁定 rc 版本）、Node 内置 `zlib.zstdDecompressSync`、Docker。

**约定：** 每任务完成后 `npm test`（现有失败基线除外）再提交；提交信息用中文 conventional 风格（参照 `git log`）。绝不 `git add .`（`.codebuddy/`、`graphify-out/` 禁止入库）。

---

### Task 1: 安装 SDK 依赖并打通引擎分发

**Files:**
- Modify: `package.json`（dependencies）
- Modify: `src/services/agentEngine/index.js`
- Test: `tests/unit/engines/getEngine.test.js`（新建）

**Step 1: 安装 SDK（锁定版本）**

```bash
npm i -E @deepseek-ai/dsh-sdk-client@<当前 rc 确切版本>
```

`-E` 钉死版本（rc 上游有破坏性变更风险）。安装后用 `npm ls @deepseek-ai/dsh-sdk-client` 确认。若包名/导出与调研不符（`DeepSeekHarness` 类），读 `node_modules/@deepseek-ai/dsh-sdk-client/README.md` 校正后续任务中的 API 用法。

**Step 2: 写失败测试**

```js
// tests/unit/engines/getEngine.test.js
'use strict';
const { getEngine } = require('../../../src/services/agentEngine');

describe('getEngine 引擎分发', () => {
  test('dsh 引擎可解析且实现 6 方法接口', () => {
    const e = getEngine('dsh');
    expect(e.name).toBe('dsh');
    for (const m of ['buildCommand', 'parseCliResult', 'getSessionInspector', 'getRestartRecoveryStrategy', 'nudge', 'safeRunAnalysis']) {
      expect(typeof e[m]).toBe('function');
    }
  });
  test('未知引擎抛错', () => {
    expect(() => getEngine('nope')).toThrow('unknown engine');
  });
});
```

**Step 3: 运行确认失败**

Run: `npx jest tests/unit/engines/getEngine.test.js`
Expected: FAIL（Cannot find module './DshEngine'）

**Step 4: 修改 index.js（照 pi 惰性加载写法）**

在 `src/services/agentEngine/index.js` 的 `getPiEngine` 之后加同构的 `getDshEngine`，`getEngine` 加一行：

```js
let dshEngine = null;
function getDshEngine() {
  if (!dshEngine) {
    const DshEngine = require('./DshEngine');
    dshEngine = new DshEngine();
  }
  return dshEngine;
}
// getEngine 内：
if (key === 'dsh') return getDshEngine();
```

**Step 5: 创建 DshEngine 空骨架使测试通过**（完整实现见 Task 5）

```js
// src/services/agentEngine/DshEngine.js
'use strict';
class DshEngine {
  constructor() { this.name = 'dsh'; }
  buildCommand() { throw new Error('not implemented'); }
  parseCliResult() { throw new Error('not implemented'); }
  getSessionInspector() { throw new Error('not implemented'); }
  getRestartRecoveryStrategy() { return 'fail-fast'; }
  nudge() { throw new Error('not implemented'); }
  safeRunAnalysis() { throw new Error('not implemented'); }
}
module.exports = DshEngine;
```

**Step 6: 运行确认通过**

Run: `npx jest tests/unit/engines/getEngine.test.js`
Expected: PASS

**Step 7: 提交**

```bash
git add package.json package-lock.json src/services/agentEngine/index.js src/services/agentEngine/DshEngine.js tests/unit/engines/getEngine.test.js
git commit -m "feat(engine): dsh 引擎接入 SDK 依赖与 getEngine 分发（TDD）"
```

---

### Task 2: configManager 白名单与豁免扩展

**Files:**
- Modify: `src/services/configManager.js:48,192,298,348`
- Test: `tests/unit/configManager.test.js`（现有文件加用例；若无 pi-skip 用例文件，找到覆盖 L48/192 的既有测试文件扩展）

**Step 1: 写失败测试**（在现有 configManager 测试文件追加）

```js
test('dsh agent 通过引擎白名单校验', () => {
  // 构造 engine:'dsh' 的 agent 走 validateAgentConfig/saveAgents，不应抛错
  // 照抄同文件内 pi agent 豁免用例的写法，把 'pi' 换 'dsh'
});
test('dsh agent 跳过 openclaw.json 同步', () => {
  // 照抄 pi-skip 同步用例
});
```

**Step 2: 运行确认失败**

Run: `npx jest tests/unit/ -t "dsh agent"`
Expected: FAIL（白名单拒绝 dsh）

**Step 3: 实现（4 处小改）**

- L48: `const validEngines = ['openclaw', 'pi', 'dsh'];`
- L192: `if (['pi', 'dsh'].includes(a.engine)) continue;`
- L298: `agents.filter(a => !['pi', 'dsh'].includes(a.engine))`
- L348: `!['pi', 'dsh'].includes(agent.engine)`

**Step 4: 运行确认通过**

Run: `npx jest tests/unit/configManager`（实际文件名以 tests/unit/ 下 configManager 相关为准）
Expected: PASS（含既有 pi 用例不回归）

**Step 5: 提交**

```bash
git add src/services/configManager.js tests/unit/
git commit -m "feat(config): configManager 引擎白名单与 openclaw 同步豁免纳入 dsh（TDD）"
```

---

### Task 3: restoreClassifier 与 server.js 扫描跳过

**Files:**
- Modify: `src/services/restoreClassifier.js:62`
- Modify: `src/server.js:318`
- Test: restoreClassifier 现有测试文件（`tests/unit/restoreClassifier*.test.js`，以实际为准）

**Step 1: 写失败测试**：照抄 restoreClassifier 现有 "pi+产物不齐→立即 fail" 用例，engine 改 `'dsh'`。

**Step 2: 运行确认失败** → FAIL

**Step 3: 实现**：`restoreClassifier.js:62` 改 `if (['pi', 'dsh'].includes(meta.engine))`；`server.js:318` 改 `if (['pi', 'dsh'].includes(task.engine)) continue;`（注释同步更新）。

**Step 4: 运行确认通过**（含 pi 用例不回归）

**Step 5: 提交**

```bash
git add src/services/restoreClassifier.js src/server.js tests/unit/
git commit -m "feat(engine): 重启恢复与 analyzing 扫描纳入 dsh 快速失败语义（TDD）"
```

---

### Task 4: DshSessionInspector（zstd 解码 + 摘要映射）

**Files:**
- Create: `src/services/agentEngine/DshSessionInspector.js`
- Test: `tests/unit/engines/dshSessionInspector.test.js`、`tests/unit/engines/dshSessionSummary.test.js`

**前置探针**（设计风险项：会话文件布局未实测）：先写一个小脚本或在测试里用真实 `$DSH_HOME`（若本机已装 dsh）确认命名会话文件名规则；无真实环境则按设计约定 `<sessionKey>.jsonl.zstd` 实现，并加 `ponytail:` 注释标记该假设与升级路径（E2E 时校准）。

**Step 1: 写失败测试**

```js
// dshSessionInspector.test.js —— 构造临时目录 + zstd 压缩的 JSONL fixture
// （zlib.zstdCompressSync 生成；Node 版本需 ≥22.15，先 node -v 确认）
test('getTranscript 增量解析 session 事件', ...);
test('读不到会话文件返回空消息数组', ...);

// dshSessionSummary.test.js —— summarizeEvents 映射
test('assistant/message→text、tool/call→tool、tool/result→tool-result', ...);
test('输出形状与 pi 版 summarizeEvents 一致', () => {
  // 断言每个条目含 pi 版相同字段键集合（对照 PiSessionInspector.js 导出的 summarizeEvents）
});
```

**Step 2: 运行确认失败** → FAIL

**Step 3: 实现**：镜像 `PiSessionInspector.js` 结构（增量 offset/remainder 缓存、`getTranscript()`、`resolveSessionId()` 等接口逐一对齐）；解码用 `zlib.zstdDecompressSync`；同文件导出 dsh 版 `summarizeEvents(events)`，输出 `{type:'text'|'tool'|'tool-result', ...}` 与 pi 版同键。

**Step 4: 运行确认通过**

Run: `npx jest tests/unit/engines/dshSession`
Expected: PASS

**Step 5: 提交**

```bash
git add src/services/agentEngine/DshSessionInspector.js tests/unit/engines/
git commit -m "feat(engine): DshSessionInspector 会话解析与摘要映射（TDD）"
```

---

### Task 5: DshEngine 完整实现（替换 Task 1 骨架）

**Files:**
- Modify: `src/services/agentEngine/DshEngine.js`
- Test: `tests/unit/engines/dshEngine.test.js`、`dshEngineRun.test.js`（对照 piEngine*.test.js 三个文件的组织方式）

**Step 1: 写失败测试**（对照 piEngine.test.js / piEngineRun.test.js / piEngineSpawn.test.js 逐组镜像）：
- 配置透传：model/baseUrl/thinking 映射进 spawn 参数与环境变量（`DEEPSEEK_BASE_URL` 仅 baseUrl 非空时注入；`DSH_PERMISSION_MODE=danger-full-access`；`DSH_HOME`）
- 终态：mock SDK `run()` 返回后，checkOutput 三文件齐全→completed / 不齐→failed
- failCategory 四分支：`dsh-timeout`（Promise.race）、`dsh-model-error`、`dsh-runtime-error`、`killed-by-user`
- nudge 时序：abort→轮询≤6s→同 sessionKey 重跑（mock childRegistry）
- `_runGen` 代际校验：过期 run 的终态写入被丢弃

SDK 交互全部 mock（`jest.mock('@deepseek-ai/dsh-sdk-client')`），不依赖真实 API。

**Step 2: 运行确认失败** → FAIL

**Step 3: 实现**：逐段对照 `PiEngine.js`（280 行）改写——
- `_spawnDsh()`：SDK 构造（cwd=taskDir、env 注入），子进程句柄登记 `childRegistry`（SDK 暴露 child process 的方式以 README 为准；拿不到句柄则登记 SDK 实例 + 自定义 kill，加 `ponytail:` 注释）
- 提示词注入：任务目录写 `AGENTS.md`（内容自 `skills/faq-analysis/SKILL-dsh.md` 读取，Task 7 产出；测试中用临时文件）
- `_executeRun()`：`harness.run(prompt, { session: sessionKey })` + `Promise.race` 超时；RunResult→`parseCliResult` 等价判定；`_finalize()` 照搬 `_runGen` + abort 保护
- `nudge()`：照搬 pi 的 kill→等退出→同 session 重跑骨架
- sessionKey：`faq-<taskId>-<ts>-<uuid8>`（连字符规则，照 PiEngine L62 附近实现），写 `meta.dshSessionId`
- API key：`process.env.DEEPSEEK_API_KEY` 透传；日志不打印 key（抽查 logger 输出）

**Step 4: 运行确认通过**

Run: `npx jest tests/unit/engines/dshEngine`
Expected: PASS

**Step 5: 全量回归**

Run: `npm test`
Expected: 现有基线外无新失败

**Step 6: 提交**

```bash
git add src/services/agentEngine/DshEngine.js tests/unit/engines/
git commit -m "feat(engine): DshEngine 完整生命周期——SDK 命名会话/auto-fail/nudge（TDD）"
```

---

### Task 6: 路由层按 engine 分发（monitor/session/stream）

**Files:**
- Modify: `src/routes/settings.js:64,65,71,87`
- Modify: `src/routes/tasks/session.js:40-44`
- Modify: `src/routes/tasks/stream.js:110-111,230-242`

**Step 1: 写失败测试**：在 `tests/integration/settings.test.js`（或 pi-monitor 现有覆盖文件）加用例：mock 一个 `meta.engine==='dsh'` 的运行中任务，`GET /api/settings/pi-monitor` 应返回其摘要且 `engine:'dsh'`。

**Step 2: 运行确认失败** → FAIL

**Step 3: 实现**：三处 `=== 'pi'` 判定改 `['pi', 'dsh'].includes(...)`；inspector 取法改 `getEngine(meta.engine)`（不再硬编码 `getEngine('pi')`）；响应里 `engine` 字段用 `meta.engine`。**端点路径与响应形状不变**（前端零改）。

**Step 4: 运行确认通过**（含 pi 用例不回归）

**Step 5: 提交**

```bash
git add src/routes/ tests/integration/
git commit -m "feat(routes): pi-monitor/session/stream 端点按 engine 分发支持 dsh（TDD）"
```

---

### Task 7: SKILL-dsh.md 平移

**Files:**
- Create: `skills/faq-analysis/SKILL-dsh.md`

**Step 1**：复制 `skills/faq-analysis/SKILL-pi.md`，头部改 dsh skill frontmatter（`name`/`description` 两字段，对照 deepseek-harness `packages/skill/skill-filesystem/README.md` 的格式要求）；正文保留三文件输出契约与 awk 自检模式；删除 pi 专属措辞（如 `--session-id` 说明）。

**Step 2: 校验**：`head -20 skills/faq-analysis/SKILL-dsh.md` 人工核对 frontmatter。

**Step 3: 提交**

```bash
git add skills/faq-analysis/SKILL-dsh.md
git commit -m "feat(skill): SKILL-dsh.md 自 SKILL-pi.md 平移（frontmatter 适配）"
```

---

### Task 8: 集成测试 engine-routes-dsh

**Files:**
- Create: `tests/integration/engine-routes-dsh.test.js`（镜像 `engine-routes-pi.test.js`）

**Step 1**：复制 pi 版，engine 全部换 dsh；SDK 用 fake 子进程或 `jest.mock`（照 Task 5 mock 方式）。覆盖：trigger→queueManager 槽位→nudge→abort（killOk）→pi-monitor 摘要。

**Step 2: 运行**

Run: `npx jest tests/integration/engine-routes-dsh.test.js`
Expected: PASS（此任务测试先行会 FAIL，允许测试与 Task 6 遗留缺口互相暴露，补齐后过）

**Step 3: 提交**

```bash
git add tests/integration/engine-routes-dsh.test.js
git commit -m "test(integration): dsh 引擎路由全链路集成测试"
```

---

### Task 9: 部署三件套（从 pi 版复制改）

**Files:**
- Create: `Dockerfile.dsh`、`docker-compose.dsh.yml`、`deploy/supervisord.dsh.conf`

**Step 1**：`cp Dockerfile.pi Dockerfile.dsh` 等三复制，按设计第 5 节改：基底 `node:22-bookworm-slim`；`npm i -E @deepseek-ai/dsh@<锁定版本> @deepseek-ai/dsh-sdk-client@<锁定版本>`；`.pi`→`.dsh` 目录；compose 加 `DEEPSEEK_API_KEY`、`DSH_HOME=/home/node/.dsh`、`DSH_PERMISSION_MODE=danger-full-access`、`dsh-home` 卷；supervisord 只管 faq-web + 子进程注释。

**Step 2: 构建验证**（本地，不部署生产）：

```bash
docker build -f Dockerfile.dsh -t faq-dsh-test .
```
Expected: 构建成功；`docker run --rm faq-dsh-test node -v` ≥22.19。

**Step 3: 提交**

```bash
git add Dockerfile.dsh docker-compose.dsh.yml deploy/supervisord.dsh.conf
git commit -m "feat(deploy): dsh 独立部署三件套（node:22 + 版本锁定）"
```

---

### Task 10: E2E 手动验收（需真实 API key，执行者按清单跑）

1. dev 环境配 `DEEPSEEK_API_KEY`，`npm run dev`
2. agents.json 加 `dsh-flash` agent（engine:"dsh"、model:"deepseek-v4-flash"）
3. 上传 `test-files/original.md` + `test-files/faq.md` → 触发 dsh agent
4. 验收：5–15min 内 output/ 三文件齐全；meta 含 dshSessionId；设置页 pi-monitor 面板见运行中摘要→终态；nudge 一次确认同会话续上下文；abort 确认 killOk
5. 换火山方舟 `baseUrl` 重跑同夹具，确认 thinking 兼容（不兼容则记录，走 llm-pi-ai 适配器立项）
6. 全量 `npm test` + openclaw agent 抽查一任务无回归

**完成后**：验收结果记录到 meta/对话，另起任务决定 pi 删除时机。

---

## 依赖顺序

Task 1 → 2 → 3（可与 2 并行）→ 4 → 5（依赖 4 的 inspector）→ 6（依赖 5）→ 7（Task 5 引用但可后补，测试用临时文件占位）→ 8 → 9 → 10。
