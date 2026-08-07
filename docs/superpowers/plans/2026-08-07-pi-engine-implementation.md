# pi agent 引擎迁移实施计划

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 在 FAQ-V2 平台引入 pi agent 作为可选执行引擎（`engine: "pi"`），与现有 OpenClaw 引擎并存、按 agent 配置切换，openclaw 路径行为零变化。

**Architecture:** 引擎抽象层——`agentEngine/` 目录下 `OpenClawEngine`（薄包装现有 openclawRunner）与 `PiEngine`（新实现）双实现；`taskDispatcher.js` 承载 dispatch 监听做引擎分发；`childRegistry.js` 共享子进程注册表。所有 S0 实测结论（NDJSON 输出、stopReason 判定、会话文件 cwd 编码、kill+resume nudge、单容器拓扑）已注入本计划，覆盖设计文档 `docs/reports/2026-08-05-pi-agent-migration-design.md` §6.1/§6.2/§6.5/§12.2 的过时假设（见交接文档 `2026-08-06-pi-agent-migration-handoff.md` §2）。

**Tech Stack:** Node.js（CommonJS）、Express、Jest、pino logger；pi CLI（Bun 编译二进制，`--print --mode json`）。

**两处对设计文档的有意偏离（S0 后定案）：**
1. 不传 `--session-dir`：S0 只实测了默认布局 `~/.pi/agent/sessions/<cwd编码>/<ts>_<id>.jsonl`，`--session-dir` 布局未验证。容器内 HOME=/home/node，挂载 `~/.pi` 即可。
2. nudge 用 kill+resume：S0 证实并发同 session 进程无法把消息送达运行中 agent，故 `PiEngine.nudge` = SIGTERM 旧进程 + 同 session-id 重跑。

---

## 文件结构

| 文件 | 职责 |
|---|---|
| 新建 `src/services/childRegistry.js` | 共享子进程注册表（taskId→ChildProcess），abort SIGTERM+5s SIGKILL |
| 新建 `src/services/taskDispatcher.js` | `queueManager.on('dispatch')` 监听，按 meta.engine 分发到引擎 |
| 新建 `src/services/agentEngine/index.js` | 引擎工厂 `getEngine(name)` |
| 新建 `src/services/agentEngine/OpenClawEngine.js` | 包装 openclawRunner，零侵入 |
| 新建 `src/services/agentEngine/PiEngine.js` | pi CLI 全生命周期（buildCommand/parseCliResult/run/nudge） |
| 新建 `src/services/agentEngine/PiSessionInspector.js` | JSONL 会话定位与转写读取 |
| 新建 `src/services/agentEngine/OpenClawSessionInspector.js` | 包装 sessionStore/sqliteReader |
| 修改 `src/services/openclawRunner.js` | `_runningChildren`→childRegistry；删 dispatch 监听 |
| 修改 `src/services/configManager.js` | engine 字段校验；pi 跳过 openclaw.json 注册检查与同步 |
| 修改 `src/server.js` | `initDispatcher()`；startAnalyzingScan 跳过 pi |
| 修改 `src/services/restoreClassifier.js` | pi 任务 immediate 判定 |
| 修改 `src/routes/tasks/agent.js` | nudge/abort 走引擎+childRegistry |
| 修改 `src/routes/tasks/stream.js` | pi 分支 SSE |
| 修改 `src/routes/tasks/session.js` | pi 分支会话信息 |
| 修改 `src/routes/trigger.js` | 命令预览引擎感知 |
| 新建 `skills/faq-analysis/SKILL-pi.md` | SKILL 的 pi 变体（exec→bash） |
| 新建 `Dockerfile.pi` / 修改 compose | 单容器 app+pi（S10，本计划仅产出文件，部署另验） |
| 测试 `tests/unit/childRegistry.test.js`、`tests/unit/taskDispatcher.test.js`、`tests/unit/engines/*.test.js` | 各模块单测 |

---

### Task 1: childRegistry.js（提取子进程注册表）

**Files:**
- Create: `src/services/childRegistry.js`
- Test: `tests/unit/childRegistry.test.js`

- [ ] **Step 1: 写失败测试**

```javascript
// tests/unit/childRegistry.test.js
'use strict';
const { EventEmitter } = require('events');

function fakeChild() {
  const c = new EventEmitter();
  c.killed = false;
  c.kill = jest.fn((sig) => { c.killed = true; c.lastSig = sig; });
  return c;
}

const childRegistry = require('../../src/services/childRegistry');

describe('childRegistry', () => {
  test('register/get/unregister 基本生命周期', () => {
    const c = fakeChild();
    childRegistry.register('t1', c);
    expect(childRegistry.get('t1')).toBe(c);
    childRegistry.unregister('t1');
    expect(childRegistry.get('t1')).toBeUndefined();
  });

  test('abort 对已注册任务发 SIGTERM 并返回 true', () => {
    const c = fakeChild();
    childRegistry.register('t2', c);
    expect(childRegistry.abort('t2')).toBe(true);
    expect(c.kill).toHaveBeenCalledWith('SIGTERM');
    childRegistry.unregister('t2');
  });

  test('abort 对未注册任务返回 false', () => {
    expect(childRegistry.abort('nope')).toBe(false);
  });

  test('listRunning 返回已注册 taskId', () => {
    const c = fakeChild();
    childRegistry.register('t3', c);
    expect(childRegistry.listRunning()).toContain('t3');
    childRegistry.unregister('t3');
  });
});
```

- [ ] **Step 2: 运行确认失败**

Run: `npx jest tests/unit/childRegistry.test.js`
Expected: FAIL（Cannot find module '../../src/services/childRegistry'）

- [ ] **Step 3: 实现**

```javascript
// src/services/childRegistry.js
'use strict';

// 共享子进程注册表：taskId -> ChildProcess。两个引擎共用，abortTask 不再访问引擎内部 Map。
const children = new Map();

function register(taskId, child) {
  children.set(taskId, child);
}

function unregister(taskId) {
  children.delete(taskId);
}

function get(taskId) {
  return children.get(taskId);
}

function abort(taskId) {
  const child = children.get(taskId);
  if (!child) return false;
  child.kill('SIGTERM');
  setTimeout(() => { if (!child.killed) child.kill('SIGKILL'); }, 5000);
  return true;
}

function listRunning() {
  return Array.from(children.keys());
}

module.exports = { register, unregister, get, abort, listRunning };
```

- [ ] **Step 4: 运行确认通过**

Run: `npx jest tests/unit/childRegistry.test.js`
Expected: PASS（4 tests）

- [ ] **Step 5: 提交**

```bash
git add src/services/childRegistry.js tests/unit/childRegistry.test.js
git commit -m "refactor(engine): 提取共享子进程注册表 childRegistry（S2 前置）"
```

---

### Task 2: openclawRunner 切换到 childRegistry 并删除 dispatch 监听

**Files:**
- Modify: `src/services/openclawRunner.js:26`（`_runningChildren` 声明）、`:237-300`（runCliAndRegister）、`:302-325`（abortTask）、`:933-940`（dispatch 监听）、`:942-963`（exports）

- [ ] **Step 1: 替换注册表声明**

把 `openclawRunner.js:26` 的：

```javascript
const _runningChildren = new Map();
```

替换为：

```javascript
const childRegistry = require('./childRegistry');
```

- [ ] **Step 2: 替换全部 `_runningChildren` 使用点**

在 `runCliAndRegister`（:237 起）中把 `_runningChildren.set(taskId, child)` 改为 `childRegistry.register(taskId, child)`；在 child 的 exit/close 回调中把 `_runningChildren.delete(taskId)` 改为 `childRegistry.unregister(taskId)`。把 `abortTask`（:302 起）函数体改为：

```javascript
function abortTask(taskId) {
  return childRegistry.abort(taskId);
}
```

把 `listRunningTasks` 的实现改为 `return childRegistry.listRunning();`。

- [ ] **Step 3: 删除 dispatch 监听（移到 taskDispatcher）**

删除 `openclawRunner.js:933-940`：

```javascript
// 监听队列调度事件，自动执行分析任务
queueManager.on('dispatch', (tasks) => {
  for (const { taskId, agentId } of tasks) {
    queueManager.markRunning(taskId, agentId);
    // P1 修复：使用 safeRunAnalysis 替代裸 runAnalysis，避免 unhandledRejection
    safeRunAnalysis(taskId, agentId);
  }
});
```

- [ ] **Step 4: 运行现有全量测试确认无回归**

Run: `npm test`
Expected: 全绿（dispatch 监听的移除由 Task 3 的 taskDispatcher 补回；现有测试若依赖隐式监听，改为显式调用 `taskDispatcher.initDispatcher()` 或直接调 `safeRunAnalysis`——以测试报错信息为准最小修改）。

- [ ] **Step 5: 提交**

```bash
git add src/services/openclawRunner.js
git commit -m "refactor(engine): openclawRunner 子进程注册表切到 childRegistry，dispatch 监听外移"
```

---

### Task 3: agentEngine 工厂 + OpenClawEngine + taskDispatcher

**Files:**
- Create: `src/services/agentEngine/index.js`
- Create: `src/services/agentEngine/OpenClawEngine.js`
- Create: `src/services/agentEngine/OpenClawSessionInspector.js`
- Create: `src/services/taskDispatcher.js`
- Test: `tests/unit/engines/openclawEngine.test.js`、`tests/unit/taskDispatcher.test.js`

- [ ] **Step 1: 写失败测试**

```javascript
// tests/unit/engines/openclawEngine.test.js
'use strict';
jest.mock('../../../src/services/openclawRunner', () => ({
  buildCommand: jest.fn(() => ({ cmd: 'openclaw', args: ['agent'] })),
  safeRunAnalysis: jest.fn(async () => {}),
  nudgeAgent: jest.fn(async () => {}),
  decideTerminalState: jest.fn(() => ({ terminal: 'completed', patch: {}, releaseSlot: 'complete' }))
}));
const { getEngine } = require('../../../src/services/agentEngine');
const openclawRunner = require('../../../src/services/openclawRunner');

describe('getEngine + OpenClawEngine', () => {
  test('默认与显式 openclaw 都返回 openclaw 引擎', () => {
    expect(getEngine('openclaw')).toBe(getEngine());
    expect(getEngine(undefined).name).toBe('openclaw');
  });

  test('未知引擎名抛错', () => {
    expect(() => getEngine('bogus')).toThrow(/unknown engine/);
  });

  test('buildCommand 委托 openclawRunner（taskId 透传）', () => {
    const engine = getEngine('openclaw');
    const r = engine.buildCommand({ id: 'a' }, 'task-1', 'faq:task-1:1');
    expect(openclawRunner.buildCommand).toHaveBeenCalledWith('task-1', { id: 'a' }, 'faq:task-1:1');
    expect(r.cmd).toBe('openclaw');
  });

  test('parseCliResult：status ok 解析通过', () => {
    const engine = getEngine('openclaw');
    const r = engine.parseCliResult(JSON.stringify({ status: 'ok', result: { finalAssistantVisibleText: 'x' } }));
    expect(r.ok).toBe(true);
  });

  test('parseCliResult：非 ok / 坏 JSON 返回 ok:false', () => {
    const engine = getEngine('openclaw');
    expect(engine.parseCliResult(JSON.stringify({ status: 'error' })).ok).toBe(false);
    expect(engine.parseCliResult('not json').ok).toBe(false);
  });

  test('getRestartRecoveryStrategy 为 recheck', () => {
    expect(getEngine('openclaw').getRestartRecoveryStrategy()).toBe('recheck');
  });
});
```

```javascript
// tests/unit/taskDispatcher.test.js
'use strict';
const { EventEmitter } = require('events');

const mockSafeRun = jest.fn(async () => {});
jest.mock('../../src/services/agentEngine', () => ({
  getEngine: jest.fn(() => ({ safeRunAnalysis: mockSafeRun }))
}));

const queueManager = new EventEmitter();
queueManager.markRunning = jest.fn();
jest.mock('../../src/services/queueManager', () => queueManager);
jest.mock('../../src/services/fileManager', () => ({
  getMeta: jest.fn(async () => ({ engine: 'pi' }))
}));

const { initDispatcher } = require('../../src/services/taskDispatcher');

describe('taskDispatcher', () => {
  test('dispatch 事件按 meta.engine 分发并 markRunning', async () => {
    initDispatcher();
    queueManager.emit('dispatch', [{ taskId: 't1', agentId: 'a1' }]);
    await new Promise((r) => setImmediate(r));
    expect(queueManager.markRunning).toHaveBeenCalledWith('t1', 'a1');
    expect(mockSafeRun).toHaveBeenCalledWith('t1', 'a1');
  });
});
```

- [ ] **Step 2: 运行确认失败**

Run: `npx jest tests/unit/engines/openclawEngine.test.js tests/unit/taskDispatcher.test.js`
Expected: FAIL（模块不存在）

- [ ] **Step 3: 实现 OpenClawSessionInspector**

```javascript
// src/services/agentEngine/OpenClawSessionInspector.js
'use strict';

const sessionStore = require('../sessionStore');
const sqliteReader = require('../sqliteReader');

// 包装现有 SQLite 会话读取链路（beta.5 schema 适配已在 sessionStore 内）
class OpenClawSessionInspector {
  constructor(agentId) {
    this.agentId = agentId;
    this.dbPath = sessionStore.resolveDbPath(agentId);
  }

  _query(sql, params) {
    return sqliteReader.queryReadOnly(this.dbPath, sql, params);
  }

  async resolveSession(fullSessionKey) {
    const sessionId = await sessionStore.resolveSessionId(fullSessionKey, { query: (s, p) => this._query(s, p) });
    return sessionId ? { found: true, sessionId } : { found: false };
  }

  async getTranscript(fullSessionKey) {
    return sessionStore.getTranscript(fullSessionKey, {
      query: (s, p) => this._query(s, p),
      readTranscript: (sid) => sqliteReader.readTranscriptEvents(this.dbPath, sid)
    });
  }
}

module.exports = OpenClawSessionInspector;
```

- [ ] **Step 4: 实现 OpenClawEngine**

```javascript
// src/services/agentEngine/OpenClawEngine.js
'use strict';

const openclawRunner = require('../openclawRunner');
const OpenClawSessionInspector = require('./OpenClawSessionInspector');

class OpenClawEngine {
  constructor() {
    this.name = 'openclaw';
  }

  buildCommand(agentConfig, taskId, sessionKey) {
    return openclawRunner.buildCommand(taskId, agentConfig, sessionKey);
  }

  // 纯解析（无副作用）：与 _handleCliResult 的判定口径一致
  parseCliResult(stdout) {
    let json;
    try {
      json = JSON.parse(stdout);
    } catch (e) {
      return { ok: false, error: `JSON 解析失败: ${e.message}` };
    }
    if (json.status !== 'ok') {
      return { ok: false, error: `Agent 状态非 ok: ${JSON.stringify(json.status)}` };
    }
    return { ok: true, result: json };
  }

  getSessionInspector(agentId) {
    return new OpenClawSessionInspector(agentId);
  }

  getRestartRecoveryStrategy() {
    return 'recheck';
  }

  async nudge(taskId, agentConfig, sessionKey, message) {
    await openclawRunner.nudgeAgent(taskId, agentConfig, message, sessionKey);
    return true;
  }

  safeRunAnalysis(taskId, agentId) {
    return openclawRunner.safeRunAnalysis(taskId, agentId);
  }
}

module.exports = OpenClawEngine;
```

- [ ] **Step 5: 实现工厂 index.js**

```javascript
// src/services/agentEngine/index.js
'use strict';

const OpenClawEngine = require('./OpenClawEngine');

const engines = { openclaw: new OpenClawEngine() };

// PiEngine 惰性加载，避免 pi 模块在纯 openclaw 环境引入额外依赖失败
let piEngine = null;
function getPiEngine() {
  if (!piEngine) {
    const PiEngine = require('./PiEngine');
    piEngine = new PiEngine();
  }
  return piEngine;
}

function getEngine(name) {
  const key = name || 'openclaw';
  if (key === 'openclaw') return engines.openclaw;
  if (key === 'pi') return getPiEngine();
  throw new Error(`unknown engine: ${key}`);
}

module.exports = { getEngine };
```

- [ ] **Step 6: 实现 taskDispatcher**

```javascript
// src/services/taskDispatcher.js
'use strict';

const queueManager = require('./queueManager');
const fileManager = require('./fileManager');
const { getEngine } = require('./agentEngine');
const log = require('../utils/logger').createLogger('taskDispatcher');

let initialized = false;

function initDispatcher() {
  if (initialized) return;
  initialized = true;
  queueManager.on('dispatch', (tasks) => {
    for (const { taskId, agentId } of tasks) {
      Promise.resolve()
        .then(async () => {
          const meta = await fileManager.getMeta(taskId);
          const engine = getEngine(meta && meta.engine ? meta.engine : 'openclaw');
          queueManager.markRunning(taskId, agentId);
          engine.safeRunAnalysis(taskId, agentId);
        })
        .catch((err) => {
          log.error(`dispatch 处理失败，任务 ${taskId}:`, err);
          try { queueManager.fail(taskId); } catch (_) { /* ignore */ }
        });
    }
  });
}

module.exports = { initDispatcher };
```

- [ ] **Step 7: server.js 接入 dispatcher**

在 `src/server.js` 顶部 require 区加 `const { initDispatcher } = require('./services/taskDispatcher');`，并在 `await restoreQueue();`（:410）之后加 `initDispatcher();`。

- [ ] **Step 8: 运行测试**

Run: `npx jest tests/unit/engines/openclawEngine.test.js tests/unit/taskDispatcher.test.js && npm test`
Expected: 新测试 PASS，全量无回归。

- [ ] **Step 9: 提交**

```bash
git add src/services/agentEngine/ src/services/taskDispatcher.js src/server.js tests/unit/engines/ tests/unit/taskDispatcher.test.js
git commit -m "feat(engine): 引擎抽象层——工厂 + OpenClawEngine 薄包装 + taskDispatcher 分发"
```

---

### Task 4: PiEngine.parseCliResult（NDJSON 解析，S0 核心映射）

**Files:**
- Create: `src/services/agentEngine/PiEngine.js`（本任务先落 parseCliResult/buildCommand/getRestartRecoveryStrategy，run/nudge 在 Task 5）
- Test: `tests/unit/engines/piEngine.test.js`

- [ ] **Step 1: 写失败测试**

```javascript
// tests/unit/engines/piEngine.test.js
'use strict';
jest.mock('../../../src/services/fileManager', () => ({
  getTaskDir: (id) => `/app/data/tasks/${id}`
}));
jest.mock('../../../src/services/configManager', () => ({
  getSkillName: () => 'faq-analysis'
}));
const PiEngine = require('../../../src/services/agentEngine/PiEngine');

const engine = new PiEngine();

function ndjson(events) { return events.map((e) => JSON.stringify(e)).join('\n') + '\n'; }

const okStream = ndjson([
  { type: 'session', version: 3, id: 'faq:t1:1-abc', cwd: '/x' },
  { type: 'agent_start' },
  { type: 'turn_end', toolResults: [] },
  { type: 'agent_end', willRetry: false, messages: [
    { role: 'user', content: [{ type: 'text', text: 'q' }] },
    { role: 'assistant', stopReason: 'stop', content: [
      { type: 'thinking', thinking: 'hmm' },
      { type: 'text', text: 'DONE ' },
      { type: 'text', text: 'OK' }
    ] }
  ] },
  { type: 'agent_settled' }
]);

describe('PiEngine.parseCliResult', () => {
  test('成功流：ok + 文本块拼接 + sessionId', () => {
    const r = engine.parseCliResult(okStream);
    expect(r.ok).toBe(true);
    expect(r.finalText).toBe('DONE OK');
    expect(r.sessionId).toBe('faq:t1:1-abc');
    expect(r.stopReason).toBe('stop');
  });

  test('失败流（stopReason=error）：ok=false 且带 errorMessage', () => {
    const r = engine.parseCliResult(ndjson([
      { type: 'session', id: 's1' },
      { type: 'agent_end', willRetry: false, messages: [
        { role: 'assistant', stopReason: 'error', errorMessage: '401: {"code":"AuthenticationError"}', content: [] }
      ] }
    ]));
    expect(r.ok).toBe(false);
    expect(r.error).toMatch(/401/);
  });

  test('无 agent_end：ok=false', () => {
    expect(engine.parseCliResult(ndjson([{ type: 'session', id: 's' }])).ok).toBe(false);
  });

  test('空输出：ok=false', () => {
    expect(engine.parseCliResult('').ok).toBe(false);
  });
});

describe('PiEngine.buildCommand', () => {
  test('timeout 包裹 + 关键 flag + cwd 选项', () => {
    const { cmd, args, options } = engine.buildCommand(
      { id: 'a', model: 'volcengine-agent-plan/deepseek-v4-flash', thinking: 'high', timeout: 900 },
      't1',
      'faq:t1:1-abc'
    );
    expect(cmd).toBe('timeout');
    expect(args[0]).toBe('900');
    expect(args[1]).toBe('pi');
    expect(args).toContain('--mode'); expect(args).toContain('json');
    expect(args).toContain('--provider'); expect(args).toContain('volcengine-agent-plan');
    expect(args).toContain('--model'); expect(args).toContain('deepseek-v4-flash');
    expect(args).toContain('--session-id'); expect(args).toContain('faq:t1:1-abc');
    expect(args).toContain('--no-context-files');
    expect(args).toContain('--approve');
    expect(options.cwd).toBe('/app/data/tasks/t1');
  });

  test('thinking adaptive 映射为 high（pi 不支持 adaptive）', () => {
    const { args } = engine.buildCommand(
      { id: 'a', model: 'p/m', thinking: 'adaptive', timeout: 60 }, 't2', 'k'
    );
    const i = args.indexOf('--thinking');
    expect(args[i + 1]).toBe('high');
  });
});

describe('PiEngine.getRestartRecoveryStrategy', () => {
  test('immediate', () => expect(engine.getRestartRecoveryStrategy()).toBe('immediate'));
});
```

- [ ] **Step 2: 运行确认失败**

Run: `npx jest tests/unit/engines/piEngine.test.js`
Expected: FAIL（模块不存在）

- [ ] **Step 3: 实现 PiEngine（第一部分）**

```javascript
// src/services/agentEngine/PiEngine.js
'use strict';

const path = require('path');
const { spawn } = require('child_process');
const fileManager = require('../fileManager');
const configManager = require('../configManager');
const queueManager = require('../queueManager');
const childRegistry = require('../childRegistry');
const PiSessionInspector = require('./PiSessionInspector');
const log = require('../../utils/logger').createLogger('piEngine');

const LOG_PREFIX = '[PiEngine]';
const PI_SUPPORTED_THINKING = ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'];

class PiEngine {
  constructor() {
    this.name = 'pi';
  }

  _mapThinking(level) {
    if (!level) return 'medium';
    return PI_SUPPORTED_THINKING.includes(level) ? level : 'high';
  }

  buildCommand(agentConfig, taskId, sessionKey) {
    const taskDir = fileManager.getTaskDir(taskId);
    const skillName = configManager.getSkillName();
    const skillPath = path.resolve(__dirname, '../../../skills', skillName, 'SKILL-pi.md');
    const [provider, modelId] = String(agentConfig.model).split('/');
    const prompt = `任务目录：${taskDir}\n\n重要提醒：请严格基于 original.md 内容进行分析，禁止使用外部知识，禁止委派子任务，所有三个输出文件（revised-faq.md、analysis-report.md、score-summary.json）都必须生成。`;
    const piArgs = [
      'pi',
      '-p',
      '--mode', 'json',
      '--provider', provider,
      '--model', modelId,
      '--thinking', this._mapThinking(agentConfig.thinking),
      '--skill', skillPath,
      '--session-id', sessionKey,
      '--no-context-files',
      '--no-extensions',
      '--approve',
      prompt
    ];
    return {
      cmd: 'timeout',
      args: [String(agentConfig.timeout || 1800), ...piArgs],
      options: { cwd: taskDir }
    };
  }

  // S0 实测映射：NDJSON 事件流；成功 = 末条 assistant stopReason==='stop'（exit code 恒 0 不可凭）
  parseCliResult(stdout) {
    if (!stdout || !stdout.trim()) return { ok: false, error: 'pi 无输出' };
    let sessionId = null;
    let agentEnd = null;
    for (const line of stdout.split('\n')) {
      if (!line.trim()) continue;
      let evt;
      try { evt = JSON.parse(line); } catch (_) { continue; }
      if (evt.type === 'session' && evt.id) sessionId = evt.id;
      if (evt.type === 'agent_end') agentEnd = evt;
    }
    if (!agentEnd) return { ok: false, error: 'pi 输出缺少 agent_end 事件', sessionId };
    const assistants = (agentEnd.messages || []).filter((m) => m.role === 'assistant');
    const last = assistants[assistants.length - 1];
    const stopReason = last ? last.stopReason : null;
    if (stopReason !== 'stop') {
      return {
        ok: false,
        sessionId,
        stopReason,
        error: last && last.errorMessage ? `pi 模型错误: ${String(last.errorMessage).slice(0, 300)}` : `pi 非正常停止: stopReason=${stopReason}`
      };
    }
    const finalText = (last.content || [])
      .filter((b) => b.type === 'text')
      .map((b) => b.text || '')
      .join('');
    return { ok: true, sessionId, stopReason, finalText };
  }

  getRestartRecoveryStrategy() {
    return 'immediate';
  }

  getSessionInspector() {
    return new PiSessionInspector();
  }
}

module.exports = PiEngine;
```

- [ ] **Step 4: 运行确认通过**

Run: `npx jest tests/unit/engines/piEngine.test.js`
Expected: PASS（7 tests；PiSessionInspector 模块在 Task 6 创建，此处 require 会先失败——若如此，先创建 Task 6 的 PiSessionInspector.js 空壳 `class PiSessionInspector {} module.exports = PiSessionInspector;` 再跑）

- [ ] **Step 5: 提交**

```bash
git add src/services/agentEngine/PiEngine.js tests/unit/engines/piEngine.test.js
git commit -m "feat(engine): PiEngine 核心——NDJSON parseCliResult（stopReason 判定）+ timeout 包裹 buildCommand"
```

---

### Task 5: PiEngine.safeRunAnalysis + nudge（kill+resume）

**Files:**
- Modify: `src/services/agentEngine/PiEngine.js`
- Test: `tests/unit/engines/piEngineRun.test.js`

- [ ] **Step 1: 写失败测试**

```javascript
// tests/unit/engines/piEngineRun.test.js
'use strict';
jest.mock('../../../src/services/configManager', () => ({
  getSkillName: () => 'faq-analysis',
  getAgent: () => ({ id: 'pi-agent', engine: 'pi', model: 'volcengine-agent-plan/deepseek-v4-flash', thinking: 'high', timeout: 60 })
}));

const metaStore = {};
jest.mock('../../../src/services/fileManager', () => ({
  getMeta: jest.fn(async (id) => metaStore[id]),
  updateMeta: jest.fn(async (id, patch) => { metaStore[id] = { ...metaStore[id], ...patch }; }),
  checkOutput: jest.fn(async () => ({ complete: true, files: ['a', 'b', 'c'] })),
  getTaskDir: (id) => `/tmp/${id}`
}));
const queueManager = require('../../../src/services/queueManager');
jest.spyOn(queueManager, 'complete').mockImplementation(() => {});
jest.spyOn(queueManager, 'fail').mockImplementation(() => {});

const PiEngine = require('../../../src/services/agentEngine/PiEngine');

describe('PiEngine.safeRunAnalysis', () => {
  test('成功路径：产物齐全标 completed 并 complete 槽位', async () => {
    metaStore['t-ok'] = { status: 'queued' };
    const engine = new PiEngine();
    // 替换 spawn 链路：直接模拟 pi 成功输出
    jest.spyOn(engine, '_spawnPi').mockImplementation(async () => ({
      exitCode: 0,
      stdout: JSON.stringify({ type: 'session', id: 'sid1' }) + '\n' +
        JSON.stringify({ type: 'agent_end', willRetry: false, messages: [{ role: 'assistant', stopReason: 'stop', content: [{ type: 'text', text: 'ok' }] }] }) + '\n'
    }));
    await engine.safeRunAnalysis('t-ok', 'pi-agent');
    expect(metaStore['t-ok'].status).toBe('completed');
    expect(metaStore['t-ok'].engine).toBe('pi');
    expect(queueManager.complete).toHaveBeenCalledWith('t-ok');
  });

  test('失败路径（模型 401）：auto-fail 标 failed', async () => {
    metaStore['t-err'] = { status: 'queued' };
    const engine = new PiEngine();
    jest.spyOn(engine, '_spawnPi').mockImplementation(async () => ({
      exitCode: 0,
      stdout: JSON.stringify({ type: 'session', id: 'sid2' }) + '\n' +
        JSON.stringify({ type: 'agent_end', willRetry: false, messages: [{ role: 'assistant', stopReason: 'error', errorMessage: '401: x', content: [] }] }) + '\n'
    }));
    await engine.safeRunAnalysis('t-err', 'pi-agent');
    expect(metaStore['t-err'].status).toBe('failed');
    expect(metaStore['t-err'].failCategory).toBe('pi-model-error');
    expect(queueManager.fail).toHaveBeenCalledWith('t-err');
  });

  test('超时路径（exit 124）：failCategory=cli-timeout-term', async () => {
    metaStore['t-to'] = { status: 'queued' };
    const engine = new PiEngine();
    jest.spyOn(engine, '_spawnPi').mockImplementation(async () => ({ exitCode: 124, stdout: '' }));
    await engine.safeRunAnalysis('t-to', 'pi-agent');
    expect(metaStore['t-to'].status).toBe('failed');
    expect(metaStore['t-to'].failCategory).toBe('cli-timeout-term');
  });
});
```

- [ ] **Step 2: 运行确认失败**

Run: `npx jest tests/unit/engines/piEngineRun.test.js`
Expected: FAIL（_spawnPi/safeRunAnalysis 不存在）

- [ ] **Step 3: 在 PiEngine.js 追加 run/nudge 实现**

在 `PiEngine` 类内（`getSessionInspector()` 之后）追加：

```javascript
  // spawn pi 子进程并收集输出；返回 { exitCode, stdout }。单独成方法便于单测 mock。
  _spawnPi({ cmd, args, options }, taskId) {
    return new Promise((resolve) => {
      let stdout = '';
      let child;
      try {
        child = spawn(cmd, args, { ...options, env: process.env });
      } catch (err) {
        log.error(`${LOG_PREFIX} spawn 失败，任务 ${taskId}: ${err.message}`);
        return resolve({ exitCode: -1, stdout: '' });
      }
      childRegistry.register(taskId, child);
      child.stdout.on('data', (d) => { stdout += d.toString(); });
      child.stderr.on('data', (d) => { log.warn(`${LOG_PREFIX} stderr: ${d.toString().slice(0, 300)}`); });
      child.on('error', (err) => {
        childRegistry.unregister(taskId);
        log.error(`${LOG_PREFIX} 子进程错误，任务 ${taskId}: ${err.message}`);
        resolve({ exitCode: -1, stdout });
      });
      child.on('close', (code) => {
        childRegistry.unregister(taskId);
        resolve({ exitCode: code == null ? -1 : code, stdout });
      });
    });
  }

  async safeRunAnalysis(taskId, agentId) {
    const startTime = Date.now();
    try {
      const agentConfig = configManager.getAgent(agentId);
      const sessionKey = `faq:${taskId}:${Date.now()}-${require('crypto').randomUUID().slice(0, 8)}`;
      await fileManager.updateMeta(taskId, {
        status: 'analyzing',
        triggeredAt: new Date().toISOString(),
        agentId,
        model: agentConfig.model,
        engine: 'pi',
        sessionKey,
        failReason: null,
        failCategory: null
      });

      const built = this.buildCommand(agentConfig, taskId, sessionKey);
      log.info(`${LOG_PREFIX} 执行命令: ${built.cmd} ${built.args.join(' ').slice(0, 200)}...`);
      const { exitCode, stdout } = await this._spawnPi(built, taskId);
      const parsed = this.parseCliResult(stdout);
      const duration = Math.round((Date.now() - startTime) / 1000);
      const outputCheck = await fileManager.checkOutput(taskId);

      // pi auto-fail（m5）：进程退出即终态，产物齐全优先尊重业务事实
      if (outputCheck.complete) {
        await fileManager.updateMeta(taskId, {
          status: 'completed', completedAt: new Date().toISOString(), duration, failReason: null
        });
        queueManager.complete(taskId);
        return;
      }
      let failCategory = 'pi-runtime-error';
      if (exitCode === 124) failCategory = 'cli-timeout-term';
      else if (!parsed.ok && /模型错误|401|404/.test(parsed.error || '')) failCategory = 'pi-model-error';
      await fileManager.updateMeta(taskId, {
        status: 'failed',
        completedAt: new Date().toISOString(),
        duration,
        runtimeFailed: true,
        failCategory,
        failReason: parsed.error || `pi 退出码 ${exitCode} 且产物不齐`
      });
      queueManager.fail(taskId);
    } catch (err) {
      log.error(`${LOG_PREFIX} safeRunAnalysis 顶层异常，任务 ${taskId}:`, err);
      try {
        await fileManager.updateMeta(taskId, {
          status: 'failed', runtimeFailed: true, failCategory: 'system-fatal',
          failReason: 'PiEngine 顶层异常: ' + ((err && err.message) || 'unknown')
        });
      } catch (_) { /* ignore */ }
      try { queueManager.fail(taskId); } catch (_) { /* ignore */ }
    }
  }

  // S0 定案：kill+resume。先 SIGTERM 运行中进程，再以同 session-id + 催促消息重跑（resume 续接上下文）
  async nudge(taskId, agentConfig, sessionKey, message) {
    childRegistry.abort(taskId);
    await new Promise((r) => setTimeout(r, 500));
    const built = this.buildCommand(agentConfig, taskId, sessionKey);
    // 替换 prompt 为催促消息：重建 args 的最后一段
    built.args[built.args.length - 1] = message;
    this._spawnPi(built, taskId);
    return true;
  }
```

- [ ] **Step 4: 运行确认通过**

Run: `npx jest tests/unit/engines/piEngineRun.test.js`
Expected: PASS（3 tests）

- [ ] **Step 5: 提交**

```bash
git add src/services/agentEngine/PiEngine.js tests/unit/engines/piEngineRun.test.js
git commit -m "feat(engine): PiEngine 执行与 nudge——auto-fail 终态 + kill+resume 催促"
```

---

### Task 6: PiSessionInspector（cwd 编码 + 文件名后缀匹配）

**Files:**
- Modify: `src/services/agentEngine/PiSessionInspector.js`（替换 Task 4 的空壳）
- Test: `tests/unit/engines/piSessionInspector.test.js`

- [ ] **Step 1: 写失败测试**

```javascript
// tests/unit/engines/piSessionInspector.test.js
'use strict';
const fs = require('fs');
const os = require('os');
const path = require('path');
const PiSessionInspector = require('../../../src/services/agentEngine/PiSessionInspector');

describe('encodeCwd（S0 实测样本）', () => {
  test('/private/tmp → --private-tmp--', () => {
    expect(PiSessionInspector.encodeCwd('/private/tmp')).toBe('--private-tmp--');
  });
  test('项目路径样本', () => {
    expect(PiSessionInspector.encodeCwd('/Users/f.x/Desktop/work/dev_proj/p')).toBe('--Users-f-x-Desktop-work-dev_proj-p--');
  });
});

describe('resolveSession', () => {
  test('按文件名后缀匹配并校验首行 id', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-insp-'));
    const cwdDir = path.join(dir, '--app-data-tasks-t1--');
    fs.mkdirSync(cwdDir);
    const key = 'faq:t1:123-abcdefgh';
    fs.writeFileSync(path.join(cwdDir, `2026-08-06T15-00-00-000Z_${key}.jsonl`),
      JSON.stringify({ type: 'session', id: key, cwd: '/app/data/tasks/t1' }) + '\n');
    const insp = new PiSessionInspector(dir);
    const r = await insp.resolveSession(key, '/app/data/tasks/t1');
    expect(r.found).toBe(true);
    expect(r.sessionId).toBe(key);
  });

  test('无匹配返回 found:false', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-insp-'));
    const insp = new PiSessionInspector(dir);
    const r = await insp.resolveSession('faq:none:1-x', '/app/data/tasks/t1');
    expect(r.found).toBe(false);
  });
});

describe('getTranscript', () => {
  test('读取全部 message 事件', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-insp-'));
    const cwdDir = path.join(dir, '--tmp-t--');
    fs.mkdirSync(cwdDir);
    const key = 'faq:t2:1-x';
    const p = path.join(cwdDir, `2026-08-06T15-00-00-000Z_${key}.jsonl`);
    fs.writeFileSync(p, [
      { type: 'session', id: key },
      { type: 'message', message: { role: 'user' } },
      { type: 'message', message: { role: 'assistant' } }
    ].map((l) => JSON.stringify(l)).join('\n'));
    const insp = new PiSessionInspector(dir);
    const { events } = await insp.getTranscript(key, '/tmp/t');
    expect(events).toHaveLength(3);
  });
});
```

- [ ] **Step 2: 运行确认失败**

Run: `npx jest tests/unit/engines/piSessionInspector.test.js`
Expected: FAIL（空壳无方法）

- [ ] **Step 3: 实现**

```javascript
// src/services/agentEngine/PiSessionInspector.js
'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');

// S0 实测：会话文件位于 <base>/<cwd编码>/<ISO时间戳>_<session-id>.jsonl
// cwd 编码 = 去掉首斜杠后 '/' 与 '.' 替换为 '-'，首尾各加 '--'
class PiSessionInspector {
  constructor(baseDir) {
    this.baseDir = baseDir || process.env.PI_SESSIONS_DIR
      || path.join(os.homedir(), '.pi', 'agent', 'sessions');
  }

  static encodeCwd(cwd) {
    return '--' + cwd.replace(/^\//, '').replace(/[/.]/g, '-') + '--';
  }

  _candidateDir(taskDir) {
    return path.join(this.baseDir, PiSessionInspector.encodeCwd(taskDir));
  }

  async resolveSession(sessionKey, taskDir) {
    const dir = this._candidateDir(taskDir);
    let names = [];
    try { names = fs.readdirSync(dir); } catch (_) { return { found: false }; }
    const suffix = `_${sessionKey}.jsonl`;
    for (const name of names) {
      if (!name.endsWith(suffix)) continue;
      const filePath = path.join(dir, name);
      const first = fs.readFileSync(filePath, 'utf8').split('\n')[0];
      try {
        const head = JSON.parse(first);
        if (head.type === 'session' && head.id === sessionKey) {
          return { found: true, sessionId: head.id, path: filePath };
        }
      } catch (_) { /* 跳过坏文件 */ }
    }
    return { found: false };
  }

  async getTranscript(sessionKey, taskDir) {
    const r = await this.resolveSession(sessionKey, taskDir);
    if (!r.found) return { sessionId: null, events: [] };
    const lines = fs.readFileSync(r.path, 'utf8').split('\n').filter((l) => l.trim());
    const events = [];
    for (const line of lines) {
      try { events.push(JSON.parse(line)); } catch (_) { /* 容错 */ }
    }
    return { sessionId: r.sessionId, events };
  }
}

module.exports = PiSessionInspector;
```

- [ ] **Step 4: 运行确认通过**

Run: `npx jest tests/unit/engines/piSessionInspector.test.js`
Expected: PASS（4 tests）

- [ ] **Step 5: 提交**

```bash
git add src/services/agentEngine/PiSessionInspector.js tests/unit/engines/piSessionInspector.test.js
git commit -m "feat(engine): PiSessionInspector——cwd 编码 + 完整 sessionKey 文件名匹配（m3）"
```

---

### Task 7: configManager engine 字段（M4）

**Files:**
- Modify: `src/services/configManager.js:25-49`（validateAgentConfig）、`:167-200`（_syncToOpenclawJson）、`:287-300` 与 `:341-346`（注册检查）
- Test: `tests/unit/configManagerEngine.test.js`

- [ ] **Step 1: 写失败测试**

```javascript
// tests/unit/configManagerEngine.test.js
'use strict';
const { validateAgentConfig } = require('../../src/services/configManager');

describe('validateAgentConfig engine 字段', () => {
  const base = { id: 'a1', model: 'p/m' };
  test('缺省 engine 合法', () => {
    expect(validateAgentConfig(base)).toEqual([]);
  });
  test('engine=pi / openclaw 合法', () => {
    expect(validateAgentConfig({ ...base, engine: 'pi' })).toEqual([]);
    expect(validateAgentConfig({ ...base, engine: 'openclaw' })).toEqual([]);
  });
  test('非法 engine 报错', () => {
    expect(validateAgentConfig({ ...base, engine: 'x' }).length).toBeGreaterThan(0);
  });
});
```

- [ ] **Step 2: 运行确认失败**

Run: `npx jest tests/unit/configManagerEngine.test.js`
Expected: FAIL（engine:'x' 当前不报错）

- [ ] **Step 3: validateAgentConfig 增加 engine 校验**

在 `configManager.js` `validateAgentConfig` 的 thinking 校验之后追加：

```javascript
  const validEngines = ['openclaw', 'pi'];
  if (agent.engine !== undefined && !validEngines.includes(agent.engine)) {
    errors.push(`Engine must be one of: ${validEngines.join(', ')}`);
  }
```

- [ ] **Step 4: 注册检查跳过 pi（两处）**

把 `:292` 的：

```javascript
    const unknown = agents.map(a => a.id).filter(id => !registered.includes(id));
```

改为：

```javascript
    const unknown = agents.filter(a => a.engine !== 'pi').map(a => a.id).filter(id => !registered.includes(id));
```

把 `:342` 的：

```javascript
  if (registered !== null && !registered.includes(agent.id)) {
```

改为：

```javascript
  if (registered !== null && agent.engine !== 'pi' && !registered.includes(agent.id)) {
```

- [ ] **Step 5: _syncToOpenclawJson 跳过 pi**

把 `:186-188` 的：

```javascript
  for (const a of agents) {
    const idx = oc.agents.list.findIndex(x => x.id === a.id);
    if (idx === -1) continue;
```

改为：

```javascript
  for (const a of agents) {
    if (a.engine === 'pi') continue; // pi agent 不在 openclaw.json 注册，无需同步
    const idx = oc.agents.list.findIndex(x => x.id === a.id);
    if (idx === -1) continue;
```

- [ ] **Step 6: 运行测试**

Run: `npx jest tests/unit/configManagerEngine.test.js && npm test`
Expected: 新测试 PASS，全量无回归。

- [ ] **Step 7: 提交**

```bash
git add src/services/configManager.js tests/unit/configManagerEngine.test.js
git commit -m "feat(engine): configManager engine 字段校验，pi agent 跳过 openclaw.json 注册与同步（M4）"
```

---

### Task 8: 路由层引擎感知（agent/stream/session/trigger）

**Files:**
- Modify: `src/routes/tasks/agent.js:25,44,109`
- Modify: `src/routes/tasks/stream.js`（pi 分支）
- Modify: `src/routes/tasks/session.js`（pi 分支）
- Modify: `src/routes/trigger.js:97-111`

- [ ] **Step 1: agent.js nudge/abort 走引擎**

在 `agent.js` 顶部加 require：

```javascript
const { getEngine } = require('../../services/agentEngine');
const childRegistry = require('../../services/childRegistry');
```

把 `:25` 的 `await nudgeAgent(taskId, { id: meta.agentId, model: meta.model, thinking: 'high' }, message.trim(), meta.sessionKey);` 替换为：

```javascript
    const agentCfg = { id: meta.agentId, model: meta.model, thinking: 'high', engine: meta.engine };
    const engine = getEngine(meta.engine || 'openclaw');
    await engine.nudge(taskId, agentCfg, meta.sessionKey, message.trim());
```

把 `:44` 的 `killResult = abortTask(taskId);` 替换为 `killResult = childRegistry.abort(taskId);`。`:109` 的 nudge 调用同 `:25` 方式替换。若替换后 `nudgeAgent`/`abortTask` 的 require 不再使用，删除对应 require 绑定。

- [ ] **Step 2: trigger.js 预览引擎感知**

把 `trigger.js:102-104` 的：

```javascript
    const agent = configManager.getDefaultAgent();
    const { cmd, args } = openclawRunner.buildCommand(req.params.taskId, agent);
    const commandPreview = cmd + ' ' + args.join(' ');
```

改为：

```javascript
    const agent = configManager.getDefaultAgent();
    const { getEngine } = require('../../services/agentEngine');
    const engine = getEngine(agent && agent.engine ? agent.engine : 'openclaw');
    const { cmd, args } = engine.buildCommand(agent, req.params.taskId, meta.sessionKey || 'preview');
    const commandPreview = cmd + ' ' + args.join(' ');
```

- [ ] **Step 3: stream.js 增加 pi 分支**

在 `stream.js` 的 `/:taskId/stream` 路由内、建立 SSE 头之后、现有 openclaw 轮询逻辑之前插入：

```javascript
    const { getEngine } = require('../../services/agentEngine');
    if ((meta.engine || 'openclaw') === 'pi') {
      const inspector = getEngine('pi').getSessionInspector();
      const taskDir = fileManager.getTaskDir(taskId);
      let sent = 0;
      const poll = async () => {
        const { sessionId, events } = await inspector.getTranscript(meta.sessionKey, taskDir);
        if (sessionId) sendEvent('subscribed', { sessionId, source: 'pi-jsonl' });
        for (const evt of events.slice(sent)) sendEvent('trajectory', evt);
        sent = events.length;
        const fresh = await fileManager.getMeta(taskId);
        if (fresh && (fresh.status === 'completed' || fresh.status === 'failed' || fresh.status === 'aborted')) {
          sendEvent('terminal', { status: fresh.status });
          return res.end();
        }
        setTimeout(poll, POLL_INTERVAL_MS);
      };
      return poll().catch((err) => { log.error('pi stream error:', err); res.end(); });
    }
```

（`sendEvent`/`POLL_INTERVAL_MS` 为该路由文件现有符号；若 sendEvent 名称不同，以文件内实际定义为准。）

- [ ] **Step 4: session.js pi 分支**

在 `session.js` 的会话信息端点（现有 `openclaw sessions list` 调用前）插入：

```javascript
    const { getEngine } = require('../../services/agentEngine');
    if ((meta.engine || 'openclaw') === 'pi') {
      const inspector = getEngine('pi').getSessionInspector();
      const taskDir = fileManager.getTaskDir(req.params.taskId || req.params.id);
      const { sessionId, events } = await inspector.getTranscript(meta.sessionKey, taskDir);
      return res.json({ success: true, engine: 'pi', sessionId, messages: events });
    }
```

- [ ] **Step 5: 运行全量测试**

Run: `npm test`
Expected: 全绿。

- [ ] **Step 6: 提交**

```bash
git add src/routes/tasks/agent.js src/routes/tasks/stream.js src/routes/tasks/session.js src/routes/trigger.js
git commit -m "feat(engine): 路由层引擎感知——nudge/abort/stream/session/preview 按 meta.engine 分发"
```

---

### Task 9: 重启恢复引擎感知（restoreClassifier + startAnalyzingScan）

**Files:**
- Modify: `src/services/restoreClassifier.js:37-71`
- Modify: `src/server.js:303-330`
- Test: `tests/unit/restoreClassifierEngine.test.js`

- [ ] **Step 1: 写失败测试**

```javascript
// tests/unit/restoreClassifierEngine.test.js
'use strict';
const { classifyTaskForRestore } = require('../../src/services/restoreClassifier');

describe('pi 任务重启恢复 immediate', () => {
  test('pi + analyzing + 产物不齐 → fail（不进 recheck）', () => {
    const d = classifyTaskForRestore(
      { status: 'analyzing', engine: 'pi', id: 't1' },
      { complete: false },
      { completedAt: 'x' }
    );
    expect(d.action).toBe('fail');
    expect(d.releaseSlot).toBe('fail');
  });

  test('pi + analyzing + 产物齐全 → complete', () => {
    const d = classifyTaskForRestore(
      { status: 'analyzing', engine: 'pi', id: 't2' },
      { complete: true },
      { completedAt: 'x' }
    );
    expect(d.action).toBe('complete');
  });

  test('openclaw + analyzing + 产物不齐 → recheck（行为不变）', () => {
    const d = classifyTaskForRestore(
      { status: 'analyzing', engine: 'openclaw', id: 't3' },
      { complete: false },
      { completedAt: 'x' }
    );
    expect(d.action).toBe('recheck');
  });
});
```

- [ ] **Step 2: 运行确认失败**

Run: `npx jest tests/unit/restoreClassifierEngine.test.js`
Expected: FAIL（pi 当前返回 recheck）

- [ ] **Step 3: restoreClassifier 插入 immediate 分支**

在 `classifyTaskForRestore` 的 analyzing 分支返回 recheck 之前（约 :49-70 之间）插入：

```javascript
  // pi 引擎：无 Gateway，进程随容器重启已死，立即判定（m1/M3）
  if (meta.engine === 'pi') {
    if (outputCheck && outputCheck.complete) {
      return { action: 'complete', patch: { status: 'completed', completedAt }, releaseSlot: 'complete' };
    }
    return {
      action: 'fail',
      patch: { status: 'failed', failReason: 'pi 任务随容器重启终止且产物不齐', failCategory: 'restart-recovery', completedAt },
      releaseSlot: 'fail'
    };
  }
```

- [ ] **Step 4: server.js startAnalyzingScan 跳过 pi**

把 `server.js:311-313` 的：

```javascript
      for (const task of analyzingTasks) {
        try {
          const output = await fileManager.checkOutput(task.id);
```

改为：

```javascript
      for (const task of analyzingTasks) {
        try {
          if (task.engine === 'pi') continue; // pi 无延迟落盘/续跑场景，跳过扫描（M3）
          const output = await fileManager.checkOutput(task.id);
```

- [ ] **Step 5: 运行测试**

Run: `npx jest tests/unit/restoreClassifierEngine.test.js && npm test`
Expected: PASS，全量无回归。

- [ ] **Step 6: 提交**

```bash
git add src/services/restoreClassifier.js src/server.js tests/unit/restoreClassifierEngine.test.js
git commit -m "feat(engine): 重启恢复引擎感知——pi immediate 判定，扫描跳过 pi（M3/m1）"
```

---

### Task 10: SKILL-pi.md + 容器文件（S9/S10）

**Files:**
- Create: `skills/faq-analysis/SKILL-pi.md`
- Create: `Dockerfile.pi`
- Create: `docker-compose.pi.yml`

- [ ] **Step 1: 生成 SKILL-pi.md（exec→bash）**

```bash
sed 's/\bexec\b/bash/g' skills/faq-analysis/SKILL.md > skills/faq-analysis/SKILL-pi.md
grep -c 'bash' skills/faq-analysis/SKILL-pi.md
grep -c '\bexec\b' skills/faq-analysis/SKILL-pi.md || true
```

Expected: 第二个 grep 输出 0（无残留 exec 工具名）。人工抽查 SKILL-pi.md 首 20 行确认语义未破坏。

- [ ] **Step 2: Dockerfile.pi**

```dockerfile
# Dockerfile.pi —— 单容器：FAQ app + pi CLI（S0 定案拓扑）
FROM node:20-bookworm-slim

# pi 为 glibc 动态链接 ELF（S0 验证），bookworm 满足；musl(alpine) 不可用
COPY pi/out/linux-x64/pi /usr/local/bin/pi
RUN chmod +x /usr/local/bin/pi

WORKDIR /app
COPY package*.json ./
RUN npm ci --omit=dev
COPY src ./src
COPY public ./public
COPY config ./config
COPY skills ./skills

# supervisord 监督 faq-web（pi 为被 spawn 的 CLI，无需监督项）
RUN apt-get update && apt-get install -y --no-install-recommends supervisor python3 \
    && rm -rf /var/lib/apt/lists/*
COPY deploy/supervisord.pi.conf /etc/supervisor/supervisord.conf

ENV HOME=/home/node
RUN useradd -m node || true
# 卷挂载点：/app/data/tasks（任务）、/home/node/.pi（pi 会话）
VOLUME ["/app/data/tasks", "/home/node/.pi"]

EXPOSE 3000
CMD ["supervisord", "-c", "/etc/supervisor/supervisord.conf"]
```

- [ ] **Step 3: docker-compose.pi.yml**

```yaml
services:
  faq-pi:
    build:
      context: .
      dockerfile: Dockerfile.pi
    ports:
      - "127.0.0.1:33991:3000"
    environment:
      - API_KEY=${API_KEY}
      - PI_SESSIONS_DIR=/home/node/.pi/agent/sessions
    volumes:
      - ./data/tasks:/app/data/tasks
      - pi-home:/home/node/.pi
volumes:
  pi-home:
```

- [ ] **Step 4: 提交**

```bash
git add skills/faq-analysis/SKILL-pi.md Dockerfile.pi docker-compose.pi.yml
git commit -m "feat(engine): SKILL-pi（exec→bash）+ 单容器 Dockerfile.pi/compose（S9/S10）"
```

---

### Task 11: 端到端验证（S11）

**Files:** 无新增代码；产出验证记录。

- [ ] **Step 1: 全量单测**

Run: `npm test`
Expected: 全绿。

- [ ] **Step 2: openclaw 回归 E2E**

在 `config/agents.json` 保持 `engine` 缺省（openclaw）下，用标准夹具 `test-files/original.md` + `test-files/faq.md` 触发一次分析，确认三产物齐全、实时会话页正常（openclaw 路径零回归）。

- [ ] **Step 3: pi E2E**

把 `config/agents.json` 的 agent 加 `"engine": "pi"`，本地（OrbStack）`docker compose -f docker-compose.pi.yml up --build`，上传同夹具触发，验收：
1. 三产物齐全、meta.status=completed、meta.engine=pi；
2. `~/.pi/agent/sessions/<cwd编码>/` 下出现 `_<sessionKey>.jsonl`；
3. 实时会话页（pi 分支）能回放 JSONL 事件；
4. 故意配错 API_KEY 重跑：meta.status=failed、failCategory=pi-model-error（auto-fail 生效）；
5. 运行中 abort：`POST /:taskId/abort` 后子进程终止、槽位释放。

- [ ] **Step 4: 恢复 agents.json 并提交验证记录**

把 `config/agents.json` 恢复为 openclaw 默认（pi 作为可选保留注释说明），提交：

```bash
git commit --allow-empty -m "test(engine): pi 引擎 E2E 验证通过（三产物/auto-fail/abort/会话回放）"
```

---

## 自审清单（写完后已核对）

- **规格覆盖**：S1→T3、S2→T1+T2、S3→T3（OpenClawSessionInspector）、S4→T4+T5、S5→T6、S6→T7、S7→T8、S8→T9、S9→T10、S10→T10、S11→T11；meta engine 记录在 T5（safeRunAnalysis 写 meta.engine='pi'），openclaw 路径 meta 不写 engine 字段（getEngine 缺省 openclaw 兼容）。
- **占位符扫描**：无 TBD/TODO；stream.js/session.js 的"以文件内实际定义为准"仅针对既有符号名（sendEvent），已限定范围。
- **类型/命名一致性**：`parseCliResult` 返回 `{ok, finalText, sessionId, stopReason, error}` 全计划一致；`getRestartRecoveryStrategy()` 无参；`childRegistry` API（register/unregister/get/abort/listRunning）一致；`encodeCwd` 静态方法一致。
