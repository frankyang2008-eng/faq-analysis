# pi agent 引擎集成设计文档

> 日期：2026-08-05
> 状态：修订版（解决 Fable 评审全部发现）
> 分支：skill-optimization
> 评审 verdict：REVISE -> 已修订

## 1. 背景与决策

### 1.1 目标

用 pi agent 替代 openclaw agent 作为 FAQ 分析平台的执行引擎，采用**引擎抽象层（方案 A）**实现双引擎并存，允许渐进迁移和 A/B 对比。

### 1.2 已确认决策

| 决策点 | 选择 | 理由 |
|--------|------|------|
| 架构方案 | 方案 A（引擎抽象层） | 风险最低，可回退，可 A/B 对比 |
| 执行引擎 | pi（非 omp） | 原版，更新稳定，社区更大 |
| 状态判定 | 引擎专属策略 | 各引擎发挥自身能力，不损失信息 |
| 分发路由（C2） | 方案 A：移出到 `taskDispatcher.js` | 避免循环依赖，职责清晰 |
| 接口签名（C1） | 接口用 `(taskId, meta)`，OpenClawEngine 内部桥接 | 现有 `decideTerminalState` 零改动 |
| pi 失败策略（m5） | pi 引擎 auto-fail（`status='failed'`） | 无 Gateway，进程退出即终态，无不确定性 |

### 1.3 核心设计原则

**引擎选择贯穿任务全生命周期**，而非仅 CLI 调用层。每个引擎封装自己的：
- CLI 调用（buildCommand）
- CLI 结果解析（parseCliResult）
- 终态判定（determineTerminalState）
- 会话检视（SessionInspector）
- 重启恢复策略（getRestartRecoveryStrategy）
- 安全执行（safeRunAnalysis）

## 2. CLI 能力对比

| 能力 | openclaw | pi (v0.83.0) | 映射难度 |
|------|----------|-------------|---------|
| headless 执行 | `openclaw agent --message ...` | `pi -p --mode json "..."` | 低 |
| 模型选择 | `--model <id>` | `--model <provider/id:thinking>` | 低 |
| thinking 档位 | `--thinking off/minimal/low/medium/high/xhigh/max` | **完全相同** | 零 |
| skill 加载 | `/skill <name> --task-dir <dir>`（消息内） | `--skill <path>`（CLI flag） | 低 |
| 会话恢复 | `--session-key <key>` | `--session-id <id>` / `--continue` | 中 |
| JSON 输出 | `--json` | `--mode json` | 低 |
| 超时控制 | `--timeout <sec>` | **无**（需外部 `timeout` 包裹） | 中 |
| agent 身份 | `--agent <id>`（多 agent） | **无**（项目级，非 agent 级） | 高 |
| 工具控制 | 无 | `--tools`/`--exclude-tools`/`--no-tools` | 低（pi 更强） |
| context files | 无 | `--no-context-files`（禁 AGENTS.md/CLAUDE.md） | 低 |

**待验证（C3）**：pi `--mode json` 的输出 schema 未知。现有 `_handleCliResult`（`openclawRunner.js:661-717`）期望 `json.status === 'ok'`、`json.result.finalAssistantVisibleText`、`json.result.payloads` 等字段。pi 的 JSON 字段很可能不同，需在 S0 步骤实测确认。

## 3. 耦合点分层

### 3.1 Tier 1：直接复用（零改动）

- `queueManager.js` - 纯内存队列，agent 无关
- `fileManager.js#checkOutput()` - 只检查 3 个文件是否存在，agent 无关
- `abortTask()` 的 SIGTERM 机制 - 但 `_runningChildren` Map 需提取为共享模块（见 §5.4）

### 3.2 Tier 2：轻度适配（改参数/改命令）

- `buildCommand()` - 重写 CLI 参数组装（各引擎实现）
- `nudgeAgent()` - 改为引擎方法（见 §5.5）
- `configManager.js` - 增加 `engine` 字段，pi agent 跳过 openclaw.json 注册检查（见 §8.2）
- `restoreClassifier.js` - 改为引擎感知（见 §10）
- `trigger.js` - 命令预览端点 `trigger.js:103` 改为引擎感知（见 §9.3）
- `SKILL.md` - `exec` tool 名改 `bash`（pi 的工具名），调用方式从消息内 `/skill` 改为 CLI `--skill`
- 超时 - 用 Unix `timeout` 命令包裹（代码已有 `hasTimeoutCommand()` 检测）

`buildCommand` 映射示例：

```bash
# openclaw（现状）
openclaw agent --agent faq-analysis-v2 --session-key faq:<taskId>:<ts>-<uuid> \
  --model volcengine-agent-plan/deepseek-v4-flash --thinking medium \
  --message '/skill faq-analysis --task-dir /data/tasks/task-xxx' \
  --json --timeout 1800

# pi（目标）
timeout 1800 pi -p --mode json \
  --provider volcengine-agent-plan --model glm-5.2 --thinking medium \
  --skill /app/skills/faq-analysis/SKILL.md \
  --session-id faq:<taskId>:<ts>-<uuid> --session-dir /app/data/pi-sessions \
  --no-context-files --approve \
  "请执行 FAQ 分析技能，task-dir: /data/tasks/task-xxx。严格基于 original.md 分析，禁止外部知识，必须生成 revised-faq.md、analysis-report.md、score-summary.json 三个文件。"
```

### 3.3 Tier 3：重度重写（核心难点）

| 模块 | 现状（openclaw） | 目标（pi） | 改造量 |
|------|-----------------|-----------|--------|
| `sqliteReader.js` | python3 stdlib 读 per-agent SQLite，查 `trajectory_runtime_events`/`transcript_events` 表 | 读 JSONL 文件（`~/.pi/agent/sessions/<slug>/<ts>_<uuid>.jsonl`） | **完全重写** |
| `sessionStore.js` | SQL 查 `session_nodes`/`session_windows`/`session_routes`/`sessions` 做 `session_key -> session_id` | 文件名匹配 `--session-id`，或扫 JSONL 首行 `session` 事件的 `id` 字段 | **完全重写** |
| `trajectoryWatcher.js` | 解析 `session.started`/`model.completed`/`session.ended`，提取 `data.status`/`data.aborted`/`data.timedOut` | pi 事件 schema 完全不同：`session`/`model_change`/`thinking_level_change`/`message`/`custom`，**无结构化终态事件** | **完全重写** |
| `stream.js`（SSE） | 轮询 SQLite `transcript_events` 增量推送 | tail JSONL 文件增量推送 | **重写** |
| `session.js` 路由 | `openclaw sessions list --all-agents --json` CLI 调用 + `parseOpenclawSessionOutput` | 扫 pi session 目录 + 从 JSONL + meta.json 派生 | **重写** |
| `agent.js` 路由 | 直接导入 `nudgeAgent`/`abortTask` from `openclawRunner` | 通过引擎工厂获取（见 §9.2） | **重写** |

pi 的 JSONL 事件 schema（实测）：

```jsonl
{"type":"session","version":"...","id":"019fc311-...","timestamp":"...","cwd":"..."}
{"type":"model_change","id":"...","parentId":"...","provider":"volcengine-agent-plan","modelId":"glm-5.2"}
{"type":"thinking_level_change","id":"...","parentId":"...","thinkingLevel":"max"}
{"type":"message","id":"...","parentId":"...","timestamp":"...","message":{...}}
{"type":"custom","customType":"...","data":{...}}
```

对比 openclaw 的结构化终态：

```
session.ended -> { data: { status: "success"|"error", aborted: bool, timedOut: bool, terminalError: "..." } }
```

pi **没有** `session.ended` 事件，也没有 `status/aborted/timedOut` 字段。终态判定只能靠：
1. 进程 exit code（0=成功，非 0=失败）
2. `--mode json` 输出的最终 JSON（需 S0 实测验证字段）
3. 产物文件检查（`checkOutput()`）

### 3.4 Tier 4：架构性差异

**差异 1：无 Gateway = 简化但有取舍**

| 维度 | openclaw（有 Gateway） | pi（无 Gateway） |
|------|----------------------|-----------------|
| 进程模型 | CLI 退出后 Gateway 可能仍持有会话 | CLI 退出即结束，无后台进程 |
| 失败策略 | no-auto-fail（Gateway 可能续跑，保留 `analyzing`） | **auto-fail**（无 Gateway，进程退出即终态，标 `failed`） |
| 重启恢复 | Gateway 重启可能续跑 -> 3×90s recheck | 无续跑可能，立即判定 |
| nudge | 向运行中 Gateway 会话发消息 | 启新进程加载历史继续（语义不同） |
| `startAnalyzingScan` | 有意义（Gateway 可能延迟落盘） | **no-op**（pi auto-fail，无 stale `analyzing`） |

**差异 2：多 agent 模型**

openclaw 的 `config/agents.json` 支持多个 agent（不同 model/thinking/timeout）。pi 没有 agent 身份概念。解法：把 agents.json 的每条 agent 配置当作一组 pi CLI flag 的预设，`buildCommand` 时展开为 flag。

**差异 3：SKILL.md 的 tool 名**

SKILL.md 里用的是 `exec`（openclaw 的 bash 工具名），pi 用 `bash`。需要全文替换 `exec` -> `bash`。其余工具（`read`/`write`）pi 和 openclaw 名称一致。

**差异 4：OpenViking (`ov`) 可用性（m2）**

SKILL.md R8 使用 `ov find`/`ov read`/`ov add-resource`/`ov tree`/`ov ls` 作为可选检索加速工具。pi 环境中 `ov` 是否可用取决于容器内是否安装了 OpenViking CLI。设计决策：pi 容器中不安装 `ov`，SKILL.md 的 R8 降级路径（`read`/`grep`/`sed`）已覆盖此场景，可接受性能降级。

## 4. 引擎差异矩阵

| 环节 | openclaw 引擎 | pi 引擎 |
|------|-------------|---------|
| **CLI 调用** | `openclaw agent --agent <id> --session-key <key> ...` | `timeout <sec> pi -p --mode json --skill <path> --session-id <key> ...` |
| **CLI 结果解析** | `_handleCliResult`: 期望 `json.status === 'ok'`、`json.result.finalAssistantVisibleText` | `parseCliResult`: 需 S0 实测 pi JSON 输出后确定字段映射 |
| **终态判定** | SQLite 结构化事件（7 类：success/length-truncated/aborted/timeout/non-deliverable/unknown-error/interrupted） | exit code + checkOutput（3 类：success/error/unknown） |
| **失败策略** | no-auto-fail（`status='analyzing'`，释放 slot 但不标 failed） | **auto-fail**（`status='failed'`，释放 slot） |
| **会话检视** | python3 读 per-agent SQLite，`trajectory_runtime_events`/`transcript_events` 表 | Node.js fs 读 JSONL 文件，tail 增量推送 |
| **重启恢复** | Gateway 可能续跑 -> 3×90s recheck 循环 | 无 Gateway -> 立即判定，产物在则 completed，不在则 failed |
| **`startAnalyzingScan`** | 保留（5 分钟扫描自动完成延迟落盘的任务） | no-op（pi auto-fail，无 stale `analyzing`） |
| **nudge 语义** | 向运行中 Gateway 会话发消息 | 启新进程加载历史继续 |

## 5. 接口设计

### 5.1 目录结构

```
src/services/
  ├── agentEngine/
  │   ├── index.js              // 引擎注册中心 + 工厂函数 getEngine(engineName)
  │   ├── AgentEngine.js        // 接口定义（JSDoc @interface）
  │   ├── OpenClawEngine.js     // 包装现有 openclawRunner 逻辑
  │   └── PiEngine.js           // 新实现
  ├── taskDispatcher.js          // 引擎中立的分发调度器（从 openclawRunner.js 提取）
  └── childRegistry.js           // 共享的子进程注册表（从 openclawRunner.js 提取 _runningChildren）
```

### 5.2 AgentEngine 接口

```javascript
/**
 * @interface AgentEngine
 */
class AgentEngine {
  // CLI 调用
  buildCommand(agentConfig, taskDir, sessionKey) -> { cmd, args }

  // CLI 结果解析（各引擎处理不同的 JSON schema）
  parseCliResult(stdout) -> { ok: boolean, result?: object, error?: string }

  // 终态判定
  // 返回值与现有 decideTerminalState 一致：{ terminal, patch, releaseSlot }
  determineTerminalState(taskId, meta) -> {
    terminal: string | null,      // 'success' | 'error' | 'timeout' | null（未终态）
    patch: object,                 // 写入 meta.json 的增量字段
    releaseSlot: boolean           // 是否释放并发槽
  }

  // 会话检视器
  getSessionInspector() -> SessionInspector

  // 重启恢复策略
  getRestartRecoveryStrategy(meta) -> 'recheck' | 'immediate'

  // nudge 命令构建
  buildNudgeCommand(agentConfig, sessionKey, message) -> { cmd, args }

  // 安全执行（top-level catch，保证不 reject）
  safeRunAnalysis(taskId, agentId) -> Promise<void>
}
```

### 5.3 SessionInspector 接口

```javascript
class SessionInspector {
  resolveSession(sessionKey) -> { found: boolean, sessionId?, path? }
  pollRuntimeOnce(sessionId) -> { terminal?: string, cursor: number }
  getTranscript(sessionId, cursor?) -> { events: [], nextCursor: number }
  metaToTerminal(meta) -> { terminal?: string, category?: string }
}
```

### 5.4 子进程注册表（childRegistry.js）

从 `openclawRunner.js` 提取 `_runningChildren` Map 为共享模块，两个引擎共用：

```javascript
// childRegistry.js
const children = new Map(); // taskId -> ChildProcess

function register(taskId, child) { children.set(taskId, child); }
function unregister(taskId) { children.delete(taskId); }
function get(taskId) { return children.get(taskId); }
function abort(taskId) {
  const child = children.get(taskId);
  if (!child) return false;
  child.kill('SIGTERM');
  setTimeout(() => { if (!child.killed) child.kill('SIGKILL'); }, 5000);
  return true;
}
function listRunning() { return Array.from(children.keys()); }
```

`abortTask()` 改为调用 `childRegistry.abort(taskId)`，不再直接访问 openclawRunner 内部 Map。

### 5.5 taskDispatcher.js（C2 解决方案）

从 `openclawRunner.js:934-940` 提取 `queueManager.on('dispatch')` 监听器到引擎中立模块：

```javascript
// taskDispatcher.js
const queueManager = require('./queueManager');
const fileManager = require('./fileManager');
const { getEngine } = require('./agentEngine');

function initDispatcher() {
  queueManager.on('dispatch', async (tasks) => {
    for (const { taskId, agentId } of tasks) {
      const meta = fileManager.readMeta(taskId);
      const engine = getEngine(meta.engine || 'openclaw');
      queueManager.markRunning(taskId, agentId);
      engine.safeRunAnalysis(taskId, agentId);
    }
  });
}

module.exports = { initDispatcher };
```

`server.js` 改为 `require('./services/taskDispatcher').initDispatcher()` 替代隐式触发 `openclawRunner.js` 的监听器注册。`openclawRunner.js` 中删除该监听器。

**避免循环依赖**：`taskDispatcher.js` -> `agentEngine/index.js` -> `OpenClawEngine.js` -> `openclawRunner.js`（单向链，无环）。

### 5.6 nudge 语义差异（M1 解决方案）

`nudgeAgent` 从 `openclawRunner.js` 的直接函数改为引擎方法 `buildNudgeCommand`：

- **openclaw**：`openclaw agent --agent <id> --session-key <existing> --message '<nudge>'`（向运行中 Gateway 会话发消息）
- **pi**：`pi -p --session-id <existing> --mode json "<nudge>"`（启新进程加载历史继续）

两种都是 spawn 子进程、注册到 `childRegistry`。语义差异（向运行中会话发消息 vs 启新进程）对用户透明--用户只看到 nudge 后任务继续产出。

`agent.js` 路由改为：
```javascript
// agent.js
const { getEngine } = require('../../services/agentEngine');
const childRegistry = require('../../services/childRegistry');

router.post('/:taskId/nudge', async (req, res) => {
  const meta = fileManager.readMeta(req.params.taskId);
  const engine = getEngine(meta.engine || 'openclaw');
  const { cmd, args } = engine.buildNudgeCommand(agentConfig, meta.sessionKey, req.body.message);
  const child = spawn(cmd, args, { ... });
  childRegistry.register(req.params.taskId, child);
  // ...
});

router.post('/:taskId/abort', (req, res) => {
  const ok = childRegistry.abort(req.params.taskId);
  // ...
});
```

## 6. PiEngine 实现

### 6.1 buildCommand

```javascript
buildCommand(agentConfig, taskDir, sessionKey) {
  const skillPath = path.join(appRoot, 'skills/faq-analysis/SKILL.md');
  const [provider, modelId] = parseModel(agentConfig.model);
  const piArgs = [
    '-p',                              // headless
    '--mode', 'json',                  // JSON 输出
    '--provider', provider,
    '--model', modelId,
    '--thinking', agentConfig.thinking || 'medium',
    '--skill', skillPath,              // 直接加载 SKILL.md
    '--session-id', sessionKey,        // 复用 sessionKey 格式
    '--session-dir', sessionDir,       // 集中存放: DATA_DIR/pi-sessions/
    '--no-context-files',              // 不加载 AGENTS.md/CLAUDE.md
    '--approve',                       // 信任项目文件
    prompt                             // task-dir 指令
  ];
  // pi 无 --timeout，用 timeout 命令包裹
  return { cmd: 'timeout', args: [String(agentConfig.timeout || 1800), 'pi', ...piArgs] };
}
```

### 6.2 parseCliResult（C3 解决方案）

```javascript
parseCliResult(stdout) {
  // 字段映射需 S0 实测后确定
  // 预期 pi --mode json 输出格式（待验证）：
  //   { type: "result", content: "...", sessionId: "...", ... }
  // 与 openclaw 的 { status: "ok", result: { finalAssistantVisibleText, payloads } } 不同
  try {
    const json = JSON.parse(stdout);
    // S0 实测后填充实际字段映射
    return { ok: true, result: json };
  } catch (e) {
    return { ok: false, error: e.message };
  }
}
```

### 6.3 determineTerminalState（m5：pi auto-fail）

```javascript
determineTerminalState(taskId, meta) {
  const outputCheck = fileManager.checkOutput(taskId);
  if (outputCheck.complete) {
    return { terminal: 'success', patch: { status: 'completed' }, releaseSlot: true };
  }

  // pi 无 Gateway，进程退出即终态
  // auto-fail：直接标 failed，不留 stale analyzing
  if (meta.runtimeFailed) {
    return {
      terminal: 'error',
      patch: {
        status: 'failed',            // pi auto-fail（与 openclaw 的 no-auto-fail 不同）
        failCategory: meta.failCategory || 'pi-runtime-error',
        failReason: meta.failReason,
        runtimeFailed: true
      },
      releaseSlot: true
    };
  }

  // 进程仍在运行，未终态
  return { terminal: null, patch: {}, releaseSlot: false };
}
```

### 6.4 getRestartRecoveryStrategy

```javascript
getRestartRecoveryStrategy(meta) {
  return 'immediate';  // pi 无 Gateway，不需 recheck 循环
}
```

### 6.5 PiSessionInspector

```javascript
class PiSessionInspector {
  // sessionKey -> JSONL 文件路径
  // m3 修复：使用完整 sessionKey 匹配，不截断 UUID
  resolveSession(sessionKey) {
    // pi session 文件: <sessionDir>/<project-slug>/<timestamp>_<uuid>.jsonl
    // sessionKey 格式: faq:<taskId>:<ts>-<uuid>
    // 使用完整 sessionKey 做匹配，避免 8 字符截断碰撞
    const files = glob.sync(`${sessionDir}/**/*.jsonl`);
    for (const file of files) {
      const firstLine = fs.readFileSync(file, 'utf8').split('\n')[0];
      const session = JSON.parse(firstLine);
      if (session.type === 'session' && matchesSessionKey(session.id, sessionKey)) {
        return { found: true, sessionId: session.id, path: file };
      }
    }
    return { found: false };
  }

  // tail JSONL 读增量事件
  pollRuntimeOnce(sessionId) {
    const filePath = this._resolvePath(sessionId);
    if (!filePath) return { terminal: 'unknown-error', cursor: 0 };

    const events = readNewLines(filePath, this._cursor);
    // pi 的 message 事件里没有结构化终态字段
    // 终态靠 meta.json 的 metaToTerminal 推导
    return { terminal: null, cursor: this._cursor };
  }

  // meta.json -> 终态分类（3 类）
  metaToTerminal(meta) {
    if (meta.status === 'completed') return { terminal: 'success' };
    if (meta.status === 'failed') {
      if (meta.failCategory === 'cli-timeout-term') return { terminal: 'timeout' };
      return { terminal: 'unknown-error' };
    }
    return { terminal: null };  // 未终态
  }
}
```

## 7. OpenClawEngine 适配（零侵入现有代码）

现有 `openclawRunner.js` 的核心逻辑**不动**，`OpenClawEngine` 做桥接包装：

```javascript
class OpenClawEngine {
  buildCommand(agentConfig, taskDir, sessionKey) {
    return openclawRunner.buildCommand(agentConfig, taskDir, sessionKey);
  }

  parseCliResult(stdout) {
    // 复用现有 _handleCliResult 的解析逻辑
    return openclawRunner.handleCliResult(stdout);
  }

  // C1 解决方案：接口用 (taskId, meta)，内部桥接到 decideTerminalState(outputCheck, ctx)
  determineTerminalState(taskId, meta) {
    const outputCheck = fileManager.checkOutput(taskId);
    const ctx = {
      completedAt: meta.completedAt,
      duration: meta.duration,
      failReason: meta.failReason,
      failCategory: meta.failCategory
    };
    // 现有 decideTerminalState(outputCheck, ctx) 零改动
    return openclawRunner.decideTerminalState(outputCheck, ctx);
  }

  getSessionInspector() {
    return openClawSessionInspector;  // 包装 sqliteReader + sessionStore + trajectoryWatcher
  }

  getRestartRecoveryStrategy(meta) {
    return 'recheck';  // 现有 3×90s recheck 逻辑
  }

  buildNudgeCommand(agentConfig, sessionKey, message) {
    return openclawRunner.buildNudgeCommand(agentConfig, sessionKey, message);
  }

  async safeRunAnalysis(taskId, agentId) {
    // 直接调用现有 safeRunAnalysis（内部 catch 包裹，保证不 reject）
    return openclawRunner.safeRunAnalysis(taskId, agentId);
  }
}
```

**关键**：`decideTerminalState(outputCheck, ctx)` 签名和返回值 `{ terminal, patch, releaseSlot }` 零改动。OpenClawEngine 在接口层做 `(taskId, meta) -> (outputCheck, ctx)` 的参数转换。

## 8. 配置层改造

### 8.1 config/agents.json

增加 `engine` 字段：

```json
{
  "agents": [{
    "id": "faq-analysis-v2",
    "engine": "pi",
    "model": "volcengine-agent-plan/glm-5.2",
    "thinking": "medium",
    "timeout": 1800,
    "default": true
  }],
  "skillName": "faq-analysis",
  "dataDir": "/app/data/tasks"
}
```

### 8.2 configManager.js 改动

- `validateAgentConfig()` 增加 `engine` 校验（`"pi" | "openclaw"`，默认 `"openclaw"`）
- **M4 修复**：`_getRegisteredOpenClawAgentIds()` 检查跳过 `engine === 'pi'` 的 agent：
  ```javascript
  // saveAgents / addAgent 中
  if (agent.engine === 'pi') continue;  // pi agent 不需要在 openclaw.json 注册
  const registered = _getRegisteredOpenClawAgentIds();
  if (!registered.includes(agent.id)) { throw new Error(...); }
  ```
- 移除 `_syncToOpenclawJson()` 对 `engine: "pi"` agent 的调用（pi 不需要 openclaw.json）
- pi agent 的 provider/model 配置写入 `~/.pi/agent/models.json`（或 pi settings）

### 8.3 meta.json

任务创建时记录引擎：

```javascript
// trigger.js 创建任务时
const engine = agentConfig.engine || 'openclaw';
fileManager.writeMeta(taskId, { ..., engine, sessionKey });
```

### 8.4 sessionKey 格式（m3 修复）

现有 sessionKey 生成（`openclawRunner.js:472`）截断 UUID 为 8 字符。`PiSessionInspector.resolveSession` 改为使用完整 sessionKey 做文件匹配（读 JSONL 首行 `session.id` 比对），不依赖截断的 UUID 做 glob 匹配，消除碰撞风险。

## 9. 路由层改造

### 9.1 stream.js（SSE）

```javascript
// 根据 meta.engine 选择 SessionInspector
const engine = getEngine(meta.engine || 'openclaw');
const inspector = engine.getSessionInspector();
// 后续逻辑不变，只是 inspector 实现不同
```

### 9.2 session.js / agent.js

**session.js（M2 解决方案）**：

`session.js:39-43` 当前调用 `openclaw sessions list --all-agents --json`。pi 无等效命令。改造：

```javascript
// GET /api/tasks/:id/agent-info
const engine = getEngine(meta.engine || 'openclaw');
const inspector = engine.getSessionInspector();

if (meta.engine === 'pi') {
  // pi: 从 JSONL 文件 + meta.json 派生会话信息
  const sessionInfo = inspector.resolveSession(meta.sessionKey);
  const transcript = inspector.getTranscript(sessionInfo.sessionId);
  res.json({ session: sessionInfo, messages: transcript.events });
} else {
  // openclaw: 保持现有 openclaw sessions list 逻辑
  const output = openclawExec(['sessions', 'list', '--all-agents', '--json']);
  res.json(parseOpenclawSessionOutput(output));
}
```

`helpers.js:70` 的 `parseOpenclawSessionOutput` 保持 openclaw 专用，pi 路径不走此函数。

**agent.js（M1 解决方案）**：

见 §5.6，`nudgeAgent`/`abortTask` 改为通过引擎工厂 + `childRegistry` 调用。

### 9.3 trigger.js（M5 解决方案）

`trigger.js:103` 命令预览端点改为引擎感知：

```javascript
// GET /api/trigger/:taskId/preview
const meta = fileManager.readMeta(taskId);
const agentConfig = configManager.getAgent(meta.agentId);
const engine = getEngine(agentConfig.engine || 'openclaw');
const { cmd, args } = engine.buildCommand(agentConfig, taskDir, meta.sessionKey);
res.json({ command: `${cmd} ${args.join(' ')}` });
```

## 10. 重启恢复

`restoreClassifier.js` 改为引擎感知（m1：从 Tier 1 移到 Tier 2）：

```javascript
// classifyTaskForRestore(meta) 内部
const engine = getEngine(meta.engine || 'openclaw');
const strategy = engine.getRestartRecoveryStrategy(meta);

if (strategy === 'recheck') {
  // openclaw: 现有 3×90s recheck 逻辑（不动）
  return classifyRecheck(meta);
} else {
  // pi: 立即判定
  const output = fileManager.checkOutput(meta.taskId);
  if (output.complete) return { action: 'complete' };
  return { action: 'fail', failCategory: 'restart-recovery' };
}
```

关键简化：pi 任务在重启恢复时不再进入 recheck 循环。进程已退出（容器重启杀死所有子进程），无 Gateway 续跑可能，产物在即 completed，不在则 failed。

### 10.1 startAnalyzingScan（M3 解决方案）

`server.js:303-309` 的 5 分钟 `startAnalyzingScan` 改为引擎感知：

```javascript
// startAnalyzingScan 内部
for (const task of analyzingTasks) {
  const meta = fileManager.readMeta(task.taskId);
  const engine = getEngine(meta.engine || 'openclaw');

  if (engine.getRestartRecoveryStrategy(meta) === 'immediate') {
    continue;  // pi: 跳过，pi 任务已 auto-fail，不会有延迟落盘
  }

  // openclaw: 保持现有扫描逻辑
  const output = fileManager.checkOutput(task.taskId);
  if (output.complete) { /* mark completed */ }
}
```

## 11. SKILL.md 适配

改动极小：

1. **tool 名替换**：`exec` -> `bash`（pi 的 bash 工具名）
2. **调用方式**：从 openclaw 的消息内 `/skill faq-analysis --task-dir <dir>` 改为 pi 的 `--skill <path>` flag + prompt 传 task-dir
3. **内容不变**：四阶段流程、R1-R10 红线、自检逻辑全部 agent 无关
4. **OpenViking（m2）**：pi 容器中不安装 `ov` CLI，SKILL.md R8 的降级路径（`read`/`grep`/`sed`）已覆盖此场景

可以维护两份 SKILL.md（`SKILL.md` for openclaw, `SKILL-pi.md` for pi），或用构建脚本做 `exec`->`bash` 替换。推荐前者，避免运行时转换。

## 12. 容器方案

### 12.1 运行时选型

| 方案 | 成熟度 | docker-compose 兼容 | 资源占用 | 安装方式 |
|------|--------|-------------------|---------|---------|
| **Docker Desktop** | ★★★★★ | 原生 | 重（~2GB） | `brew install --cask docker` |
| **OrbStack** | ★★★★☆ | 原生（drop-in） | 轻 | `brew install --cask orbstack` |
| **Apple Containers** | ★★☆☆☆ | **不兼容**（需重写） | 最轻 | 需手动启用，CLI 基础 |

**推荐：OrbStack**

理由：
1. Docker-compose 完全兼容 - 现有 `Dockerfile.v2` + `docker-compose.v2.yml` 直接可用，零改动
2. 轻量 - 比 Docker Desktop 省约 60% 内存，启动快
3. Apple Silicon 原生优化 - near-native 性能
4. Apple Containers 太新（macOS 26 才出），不支持 compose，工具链不成熟

### 12.2 Dockerfile 改造

- 去掉 openclaw-deps 构建阶段（pi 不需要从 tarball 安装 openclaw）
- **m4 修复**：pi 安装方式需验证正确包名。`@anthropic-ai/pi` 非正确包名。实际安装方式：
  - 从 GitHub 源码安装：`pnpm install && pnpm build && pnpm link --global`
  - 或从 npm 安装（需确认 pi 的 npm 包名，可能是 `pi-agent` 或 `@mariozechner/pi`）
  - S0 步骤中一并验证
- 不需要 Gateway 进程（容器更简单：只有 Node 服务 + pi CLI）
- session JSONL 通过 volume 挂载持久化（`~/.pi/agent/sessions` -> 宿主机目录）

## 13. 实施步骤

| 步骤 | 内容 | 依赖 | 预估工时 |
|------|------|------|---------|
| **S0** | **前置验证：实测 pi `--mode json` 输出格式 + 确认 npm 包名** | - | 1h |
| S1 | 定义 `AgentEngine` / `SessionInspector` 接口 | - | 1h |
| S2 | 提取 `childRegistry.js` + `taskDispatcher.js`（从 openclawRunner.js） | S1 | 2h |
| S3 | 实现 `OpenClawEngine`（薄包装现有代码，桥接 decideTerminalState） | S1, S2 | 2h |
| S4 | 实现 `PiEngine.buildCommand()` + `parseCliResult()` + 超时包裹 | S1, S0 | 3h |
| S5 | 实现 `PiSessionInspector`（JSONL 读取，完整 sessionKey 匹配） | S1 | 4h |
| S6 | 改造 `configManager`（engine 字段 + pi 跳过 openclaw.json 注册检查） | S1 | 2h |
| S7 | 改造路由层（stream.js / session.js / agent.js / trigger.js 引擎分发） | S3, S4, S5 | 4h |
| S8 | 改造 `restoreClassifier` + `startAnalyzingScan`（引擎感知恢复策略） | S3, S4 | 2h |
| S9 | SKILL.md 适配（exec->bash + 调用方式 + OpenViking 降级说明） | - | 1h |
| S10 | 容器化（OrbStack + Dockerfile.pi） | S4, S9, S0 | 3h |
| S11 | 端到端测试（pi agent 跑真实 FAQ 分析任务） | S1-S10 | 4h |

**S0 必须先做**（验证 pi JSON 输出格式和包名），否则 S4/S10 无法正确实现。S1-S3 可以紧随 S0（接口 + openclaw 薄包装 + 提取共享模块），确保现有功能不受影响。然后 S4-S5 是 pi 核心实现，S6-S8 是集成改造，S9-S10 是部署准备。

总计预估：约 29 小时（4 个工作日）。

## 14. 风险与缓解

| 风险 | 影响 | 缓解 |
|------|------|------|
| pi `--mode json` 输出 schema 未知（C3） | `parseCliResult` 无法正确解析，所有 pi 任务误判失败 | **S0 前置验证**：实测 pi JSON 输出，确定字段映射后再实现 S4 |
| pi npm 包名未确认（m4） | Dockerfile 安装失败 | S0 步骤一并验证，确认正确包名或源码安装方式 |
| pi session JSONL 格式随版本变化 | PiSessionInspector 需跟进 | 锁定 pi 版本，升级时回归测试 |
| SKILL.md 中 `exec` 工具名替换遗漏 | pi 执行技能时报错 | 全文 grep 确认 + 端到端测试 |
| OrbStack 商业授权 | 团队使用成本 | 个人免费，商业付费（与 Docker Desktop 同模型） |
| pi 无 `--timeout` | 长时间运行不退出 | `timeout` 命令包裹 + 容器级超时 |
| nudge 语义差异 | pi nudge 启新进程而非向运行中会话发消息，时序不同 | UI 上对用户透明；文档记录差异 |
| OpenViking 不可用 | pi 任务 R8 降级路径性能降低 | 可接受；`read`/`grep`/`sed` 已覆盖 |
| sessionKey UUID 截断碰撞（m3） | PiSessionInspector 文件匹配错误 | 使用完整 sessionKey 读取 JSONL 首行比对，不做截断 glob |

## 15. 评审发现追踪

| 编号 | 严重度 | 问题 | 解决方案 | 状态 |
|------|--------|------|---------|------|
| C1 | Critical | 接口签名与实际代码不匹配 | §5.2: 接口用 `(taskId, meta)`，OpenClawEngine 内部桥接到 `decideTerminalState(outputCheck, ctx)` | ✅ 已解决 |
| C2 | Critical | `queueManager.on('dispatch')` 未处理 | §5.5: 提取到 `taskDispatcher.js`，引擎工厂路由 | ✅ 已解决 |
| C3 | Critical | pi `--mode json` 输出格式未知 | §13: S0 前置验证步骤；§6.2: `parseCliResult` 接口方法 | ✅ 已解决 |
| M1 | Major | `agent.js` 路由直接导入 openclaw 函数 | §5.4/§5.6: `childRegistry.js` + `buildNudgeCommand` 引擎方法 | ✅ 已解决 |
| M2 | Major | `session.js` 调用 `openclaw sessions list` | §9.2: pi 路径从 JSONL + meta.json 派生 | ✅ 已解决 |
| M3 | Major | `startAnalyzingScan` 被忽略 | §10.1: 引擎感知，pi 任务跳过扫描 | ✅ 已解决 |
| M4 | Major | `configManager` 注册检查阻断 pi agent | §8.2: `engine === 'pi'` 跳过检查 | ✅ 已解决 |
| M5 | Major | `trigger.js` 命令预览未引擎感知 | §9.3: 改为 `engine.buildCommand()` | ✅ 已解决 |
| m1 | Minor | `restoreClassifier` 分类矛盾 | §3.2: 移到 Tier 2 | ✅ 已解决 |
| m2 | Minor | OpenViking 可用性 | §3.4/§11: pi 不安装 `ov`，降级路径可接受 | ✅ 已解决 |
| m3 | Minor | sessionKey UUID 截断风险 | §6.5/§8.4: 完整 sessionKey 匹配 | ✅ 已解决 |
| m4 | Minor | Dockerfile 包名错误 | §12.2: S0 验证正确包名 | ✅ 已解决 |
| m5 | Minor | pi no-auto-fail 合理性 | §6.3/§4: pi auto-fail（`status='failed'`） | ✅ 已解决 |

## 16. S0 实测修订（2026-08-06，覆盖前文相应假设）

依据 `docs/reports/2026-08-06-pi-s0-verification.md`，以下修订优先于前文：

1. **§6.2 作废重写**：pi `--mode json` 输出为 **NDJSON 事件流**（每行一个 JSON），非单 JSON。`parseCliResult` 须逐行解析：终态取 `agent_end` 事件；**成功判定 = 末条 assistant 消息 `stopReason === 'stop'`（exit code 恒 0 不可凭，`stopReason:'error'`+`errorMessage` 即失败，见 §7.1）**；`finalAssistantVisibleText` = 末条 assistant 消息 `content[]` 中 `type=text` 块拼接；sessionId 取首行 `session.id`（与 `--session-id` 精确相等）；`payloads` 无对应物，产物验证继续走 `checkOutput` 三文件契约。
2. **§12.2 作废**：pi 为 Bun 编译单文件二进制，源码仓 `out/` 含 linux-x64/arm64 预编译产物；Dockerfile 直接 `COPY`，无需容器内构建；基础镜像须 glibc 系；新增 `~/.pi` 卷挂载持久化会话。
3. **§9.2/S5 补充**：会话文件位于 `~/.pi/agent/sessions/<cwd编码>/<时间戳>_<session-id>.jsonl`（cwd 编码 = 工作目录的 `/`、`.` 替换为 `-`）；PiSessionInspector 以文件名后缀 `_<fullSessionKey>.jsonl` 匹配；**pi 必须以任务目录为 cwd 启动**。
4. **§6.1 确认**：pi 确无 `--timeout` 参数，timeout 命令包裹方案成立。

**未确认项全部闭环（2026-08-06 夜，见 S0 报告 §7）**：
- 失败路径：exit code 恒 0，错误走 `stopReason:"error"`+`errorMessage`——§6.2 成功判定须以 stopReason 为准（覆盖前文 exit 0 表述）；
- resume：同 JSONL 追加、上下文续接——S8 恢复/retry 可复用 sessionKey；
- nudge：并发同 session 不损坏文件但运行中进程收不到消息——pi 引擎 nudge 改为 **kill+resume**（SIGTERM 后同 session-id 重跑）或放弃 nudge；
- 容器拓扑定案：单容器（app+pi），supervisord 监督，卷挂载 tasks + ~/.pi。
**已补充确认（2026-08-06 晚，见 S0 报告 §6）**：volcengine provider 三层验证通过（models.json 已配置、tool-calling 经 Ark 往返成功、`--thinking high` 映射生效且 usage 含 reasoning tokens）。
