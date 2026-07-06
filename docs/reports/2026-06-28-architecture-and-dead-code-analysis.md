# FAQ-V2 架构分析与死代码审计报告

**日期**：2026-06-28
**分析工具**：codebase-memory-mcp v0.8.1（知识图谱 2208 节点 / 3184 边）+ 代码审查
**分析人**：frank（后台架构）
**范围**：src/ + public/ + scripts/ + tests/ + package.json

---

## 一、项目架构设计

### 1.1 整体分层

```
┌─────────────────────────────────────────────────┐
│  Entry Layer（入口层）                            │
│  scripts/*.sh · src/server.js · src/routes/*     │
├─────────────────────────────────────────────────┤
│  API Layer（路由层） 79 个路由                     │
│  tasks/ · settings · trigger · upload            │
├─────────────────────────────────────────────────┤
│  Internal Layer（服务层） 101 节点                 │
│  openclawRunner · queueManager · fileManager     │
│  configManager · trajectoryWatcher               │
│  restoreClassifier                               │
├─────────────────────────────────────────────────┤
│  Core Layer（核心层） fan-in 113                  │
│  scripts/lib/common.sh · scripts/lib/docker-     │
│  helpers.sh                                      │
├─────────────────────────────────────────────────┤
│  Leaf Layer（叶子层）                              │
│  security (auth middleware) · utils              │
└─────────────────────────────────────────────────┘
```

### 1.2 核心指标

| 维度 | 数值 |
|------|------|
| 文件数 | 99（JS 46, Bash 7, YAML/HTML/CSS 各 1） |
| 函数/方法 | 255 + 37 |
| API 路由 | 79 |
| 调用边 | 690 CALLS + 76 IMPORTS |
| 测试文件 | 21 个 suite（unit 10 + integration 6 + security 5） |
| 环境变量 | 7 个 |
| 事件通道 | 6 个（EMITS 边） |
| 类 | 2 个（FileManager, QueueManager） |

### 1.3 节点类型分布

| 标签 | 数量 |
|------|------|
| Section | 1053 |
| Variable | 538 |
| Function | 255 |
| File | 99 |
| Module | 99 |
| Route | 79 |
| Method | 37 |
| Folder | 32 |
| EnvVar | 7 |
| Channel | 6 |
| Class | 2 |
| Project | 1 |

### 1.4 边类型分布

| 类型 | 数量 | 说明 |
|------|------|------|
| DEFINES | 1984 | 模块定义函数/变量 |
| CALLS | 690 | 函数间调用 |
| CONTAINS_FILE | 83 | 目录包含文件 |
| SEMANTICALLY_RELATED | 81 | 语义关联 |
| IMPORTS | 76 | 模块间导入 |
| USAGE | 64 | 变量使用 |
| WRITES | 47 | 文件写入 |
| DEFINES_METHOD | 37 | 类方法定义 |
| HTTP_CALLS | 36 | HTTP 调用 |
| CONTAINS_FOLDER | 30 | 目录嵌套 |
| CONFIGURES | 22 | 配置关联 |
| HANDLES | 14 | 路由处理 |
| FILE_CHANGES_WITH | 10 | 共变文件 |
| EMITS | 6 | 事件发射 |
| SIMILAR_TO | 4 | 相似代码 |

### 1.5 高扇入热点（最常被调用的函数）

| 函数 | 文件 | fan-in | 说明 |
|------|------|--------|------|
| `info()` | scripts/lib/common.sh | 40 | 脚本日志输出 |
| `warn()` | scripts/lib/common.sh | 30 | 脚本警告输出 |
| `apiFetch()` | public/js/app.js | 19 | 前端统一请求封装 |
| `die()` | scripts/lib/common.sh | 18 | 脚本致命退出 |
| `updateMeta()` | src/services/fileManager.js | 16 | meta.json 更新核心 |
| `createLogger()` | src/utils/logger.js | 13 | 日志工厂 |
| `getMeta()` | src/services/fileManager.js | 11 | meta.json 读取 |
| `print_section()` | scripts/faq-v2-verify.sh | 11 | 验证脚本段落 |
| `check_fail()` | scripts/faq-v2-verify.sh | 11 | 验证失败标记 |
| `check_pass()` | scripts/faq-v2-verify.sh | 11 | 验证通过标记 |

### 1.6 模块边界（跨模块调用量）

| 调用方向 | 调用数 |
|----------|--------|
| faq-v2-upgrade → lib | 47 |
| services → lib | 30 |
| faq-v2-rollback → lib | 22 |
| server → services | 12 |
| faq-v2-verify → lib | 8 |
| server → lib | 5 |
| services → security | 2 |
| routes → services | 1 |

### 1.7 功能聚类

| 聚类 | 节点数 | 内聚度 | 核心节点 |
|------|--------|--------|---------|
| 部署脚本 | 44 | 0.77 | info, main, die, phase1_preflight |
| 后端核心 | 36 | 0.66 | runAnalysis, updateMeta, _waitForAndVerifyOutput |
| 前端 SPA | 35 | 0.97 | apiFetch, loadTasks, selectTask, startBatchAnalysis |
| 配置管理 | 23 | 0.82 | _saveConfig, getConfig, addAgent, getTaskDir |
| 验证脚本 | 19 | 0.89 | main, check_pass, check_fail, print_section |
| 文件监控 | 13 | 0.86 | watch, parseChunk, close, processChunk |
| 前端 SSE | 11 | 0.88 | handleTrajectoryEvent, sendChatMessage, openSse |
| Zip 处理 | 5 | 0.80 | _extractZipCommon, extractZip, getEntries |
| 测试工具 | 4 | 1.00 | createTestApp, createTempDir, createTestConfig |

### 1.8 架构分层判定

| 模块 | 层级 | 原因 |
|------|------|------|
| scripts (upgrade/rollback/verify) | entry | 含入口点，仅有出站调用 |
| routes | entry | 仅有出站调用 |
| server | entry | 仅有出站调用 |
| lib (common.sh, docker-helpers.sh) | core | 高扇入（113 in, 0 out） |
| services | internal | fan-in=13, fan-out=32 |
| security | leaf | 仅有入站调用，无出站 |

---

## 二、死代码清单

### 2.1 无用 npm 依赖

| 文件 | 死项 | 说明 |
|------|------|------|
| `package.json` | `uuid` | 项目用 `crypto.randomUUID()`，从未 require uuid |

### 2.2 无用配置字段

| 文件 | 死项 | 说明 |
|------|------|------|
| `src/utils/config.js` | `config.lark.{appId, appSecret, chatId, openId}` | 整个 lark 块无任何代码读取，larkBot.js 在阶段 0 删除后的遗留 |

### 2.3 无用导出函数（src/）

| 文件 | 死函数 | 说明 |
|------|--------|------|
| `src/utils/logger.js` | `logger`（裸导出） | 仅 `createLogger` 被使用（13 处调用） |
| `src/middleware/validate.js` | `TASK_ID_REGEX` | 仅测试引用，无生产代码消费 |
| `src/services/configManager.js` | `updateAgent` | 仅测试引用 |
| `src/services/configManager.js` | `getDataDir` | 仅测试引用 |
| `src/services/configManager.js` | `addAgent` / `deleteAgent` | 仅被死路由调用（§2.4） |
| `src/services/openclawRunner.js` | `listRunningTasks` | 仅测试引用 |
| `src/services/openclawRunner.js` | `detectCompletionSignal` | 仅测试引用 |
| `src/services/openclawRunner.js` | `getOutputPath` | 仅测试引用 |
| `src/services/openclawRunner.js` | `buildNudgeMessage` | 仅测试引用 |
| `src/services/openclawRunner.js` | `hasTimeoutCommand` | 仅测试引用 |
| `src/services/openclawRunner.js` | `waitForOutput` | 仅测试引用 |
| `src/services/queueManager.js` | `getAgentLoad` | 无任何调用者 |
| `src/services/queueManager.js` | `isRunning` | 无任何调用者 |
| `src/services/trajectoryWatcher.js` | `classifyTerminal` | 仅测试引用 |
| `src/services/trajectoryWatcher.js` | `extractLastStopReason` | 仅测试引用 |
| `src/services/trajectoryWatcher.js` | `parseChunk` | 仅测试引用 |
| `src/services/trajectoryWatcher.js` | `buildTerminalEmitPayload` | 仅测试引用 |
| `src/routes/tasks/helpers.js` | `inferSessionState` | 无任何文件 import |
| `src/routes/tasks/helpers.js` | `extractSessionFields` | 无任何文件 import |

### 2.4 死路由（后端定义但前端无调用）

| 文件 | 路由 | 说明 |
|------|------|------|
| `src/routes/settings.js` | `GET /api/settings/config` | 前端无调用 |
| `src/routes/settings.js` | `POST /api/settings/agents` | 前端无调用 |
| `src/routes/settings.js` | `DELETE /api/settings/agents/:id` | 前端无调用 |
| `src/routes/trigger.js` | `GET /api/queue/status` | 前端无调用 |
| `src/routes/trigger.js` | `GET /api/trigger/:taskId/message` | 前端无调用 |
| `src/routes/tasks/agent.js` | `POST /api/tasks/:taskId/nudge` | 前端标注「已下线」 |
| `src/routes/tasks/session.js` | `GET /api/tasks/:taskId/session` | 前端标注「已下线」 |
| `src/routes/tasks/session.js` | `GET /api/tasks/:taskId/agent-info` | 前端标注「已下线」 |

### 2.5 文件内死代码

| 文件 | 位置 | 死项 |
|------|------|------|
| `src/routes/upload.js` | L5 | `require('child_process').execSync` — import 了但从未使用 |
| `src/routes/upload.js` | L82 | `ALLOWED_MIMES` 常量 — 声明但从未引用 |
| `src/server.js` | L15-20 | `try { require('express-rate-limit') }` — require 结果未赋值/使用，空操作 |

### 2.6 前端死方法

| 文件 | 行号 | 方法 | 说明 |
|------|------|------|------|
| `public/js/app.js` | L1075 | `viewResult` | HTML 模板无调用 |
| `public/js/app.js` | L317 | `finishTaskCreation` | HTML 模板无调用 |
| `public/js/app.js` | L695 | `stopAllPolling` | HTML 模板无调用 |
| `public/js/app.js` | L1237 | `removeOriginalImage` | HTML 模板无调用 |
| `public/js/app.js` | L1243 | `removeFaqImage` | HTML 模板无调用 |

### 2.7 测试/脚本遗留

| 文件 | 死项 | 说明 |
|------|------|------|
| `tests/helpers/setup.js` | 整个文件 | 无任何测试文件 import 它 |
| `scripts/lib/docker-helpers.sh` | `container_get_image_id` | 无任何脚本调用 |
| `scripts/lib/docker-helpers.sh` | `image_list_tags` | 无任何脚本调用 |

---

## 三、清理建议

### 按优先级排序

| 优先级 | 项目 | 风险 | 预估工作量 |
|--------|------|------|-----------|
| **P0** | `uuid` 依赖删除 | 零 | 1 分钟 |
| **P0** | `config.lark` 块删除 | 零 | 5 分钟 |
| **P0** | `upload.js` 未用 import + 常量 | 零 | 2 分钟 |
| **P0** | `server.js` 空 require 块删除 | 零 | 2 分钟 |
| **P1** | `queueManager` 的 `getAgentLoad`/`isRunning` 删除 | 低 | 5 分钟 |
| **P1** | `tests/helpers/setup.js` 删除（需确认无隐式依赖） | 低 | 5 分钟 |
| **P1** | `logger.js` 裸 `logger` 导出删除 | 低 | 2 分钟 |
| **P1** | `validate.js` `TASK_ID_REGEX` 导出删除 | 低 | 2 分钟 |
| **P2** | 8 个死路由清理（含对应 configManager 函数） | 中（需确认 API 用户） | 30 分钟 |
| **P2** | 前端 5 个死方法清理 | 低 | 15 分钟 |
| **P2** | `routes/tasks/helpers.js` 死导出删除 | 低 | 5 分钟 |
| **P3** | openclawRunner/trajectoryWatcher 仅测试引用的导出 | 低（可保留给测试用） | 评估 |
| **P3** | `scripts/lib/docker-helpers.sh` 2 个死函数 | 低 | 5 分钟 |

### 按文件汇总

| # | 文件 | 死项数 |
|---|------|--------|
| 1 | `package.json` | 1 |
| 2 | `src/utils/config.js` | 1（4 字段） |
| 3 | `src/utils/logger.js` | 1 |
| 4 | `src/middleware/validate.js` | 1 |
| 5 | `src/services/configManager.js` | 4 |
| 6 | `src/services/openclawRunner.js` | 6 |
| 7 | `src/services/queueManager.js` | 2 |
| 8 | `src/services/trajectoryWatcher.js` | 4 |
| 9 | `src/routes/settings.js` | 3 路由 |
| 10 | `src/routes/trigger.js` | 2 路由 |
| 11 | `src/routes/tasks/agent.js` | 1 路由 |
| 12 | `src/routes/tasks/session.js` | 2 路由 |
| 13 | `src/routes/tasks/helpers.js` | 2 |
| 14 | `src/routes/upload.js` | 2 |
| 15 | `src/server.js` | 1 |
| 16 | `public/js/app.js` | 5 |
| 17 | `tests/helpers/setup.js` | 整个文件 |
| 18 | `scripts/lib/docker-helpers.sh` | 2 |

---

## 四、与 7 阶段优化的关联

本次死代码审计与 2026-06-24 的 7 阶段结构性优化互补：

- **阶段 0** 已删除 `larkBot.js` + `@larksuiteoapi/node-sdk`，但 `config.lark` 配置块未清理（本次发现）
- **阶段 1-6** 聚焦纯函数抽取和测试补强，不涉及死代码删除
- 本次发现的 `queueManager.getAgentLoad`/`isRunning` 是阶段 1 补测时的基线函数，确认为无调用者可安全删除

### no-auto-fail 不变量

本次审计未发现死代码清理会触及 no-auto-fail 不变量。所有标记为死的函数均不参与任务状态机流转。

---

**标签**：`#architecture` `#dead-code` `#audit` `#codebase-memory` `#2026-06-28`
