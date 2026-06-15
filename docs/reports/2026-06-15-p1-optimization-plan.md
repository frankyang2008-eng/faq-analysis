# P1 阶段优化方案

> **基于**：[2026-06-15 P0 代码审查优化报告](./2026-06-15-p0-code-review-optimization.md)
> **日期**：2026-06-15
> **状态**：待执行
> **目标版本**：`faq-v2-openclaw:2026.06.15-r9`

---

## 一、背景与目标

### 1.1 P0 回顾

P0 阶段已完成两项严重问题的修复：

| P0 # | 问题 | 修复方案 | 版本 |
|---|---|---|---|
| 1 | Busy-wait 自旋锁阻塞事件循环 | 异步锁 + stale lock 检测 | r8 |
| 2 | Agent 配置验证逻辑重复且不一致 | 统一委托 configManager 验证 | r8 |

P0 修复后系统稳定运行，容器健康，SSE 实时会话正常，Agent 配置一致性验证通过。

### 1.2 P1 优化目标

P1 包含 4 项高优先级问题，按影响面从大到小排序：

| P1 # | 问题 | 影响 | 难度 |
|---|---|---|---|
| 4 | 同步文件 I/O 阻塞事件循环 | 大文件读写时阻塞所有并发请求 | ⭐⭐⭐⭐ |
| 5 | Lazy require 循环依赖 | 模块初始化顺序脆弱，难以测试 | ⭐⭐⭐ |
| 3 | 内存队列状态重启丢失 | 服务重启后排队任务顺序丢失 | ⭐⭐ |
| 6 | JSON body 无大小限制 | 恶意大 JSON 可耗尽内存 | ⭐ |

**核心目标**：消除事件循环阻塞风险，打破循环依赖，增强系统鲁棒性。

---

## 二、P1-4：同步文件 I/O 异步化迁移

### 2.1 问题分析

**现状**：`fileManager.js` 全文件使用同步 I/O API（`fs.readFileSync`、`fs.writeFileSync`、`fs.existsSync`、`fs.readdirSync`、`fs.statSync`、`fs.mkdirSync`、`fs.rmSync`、`fs.unlinkSync`），共约 60 处同步调用。

**影响链路**：

```
请求 → route handler → fileManager.getMeta(taskId)
  → fs.readFileSync(meta.json)        ← 阻塞事件循环 ~5-20ms
  → 期间所有 SSE 心跳、健康检查、并发 API 均无法响应
```

**风险场景**：
- `listTasks()` 遍历所有任务目录，每个任务读一次 `meta.json`。10 个任务 = 10 次同步读 = 累计阻塞 50-200ms
- `checkOutput()` 读取 `faq.md` + `revised-faq.md` + `score-summary.json`，大文件可达数百 KB
- `extractZip()` / `extractZipToDir()` 逐文件同步写入，大 ZIP 解压时阻塞数百毫秒

### 2.2 优化方案

**策略**：分两阶段迁移，降低风险。

#### 阶段一（本次 P1）：高频读取路径异步化

优先迁移被高频调用的读取路径：

| 函数 | 调用频率 | 迁移方案 |
|---|---|---|
| `getMeta(taskId)` | 极高（每次 API 请求） | `fs.promises.readFile` |
| `listTasks()` | 高（任务列表页） | `fs.promises.readdir` + `Promise.all` |
| `checkOutput(taskId)` | 中（任务完成检查） | `fs.promises.readFile` |
| `getOutputContent(taskId, filename)` | 中（查看产物） | `fs.promises.readFile` |
| `countImages(taskId)` | 低 | 保持同步（影响小） |
| `validateImageCompleteness(taskId)` | 低 | 保持同步（影响小） |

#### 阶段二（后续 P2）：写入路径异步化

| 函数 | 迁移方案 |
|---|---|
| `_writeMeta(taskId, meta)` | `fs.promises.writeFile` |
| `updateMeta(taskId, updates)` | 组合 `getMeta` + `_writeMeta`（均异步） |
| `createTask(taskId, ...)` | `fs.promises.mkdir` + `_writeMeta` |
| `extractZip()` / `extractZipToDir()` | 保持同步（AdmZip 同步 API，且调用频率极低） |

### 2.3 技术实现

```javascript
// fileManager.js — 阶段一改动示例

const fs = require('fs');
const fsPromises = fs.promises;  // 新增
const path = require('path');

class FileManager {
  // ...

  // 修改前：同步读取
  // getMeta(taskId) {
  //   const metaPath = path.join(this.dataDir, taskId, 'meta.json');
  //   if (!fs.existsSync(metaPath)) return null;
  //   return JSON.parse(fs.readFileSync(metaPath, 'utf-8'));
  // }

  // 修改后：异步读取
  async getMeta(taskId) {
    const metaPath = path.join(this.dataDir, taskId, 'meta.json');
    try {
      const raw = await fsPromises.readFile(metaPath, 'utf-8');
      return JSON.parse(raw);
    } catch (e) {
      if (e.code === 'ENOENT') return null;
      throw e;
    }
  }

  // 修改前：同步遍历
  // listTasks() {
  //   if (!fs.existsSync(this.dataDir)) return [];
  //   return fs.readdirSync(this.dataDir)
  //     .filter(d => d.startsWith('task-'))
  //     .map(d => this.getMeta(d))
  //     .filter(Boolean)
  //     .sort(...);
  // }

  // 修改后：异步并发读取
  async listTasks() {
    try {
      const dirs = await fsPromises.readdir(this.dataDir);
      const taskDirs = dirs.filter(d => d.startsWith('task-'));
      const metas = await Promise.all(
        taskDirs.map(d => this.getMeta(d).catch(() => null))
      );
      return metas
        .filter(Boolean)
        .sort((a, b) => new Date(b.createdAt) - new Date(a.createdAt));
    } catch (e) {
      if (e.code === 'ENOENT') return [];
      throw e;
    }
  }
}
```

### 2.4 调用方适配

`getMeta` 和 `listTasks` 改为 async 后，所有调用方需加 `await`：

| 调用方 | 文件 | 改动量 |
|---|---|---|
| `routes/tasks.js` | 约 15 处 `fileManager.getMeta(taskId)` | +15 `await` |
| `routes/trigger.js` | 约 3 处 | +3 `await` |
| `routes/upload.js` | 约 2 处 | +2 `await` |
| `server.js` `restoreQueue()` | 1 处 `fileManager.listTasks()` | 已是 async |
| `openclawRunner.js` | 约 5 处 | +5 `await` |

### 2.5 风险与应对

| 风险 | 概率 | 应对 |
|---|---|---|
| `getMeta` 异步化后调用方遗漏 `await`，返回 Promise 而非对象 | 中 | 路由 handler 全部改为 `async`，ESLint `no-floating-promises` 规则 |
| `listTasks` 并发读取大量 meta 文件，瞬时 I/O 压力 | 低 | 当前任务数 < 50，`Promise.all` 并发安全 |
| 同步/异步混用导致竞态条件 | 低 | 阶段一只迁移读取路径，写入路径保持同步，避免读写交叉 |

---

## 三、P1-5：Lazy require 循环依赖解耦

### 3.1 问题分析

**现状**：存在 4 处 lazy require（函数内 `require()`），是循环依赖的典型症状：

```
tasks.js ──(lazy)──► openclawRunner.js ──► queueManager.js
tasks.js ──(lazy)──► queueManager.js
server.js ──(lazy)──► queueManager.js
server.js ──(lazy)──► fileManager.js
```

**依赖图（当前）**：

```mermaid
graph LR
    server[server.js] -.->|lazy| qm[queueManager.js]
    server -.->|lazy| fm[fileManager.js]
    tasks[tasks.js] --> fm
    tasks -.->|lazy| ocr[openclawRunner.js]
    tasks -.->|lazy| qm
    ocr --> qm
    ocr --> fm
    ocr --> cm[configManager.js]
    ocr --> tw[trajectoryWatcher.js]
    trigger[trigger.js] --> qm
    trigger --> fm
```

**问题**：
1. `server.js` 的 `restoreQueue()` 在模块顶层定义但 lazy require `queueManager` 和 `fileManager`，因为 `server.js` 被 `require('./server')` 时这些模块尚未初始化
2. `tasks.js` 的 abort handler 中 lazy require `openclawRunner` 和 `queueManager`，因为 `tasks.js` → `openclawRunner.js` → `queueManager.js` 形成循环
3. 单元测试无法独立加载这些模块

### 3.2 优化方案：引入轻量级 EventBus

**核心思路**：不引入重量级依赖注入框架，使用 Node.js 内置 `EventEmitter` 作为事件总线，让模块通过事件通信而非直接引用。

```javascript
// src/services/eventBus.js（新增）
const EventEmitter = require('events');

class EventBus extends EventEmitter {
  constructor() {
    super();
    this.setMaxListeners(50); // 允许足够多的监听器
  }
}

module.exports = new EventBus();
```

**解耦后的依赖图**：

```mermaid
graph LR
    server[server.js] --> eb[eventBus.js]
    tasks[tasks.js] --> eb
    ocr[openclawRunner.js] --> eb
    qm[queueManager.js] --> eb
    eb -.->|emit| server
    eb -.->|emit| qm
```

### 3.3 具体改动

#### 3.3.1 server.js — 消除 lazy require

```javascript
// 修改前（lazy require）
async function restoreQueue() {
  const queueManager = require('./services/queueManager');  // lazy
  const fileManager = require('./services/fileManager');    // lazy
  // ...
}

// 修改后（顶层 require + EventBus 监听）
const queueManager = require('./services/queueManager');
const fileManager = require('./services/fileManager');
const eventBus = require('./services/eventBus');

// 监听任务完成/失败事件，自动释放队列槽位
eventBus.on('task:completed', ({ taskId }) => {
  queueManager.complete(taskId);
});
eventBus.on('task:failed', ({ taskId }) => {
  queueManager.fail(taskId);
});
```

#### 3.3.2 openclawRunner.js — 发送事件

```javascript
// 任务完成时
eventBus.emit('task:completed', { taskId });

// 任务失败时
eventBus.emit('task:failed', { taskId, error: err.message });
```

#### 3.3.3 tasks.js — 消除 lazy require

```javascript
// 修改前
const openclawRunner = require('../services/openclawRunner');  // lazy
const queueManager = require('../services/queueManager');      // lazy

// 修改后（顶层 require）
const openclawRunner = require('../services/openclawRunner');
const queueManager = require('../services/queueManager');
```

**关键**：`tasks.js` 顶层 require `openclawRunner` 不会形成循环依赖，因为 `openclawRunner.js` 不再 require `tasks.js`。循环的根源是 `openclawRunner.js` → `queueManager.js` 和 `tasks.js` → `queueManager.js` 的双向引用，通过 EventBus 解耦后，`openclawRunner.js` 不再直接依赖 `queueManager.js`。

#### 3.3.4 openclawRunner.js — 移除对 queueManager 的直接依赖

```javascript
// 修改前
const queueManager = require('./queueManager');
// ... 在任务完成/失败时调用 queueManager.complete/fail

// 修改后
const eventBus = require('./eventBus');
// ... 在任务完成/失败时 emit 事件
eventBus.emit('task:completed', { taskId });
```

### 3.4 风险与应对

| 风险 | 概率 | 应对 |
|---|---|---|
| EventBus 事件丢失（emit 时无监听器） | 低 | `server.js` 在 `restoreQueue()` 之前注册监听器；`queueManager` 在构造时注册 |
| 事件命名冲突 | 低 | 使用 `task:` 前缀命名空间 |
| 内存泄漏（监听器未移除） | 低 | EventBus 生命周期与进程一致，无需移除 |

---

## 四、P1-3：内存队列状态持久化

### 4.1 问题分析

**现状**：`QueueManager` 的 `queue` 和 `running` 都是内存数据结构。`restore()` 方法已存在，但有两个缺陷：

1. **`enqueue()` 不写 `queuedAt`**：任务入队时未将 `queuedAt` 写入 meta，重启后 `restoreQueue()` 只能从 `status=queued` 恢复，但无法恢复入队顺序
2. **`analyzingTasks` 未传入 `restore()`**：`server.js:187` 调用 `queueManager.restore(queuedTasks, [])`，第二个参数传空数组，导致重启后 `running` Map 为空，`tryDispatch()` 可能超额调度

### 4.2 优化方案

#### 4.2.1 enqueue 时持久化 queuedAt

```javascript
// queueManager.js — enqueue 方法中增加
enqueue(taskId, agentId) {
  // ... 现有检查逻辑 ...

  const entry = { taskId, agentId, enqueuedAt: new Date().toISOString() };
  this.queue.push(entry);

  // 持久化 queuedAt 到 meta（通过回调，避免循环依赖）
  if (this._onEnqueue) {
    this._onEnqueue(taskId, entry.enqueuedAt);
  }

  return { success: true, position: this.queue.length - 1 };
}

// 注册持久化回调（由 server.js 在初始化时注入）
setPersistCallback(cb) {
  this._onEnqueue = cb;
}
```

```javascript
// server.js — 注入持久化回调
queueManager.setPersistCallback((taskId, enqueuedAt) => {
  fileManager.updateMeta(taskId, { status: 'queued', queuedAt: enqueuedAt });
});
```

#### 4.2.2 restoreQueue 传入 analyzingTasks

```javascript
// server.js — restoreQueue 修复
async function restoreQueue() {
  const tasks = await fileManager.listTasks();
  const queuedTasks = [];
  const analyzingTasks = [];

  for (const task of tasks) {
    if (task.status === 'queued') {
      queuedTasks.push({
        taskId: task.id,
        agentId: task.agentId,
        enqueuedAt: task.queuedAt || task.createdAt  // 按 queuedAt 排序
      });
    } else if (task.status === 'analyzing') {
      // ... 现有三件套检查逻辑 ...
      analyzingTasks.push({
        taskId: task.id,
        agentId: task.agentId,
        startedAt: task.triggeredAt || task.createdAt
      });
    }
  }

  // 按入队时间排序，保证 FIFO
  queuedTasks.sort((a, b) => (a.enqueuedAt || '').localeCompare(b.enqueuedAt || ''));

  if (queuedTasks.length > 0 || analyzingTasks.length > 0) {
    queueManager.restore(queuedTasks, analyzingTasks);  // 传入 analyzingTasks
    queueManager.tryDispatch();
  }
}
```

### 4.3 风险与应对

| 风险 | 概率 | 应对 |
|---|---|---|
| `updateMeta` 同步写入阻塞 | 低 | 单次写入 < 5ms，且仅在入队时触发 |
| 回调注入时序问题 | 低 | `setPersistCallback` 在 `restoreQueue` 之前调用 |

---

## 五、P1-6：JSON body 大小限制

### 5.1 问题分析

`server.js:19` — `app.use(express.json())` 无 `limit` 参数，默认无限制。恶意请求可发送 GB 级 JSON 导致内存耗尽（DoS）。

### 5.2 优化方案

```javascript
// server.js — 一行修改
app.use(express.json({ limit: '10mb' }));
```

**10MB 的合理性**：
- 正常上传请求：`{ originalName, faqName }` < 1KB
- Agent 配置保存：`[{ id, name, model, thinking, timeout }]` < 1KB
- 最大场景（批量任务触发）：< 100KB
- 10MB 留有 100x 余量，同时有效防御内存耗尽攻击

### 5.3 风险与应对

| 风险 | 概率 | 应对 |
|---|---|---|
| 合法请求超过 10MB | 极低 | 当前所有 API 的 JSON body 均 < 100KB |
| 用户上传大文件被误拦截 | 无 | 文件上传走 `multipart/form-data`，不受 `express.json()` 限制 |

---

## 六、执行计划

### 6.1 任务分解

```
P1 优化（预计 3-4 天）
│
├─ Day 1: P1-6 JSON body 限制（30min）
│   └─ 1 行修改 + 验证
│
├─ Day 1-2: P1-5 EventBus 解耦（4h）
│   ├─ 1. 创建 src/services/eventBus.js
│   ├─ 2. openclawRunner.js 改为 emit 事件
│   ├─ 3. server.js 注册事件监听 + 消除 lazy require
│   ├─ 4. tasks.js 消除 lazy require
│   ├─ 5. 单元测试更新
│   └─ 6. 集成验证
│
├─ Day 2-3: P1-4 文件 I/O 异步化（阶段一）（6h）
│   ├─ 1. fileManager.getMeta → async
│   ├─ 2. fileManager.listTasks → async
│   ├─ 3. fileManager.checkOutput → async（读取部分）
│   ├─ 4. fileManager.getOutputContent → async
│   ├─ 5. 所有调用方适配（routes + services）
│   ├─ 6. 单元测试更新
│   └─ 7. 集成验证
│
└─ Day 3-4: P1-3 队列持久化（3h）
    ├─ 1. enqueue 持久化 queuedAt
    ├─ 2. restoreQueue 传入 analyzingTasks
    ├─ 3. 按 queuedAt 排序恢复
    ├─ 4. 单元测试更新
    └─ 5. 重启恢复验证
```

### 6.2 里程碑

| 里程碑 | 完成标准 | 预计日期 |
|---|---|---|
| M1: P1-6 完成 | JSON body 限制生效，正常请求不受影响 | Day 1 |
| M2: P1-5 完成 | 0 处 lazy require，EventBus 事件通信正常 | Day 2 |
| M3: P1-4 完成 | getMeta/listTasks 异步化，调用方全部适配 | Day 3 |
| M4: P1-3 完成 | 重启后队列顺序可恢复，analyzingTasks 正确恢复 | Day 4 |
| M5: 部署验证 | r9 镜像部署，全部验证通过 | Day 4 |

### 6.3 验收标准

| 验收项 | 标准 |
|---|---|
| 单元测试 | 全部通过，新增 EventBus 测试覆盖 |
| Lazy require | `grep -rn "require(" src/ --include="*.js" \| grep -v "^[^)]*require("` 返回 0 结果 |
| 异步 I/O | `getMeta` / `listTasks` 返回 Promise，调用方正确 `await` |
| 队列恢复 | 模拟重启后，排队任务按 `queuedAt` 顺序恢复，analyzing 任务正确标记 |
| JSON 限制 | 发送 >10MB JSON 返回 413，正常请求不受影响 |
| 容器健康 | `docker ps` 显示 `healthy` |
| 功能回归 | 上传 → 触发 → 分析 → 完成 全流程正常 |

### 6.4 回滚方案

```bash
# 回滚到 r8（P0 修复版本）
ssh root@115.191.54.21 'cd /usrdata/faq-v2 && \
  sed -i "s|2026.06.15-r9|2026.06.15-r8|g" docker-compose.v2.yml && \
  docker compose -f docker-compose.v2.yml --env-file .env.v2 up -d --force-recreate'
```

---

## 七、资源需求

| 资源 | 需求 |
|---|---|
| 开发时间 | 3-4 天 |
| 测试环境 | 当前服务器 `115.191.54.21` |
| 新增依赖 | 无（EventBus 使用 Node.js 内置 `EventEmitter`） |
| 新增文件 | 1 个（`src/services/eventBus.js`，约 15 行） |
| 修改文件 | 6 个（`fileManager.js`、`openclawRunner.js`、`server.js`、`tasks.js`、`trigger.js`、`upload.js`） |

---

## 八、风险汇总

| 风险 | 等级 | 应对 |
|---|---|---|
| `getMeta` 异步化后调用方遗漏 `await` | 🟠 中 | 路由 handler 全部 async + ESLint 规则 |
| EventBus 事件在监听器注册前 emit | 🟡 低 | `server.js` 启动时先注册监听器再 `restoreQueue` |
| 异步化后 `listTasks` 并发读大量文件 | 🟢 低 | 当前任务数 < 50，`Promise.all` 安全 |
| 队列持久化回调注入时序 | 🟢 低 | `setPersistCallback` 在 `restoreQueue` 之前调用 |

---

## 九、预期效果

| 指标 | 优化前 | 优化后 |
|---|---|---|
| 事件循环阻塞时间（10 任务 listTasks） | 50-200ms | < 5ms |
| Lazy require 数量 | 4 处 | 0 处 |
| 重启后队列顺序恢复 | ❌ 不保证 | ✅ 按 queuedAt FIFO |
| 重启后 analyzing 任务恢复 | ❌ running Map 为空 | ✅ 正确恢复 |
| DoS 攻击面（JSON body） | 无限制 | 10MB 上限 |
| 模块可测试性 | 需 mock 整个依赖链 | EventBus 可独立 mock |
