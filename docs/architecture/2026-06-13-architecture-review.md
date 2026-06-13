# FAQ-V2 系统架构分析报告

> **报告版本**: 2026-06-13
> **作者**: Trae 助手
> **参考标杆**: [openclaw/openclaw](https://github.com/openclaw/openclaw)（OpenClaw 开源主仓，monorepo + plugin SDK + agent runtime）
> **分析依据**: 本仓库源码 + [agent.md](file:///Users/frankyang-mp2/Desktop/work/dev_proj/faq-analysis-platform/faq-analysis-platform/agent.md) 交接文档 + OpenClaw v2026.6.5 容器内 dist + GitHub 主仓源码片段
> **报告目标**: 为 FAQ-V2 系统的下一阶段架构演进提供可执行的优化路径

---

## 0. 执行摘要 (TL;DR)

| 维度 | FAQ-V2 现状 | OpenClaw 标杆 | Gap |
|---|---|---|---|
| **整体形态** | 单 Node.js Express 应用 + OpenClaw CLI 子进程 | Monorepo + Plugin SDK + Embedded Agent Runtime | 集成层薄弱 |
| **Agent 调用** | `execFile('openclaw agent', [...])` 黑盒 CLI | 进程内 `embedded-agent-runner` 直接消费 attempt loop | 失去观测/控制能力 |
| **状态存储** | meta.json + tasks/ 目录散落文件 | SQLite (`state/openclaw.sqlite` + 每 agent `openclaw-agent.sqlite`) + Kysely | 文件锁竞态、查询能力差 |
| **配置体系** | `data/config/agents.json` + 远程 `openclaw.json` 双写 | 单一权威 + `openclaw doctor --fix` 迁移 | 双源不一致风险 |
| **测试体系** | Jest + 散乱 fixture | Vitest + 显式 mock factory + dependency injection | 测试架构债 |
| **错误处理** | 应用层 stdout 解析 + 文件存在判定 | Trajectory 事件流 + `resolveAttemptTrajectoryTerminal` 决策表 | 误判完成 |
| **核心阻塞** | minimax-m3 在 thinking 阶段 length 截断（详见 §2.1） | 用 fallbacks + thinking budget 调控 | 业务跑不通 |

**核心结论**：FAQ-V2 把 OpenClaw 当作"外挂黑盒命令行"使用，导致它**无法消费 agent 内部的事件流（trajectory/stopReason/assistantTexts）**，被迫用文件存在性这种最弱的信号判断成功，所以会出现"agent 已经撞 length 失败但 FAQ-V2 因为 output 目录有 test.md 残留就标 completed"这种典型黑盒问题。**最高优先级的架构改造方向是改用 OpenClaw 暴露的 SDK / NDJSON 事件流接入**。

---

## 1. 系统架构评估

### 1.1 模块划分（当前实际状态）

```
faq-analysis-platform/
├── src/                          # FAQ 应用层（Node.js Express）
│   ├── server.js                 # 启动入口、重启恢复逻辑
│   ├── middleware/
│   │   ├── auth.js               # X-API-Key 校验
│   │   └── validate.js           # taskId 格式、上传文件类型校验
│   ├── routes/
│   │   ├── upload.js             # POST /api/upload      文件落盘 + meta 创建
│   │   ├── trigger.js            # POST /api/trigger/:id 触发 OpenClaw
│   │   ├── tasks.js              # GET  /api/tasks       任务列表/详情/产物
│   │   └── settings.js           # GET/PUT /api/settings agent 配置只读+修改
│   ├── services/
│   │   ├── configManager.js      # agents.json / settings 同步读
│   │   ├── fileManager.js        # 任务目录、meta.json、checkOutput
│   │   ├── queueManager.js       # 内存队列 + 并发槽位 + 进度回写 meta
│   │   ├── openclawRunner.js     # 调用 openclaw CLI 子进程，轮询输出
│   │   └── larkBot.js            # 飞书通知（可选）
│   └── utils/config.js           # 环境变量 / 路径常量
├── public/                        # 前端（Vue 3 + Element Plus，单页 app.js）
├── skills/faq-analysis/SKILL.md  # 8687 字节复杂指令（OpenClaw skill 协议）
├── docker/
│   ├── Dockerfile.v2             # 多阶段 OpenClaw + FAQ 应用合一镜像
│   └── entrypoint.sh             # 启动时修补 workspace symlink + origin 持久化
├── docker-compose.v2.yml         # 编排（extra_hosts、bind mounts、网络）
├── tests/
│   ├── unit/                     # fileManager、openclawRunner、queueManager
│   └── integration/              # tasks、upload
└── scripts/                       # upgrade/rollback/verify 运维脚本
```

### 1.2 组件交互流（典型 task 生命周期）

```
┌─────────────────────────────────────────────────────────────────────────┐
│ ① 上传                                                                   │
│   Browser ──POST /api/upload──> upload.js ──> fileManager.createTask     │
│                                          ├─> 生成 task-YYYYMMDD-NNN     │
│                                          ├─> 存 original.md / faq.md     │
│                                          └─> meta.json (status=pending)  │
├─────────────────────────────────────────────────────────────────────────┤
│ ② 触发                                                                   │
│   Browser ──POST /api/trigger/:id──> trigger.js ──> queueManager.enqueue │
│                                                  ├─> meta.status=queued  │
│                                                  └─> 异步 runAnalysis    │
├─────────────────────────────────────────────────────────────────────────┤
│ ③ 调用 OpenClaw（黑盒子进程）                                            │
│   openclawRunner.runAnalysis ──execFile('openclaw agent ...')──>         │
│     OpenClaw CLI ──stdout/stderr──┐                                      │
│                                   │ 应用层 line-by-line 尝试 JSON.parse  │
│                                   ▼                                      │
│     waitForOutput 轮询 fs.existsSync(output 目录)                        │
│                                                                          │
│   ⚠️ 真正的事件流在 sessions/<sessionId>.trajectory.jsonl，应用层未消费  │
├─────────────────────────────────────────────────────────────────────────┤
│ ④ 完成判定（FAQ-V2 当前唯一信号）                                        │
│   fileManager.checkOutput(taskId)                                        │
│     ├─> 扫描 output/ 目录                                                │
│     ├─> complete = 三件套全在？(本会话刚修)                              │
│     └─> 否则继续轮询直至超时                                             │
└─────────────────────────────────────────────────────────────────────────┘
```

### 1.3 数据流设计

| 数据 | 源头 | 落点 | 备注 |
|---|---|---|---|
| 用户上传文件 | Browser → Express `multer` | `tasks/<taskId>/original.md` `faq.md` `images/` | 直接文件系统 |
| 任务 meta | meta.json（每 task 一份） | `tasks/<taskId>/meta.json` | **散文件**，无统一索引 |
| OpenClaw session | Agent 内部 NDJSON 事件 | `openclaw-data/agents/faq-analysis-v2/sessions/*.trajectory.jsonl` | **应用层未消费** |
| Agent 配置 | 用户 PUT /api/settings | `data/config/agents.json` | 容器内挂载点 |
| OpenClaw 配置 | 部署时手工 + entrypoint patch | `openclaw-data/openclaw.json` | **远程独立**，不在 git |
| 产物 | Agent 写文件 | `tasks/<taskId>/output/{revised-faq.md, analysis-report.md, score-summary.json}` | 三件套约定 |

### 1.4 技术栈选型

| 层 | 技术 | 评价 |
|---|---|---|
| 容器编排 | Docker Compose v2 + bind mounts + `host-gateway` | 合理，本会话刚补充 ollama 直连 |
| 后端 | Node.js + Express | 选型常规，**但应用层与 Agent 层耦合方式过原始**（CLI 子进程） |
| 队列 | 自研内存 queueManager | 单进程 OK，重启后状态依赖 meta.json 扫描恢复 |
| 状态 | 文件系统 + meta.json | 简单但**容易竞态**（参见 §2.5） |
| 前端 | Vue 3 + Element Plus | 单页应用，不复杂 |
| Agent | OpenClaw CLI 2026.6.5 | 当前作为黑盒进程调用，**未发挥 OpenClaw 的 SDK / NDJSON / Skill 协议能力** |
| 模型 | minimax-m3（火山引擎，openai-completions API） | reasoning_effort 控制 thinking |
| 测试 | Jest + supertest | 与 OpenClaw 主仓 Vitest 不一致；fixture 散乱 |

---

## 2. 问题分析

> 本节融合 [agent.md](file:///Users/frankyang-mp2/Desktop/work/dev_proj/faq-analysis-platform/faq-analysis-platform/agent.md) §2 问题清单，做架构层面的根因归类。

### 2.1 【架构性·P0】Agent 调用是黑盒 CLI，无法消费事件流

**表现**:
- `task-20260613-001` session `1c3d4bcc` 在第 6 个 turn `stopReason="length"`、`assistantTexts: []`，OpenClaw 内部已判 `non_deliverable_terminal_turn`
- FAQ-V2 完全感知不到，靠 [waitForOutput](file:///Users/frankyang-mp2/Desktop/work/dev_proj/faq-analysis-platform/faq-analysis-platform/src/services/openclawRunner.js) 轮询 output 目录硬等
- 直到 [agent.md §2.3](file:///Users/frankyang-mp2/Desktop/work/dev_proj/faq-analysis-platform/faq-analysis-platform/agent.md) 中描述的 "test.md 残留误判 completed" bug 暴露

**根本原因**（架构层）:
```
┌─────────────────────────────────────────────────┐
│ FAQ-V2 (Node.js)                                │
│   ┌──────────────────────────┐                  │
│   │ openclawRunner.js        │                  │
│   │   execFile('openclaw',   │                  │
│   │     ['agent', '--task',  │   ❌ 通信靠 CLI │
│   │      '--message', ...])  │      stdout      │
│   └──────────┬───────────────┘                  │
└──────────────┼──────────────────────────────────┘
               │
        ┌──────▼──────────────────────────────┐
        │ OpenClaw CLI 子进程                 │
        │   ├─ session.trajectory.jsonl ◄──── │ 真相在这里
        │   ├─ embedded-agent-runner          │
        │   ├─ stopReason / assistantTexts    │
        │   └─ resolveAttemptTrajectoryTerminal
        │                                     │
        │   stdout: 仅打印部分日志            │
        └─────────────────────────────────────┘
```

OpenClaw 主仓有 `packages/agent-core` 与 `src/agents/embedded-agent-runner/` 暴露的标准接口（attempt loop、provider stream adapters、session wiring），但 FAQ-V2 选择了最简单的"调 CLI 看输出文件"方式，**等于把 LLM 调用变成 fire-and-forget**，监控/控制/重试都做不到。

### 2.2 【架构性·P0】配置双源管理（agents.json + openclaw.json）

**表现**:
- 同一个 agent 的 thinking 等级，既写在 `data/config/agents.json` (FAQ-V2 自营)，又会被 `openclaw.json.agents.list[].thinkingDefault` 覆盖
- 两份配置在不同容器路径，由不同代码读取，**修改任何一处都可能不生效**
- agent.md §3.4 列出了和宿主机配置的差异，没有 single source of truth

**根本原因**:
- FAQ-V2 自己管 agent 列表和 thinking（应用层视角）
- OpenClaw 自己也管 agent 配置（runtime 视角）
- **没有迁移层把 FAQ-V2 配置投影到 OpenClaw 配置**

OpenClaw 主仓的 [AGENTS.md](https://github.com/openclaw/openclaw/blob/main/AGENTS.md) 明确写了 "Runtime reads canonical config only. No silent compat for old/malformed config keys. If a config change invalidates existing files, add a matching `openclaw doctor --fix` migration."——FAQ-V2 完全没遵循这条原则。

### 2.3 【性能性·P1】minimax-m3 length 截断的真正机制

**表现**: 见 [agent.md §2.1](file:///Users/frankyang-mp2/Desktop/work/dev_proj/faq-analysis-platform/faq-analysis-platform/agent.md) 详细 trajectory 还原表。

**根本原因**（已锁定）:
```
SKILL.md (8687B) + 重要提醒段落 + Q1-Q6 复杂分析任务
        ↓
minimax-m3 thinking="medium/high" + reasoning_effort 透传
        ↓
模型在 thinking 阶段尝试一次性"想完所有题"
        ↓
撞 stop_reason=length（OpenClaw openai-completions API 没有 budget_tokens 控制权）
        ↓
assistantTexts:[]（因为还没切到 text 输出阶段）+ 无 toolCall
        ↓
resolveAttemptTrajectoryTerminal 兜底分支 → non_deliverable_terminal_turn
```

**架构启示**:
- OpenClaw 主仓的 anthropic-messages API 路径有 `adjustMaxTokensForThinking` 精细 budget；openai-completions API 路径只能透传 `reasoning_effort`
- FAQ-V2 选 `volcengine-agent-plan/minimax-m3` 已是 openai-completions，**配置层无法解决，只能改 prompt 工程或加 fallbacks**

### 2.4 【可靠性·P1】重启恢复依赖 meta.json 扫描

**表现**:
- [server.js](file:///Users/frankyang-mp2/Desktop/work/dev_proj/faq-analysis-platform/faq-analysis-platform/src/server.js#L137-L158) 启动时遍历所有 task 目录，对 `status=analyzing` 的强制收敛
- 如果服务重启时 OpenClaw CLI 子进程还在跑，应用层无法重新接管（PID 没保存，进程 orphan）

**根本原因**: **没有持久化进程映射表**。OpenClaw 主仓用 SQLite 存 `state/openclaw.sqlite`，FAQ-V2 用文件系统散文件。

### 2.5 【可靠性·P2】文件系统竞态隐患

**表现**:
- queueManager 对内存队列访问没有显式锁
- meta.json 写入：先 `fs.readFileSync` → 修改 → `fs.writeFileSync`，**没有原子化**（无 `.tmp + rename`）
- 高并发上传/触发时存在 lost update 风险

**根本原因**: 用文件系统当数据库。

### 2.6 【安全性·P2】API Key 明文 + secrets 散落

**表现**:
- `.env.v2` 里 `FAQ_V2_API_KEY` 明文
- `openclaw.json` 里 ollama / volcengine apiKey 也是明文
- doctor 报 P4 警告未处理（agent.md §2.6）

**根本原因**: 没有 secrets 管理层。OpenClaw 主仓用 `agents/<agentId>/agent/auth-profiles.json` 集中管理（含 OAuth 流程），FAQ-V2 都散在各种文件里。

### 2.7 【架构性·P2】Skill 与应用强耦合

**表现**:
- `skills/faq-analysis/SKILL.md` 8687 字节，一份巨大 prompt
- agent 入口是 `/skill faq-analysis ...`，依赖 OpenClaw 加载 skill
- FAQ-V2 既要管 skill 内容，又要管 agent 配置，又要管 prompt 触发

**根本原因**: 没有把 prompt 工程当成独立产物。OpenClaw 主仓的 manifest 模型把 `skills/`、`prompts/`、`themes/`、`extensions/` 分层（见 [docs/agent-runtime-architecture.md](https://github.com/openclaw/openclaw/blob/main/docs/agent-runtime-architecture.md) "Manifests" 节）：

```json
{
  "openclaw": {
    "extensions": ["extensions/index.ts"],
    "skills": ["skills/*.md"],
    "prompts": ["prompts/*.md"],
    "themes": ["themes/*.json"]
  }
}
```

FAQ-V2 没有这种分层，导致 SKILL.md 既写业务规则又写交付协议。

### 2.8 【可维护性·P3】测试基础设施债（详见 agent.md §2.4 §2.5）

- tests/integration/tasks.test.js 5 个 case 是历史遗留红
- tests/unit/openclawRunner.test.js 2 个 case 字符串过时
- fixture 用 `report.md` 不符合三件套约定，全靠 sed 批量改
- 与 OpenClaw 主仓 Vitest + DI mock 风格相比，Jest doMock 链很重

---

## 3. 与 OpenClaw 标杆架构对比

### 3.1 OpenClaw 架构关键特征（来自 GitHub 主仓）

```
openclaw/openclaw (monorepo, pnpm workspace)
├── src/                          # 单一应用入口（gateway + agents + channels）
│   ├── agents/embedded-agent-runner/   ← 核心 attempt loop
│   ├── agents/sessions/                ← 会话持久化、skill/prompt/theme 加载
│   ├── agents/runtime/                 ← @openclaw/agent-core 的本地代理
│   ├── gateway/                        ← 控制面（auth、agent-list、agent-prompt）
│   ├── flows/                          ← doctor / channel-setup 工作流
│   ├── channels/                       ← 23 个 IM/聊天平台插件
│   └── plugins/                        ← 加载器
├── packages/                     # 17 个独立 package（npm 发布）
│   ├── agent-core/                     ← 通用 agent 核心
│   ├── llm-core/ + llm-runtime/        ← 模型/provider 抽象
│   ├── gateway-protocol/               ← 控制面协议
│   ├── plugin-package-contract/        ← 插件契约
│   ├── memory-host-sdk/
│   ├── tool-call-repair/               ← 修复模型 tool-call 错误
│   └── ...
├── extensions/                   # 内建 plugins（飞书、ollama、browser ...）
└── docs/                         # 与代码同源的官方文档
```

### 3.2 关键架构原则（摘自 OpenClaw [AGENTS.md](https://github.com/openclaw/openclaw/blob/main/AGENTS.md)）

| 原则 | OpenClaw 怎么做 | FAQ-V2 现状 | 差距 |
|---|---|---|---|
| **Storage default: SQLite only** | `state/openclaw.sqlite` + `agents/<id>/openclaw-agent.sqlite` + Kysely | 文件系统 + meta.json | ❌ |
| **Single canonical config** | `openclaw.json` 一份，`doctor --fix` 迁移老格式 | 双源（agents.json + openclaw.json） | ❌ |
| **Plugin via SDK barrels** | `openclaw/plugin-sdk/*` 暴露契约 | CLI 子进程黑盒调用 | ❌ |
| **Trajectory event stream** | NDJSON `*.trajectory.jsonl` + `agent-run-terminal-outcome.ts` 决策表 | 不消费，靠文件存在判定 | ❌ |
| **Compaction safeguards** | `src/agents/agent-hooks/` 内置 hooks | 无 | ❌ |
| **Doctor / health checks** | `flows/doctor-core-checks.ts` 50+ 检查 + `--fix` migration | 自研 verify.sh shell 脚本 | ⚠️ 形式不同 |
| **Auth profiles** | `auth-profiles.json` + `auth-token-resolution.ts` | 散在 .env / openclaw.json | ❌ |
| **One canonical path** | "Delete the old path unless ... compat ..." | 多处 fallback | ❌ |

### 3.3 可借鉴点（按落地难度排序）

#### 🟢 易：消费 trajectory.jsonl 替代轮询
直接读 `agents/<agentId>/sessions/<sessionId>.trajectory.jsonl`，监听新增事件，根据 `model.completed.terminalError`、`session.ended.status` 判定。**不需要重写架构**，只需要在 openclawRunner.js 里加一个 NDJSON tailer。

#### 🟢 易：把 SKILL.md 拆分
学 OpenClaw manifest 风格，把 8687 字节的 SKILL.md 拆成：
```
skills/faq-analysis/
├── SKILL.md         # 简洁的 skill 入口（< 500 字节）
└── prompts/
    ├── analyze.md   # Q1-Q6 评分细则
    ├── revise.md    # 改写指令
    └── score.md     # 评分输出格式
```
通过 [skill 的 prompt 引用机制](https://github.com/openclaw/openclaw/blob/main/docs/openclaw-agent-runtime.md) 按需加载。**直接缓解 length 截断**。

#### 🟡 中：模型 fallbacks 链
按 agent.md §3.2 描述，把 v2 agent 配 fallbacks。需要：
- 修改 `openclaw.json.agents.list[0].model` 为对象结构
- 验证容器内 doubao-pro / kimi 等 endpoint 可达
- 加端到端冒烟测试

#### 🟡 中：把任务状态搬到 SQLite
新增 `tasks.sqlite`，存 task 主键、status、triggeredAt、sessionId、产物路径。openclawRunner 读 trajectory.jsonl 后写回 SQLite。**meta.json 仍保留作为产物归档**，但 runtime 只读 SQLite。
- 收益：消除文件竞态、加速 listTasks、支持复杂查询（如"昨天 24h 内失败的 task"）
- 工具：`better-sqlite3` 同步 API、Drizzle 或 Knex 做 schema migration

#### 🔴 难：内嵌 agent runtime（替换 CLI）
最理想方案是 `npm install @openclaw/agent-core`，在 FAQ-V2 进程内直接驱动 attempt loop。可以：
- 拿到所有事件
- 自定义 hooks（compaction、context pruning）
- 控制 abort、重试、模型切换

但 OpenClaw 包的稳定性、文档、版本兼容都是未知数，需要先做 spike。

#### 🔴 难：plugin SDK 化
把 FAQ-V2 写成一个 OpenClaw 插件（在 `extensions/faq-analysis/`），通过 SDK 注册：
- skill: faq-analysis
- agent: faq-analysis-v2
- 自定义 tool: 上传图片、发送飞书通知
这是终极架构，但工程投入大，建议项目稳定后再考虑。

---

## 4. 优化建议与实施路径

### 4.1 短期（1-2 个迭代，立即可做）

| 编号 | 优化项 | 文件/位置 | 预期效果 |
|---|---|---|---|
| **S1** | **消费 trajectory.jsonl** 替代 / 增强 fs 轮询 | 新增 [src/services/trajectoryWatcher.js](file:///Users/frankyang-mp2/Desktop/work/dev_proj/faq-analysis-platform/faq-analysis-platform/src/services/trajectoryWatcher.js) | 立刻能识别 `length` 截断；fail 不再误判 |
| **S2** | **拆分 SKILL.md** | `skills/faq-analysis/` 加子目录 | 直接降低 prompt token，缓解 length 截断 |
| **S3** | **thinking → low** + agents.json 加 fallbacks | `data/config/agents.json` + `openclaw.json` | 业务有概率跑通 |
| **S4** | **修历史遗留测试**（agent.md §2.4 §2.5） | tests/integration/tasks.test.js | CI 转绿 |
| **S5** | **commit 当前未提交改动** + 镜像 r6 重建 | 见 agent.md §6 | 让线上跑上 checkOutput 修复 |

#### S1 实施细节（最关键）

```javascript
// src/services/trajectoryWatcher.js
const fs = require('fs');
const path = require('path');
const readline = require('readline');

class TrajectoryWatcher {
  // 监听单个 trajectory.jsonl 文件，按行解析事件并 emit
  watch(trajectoryPath, { onModelCompleted, onSessionEnded, onError }) {
    if (!fs.existsSync(trajectoryPath)) return null;
    const stream = fs.createReadStream(trajectoryPath, { encoding: 'utf8' });
    const rl = readline.createInterface({ input: stream });
    rl.on('line', (line) => {
      try {
        const evt = JSON.parse(line);
        if (evt.type === 'model.completed') onModelCompleted?.(evt);
        if (evt.type === 'session.ended') onSessionEnded?.(evt);
      } catch (e) { /* skip malformed line */ }
    });
    rl.on('error', onError);
    return () => { rl.close(); stream.close(); };
  }

  // 在 openclawRunner 里：
  //   const stop = watcher.watch(trajPath, {
  //     onSessionEnded: (e) => {
  //       if (e.data.status === 'success') queueManager.complete(taskId);
  //       else if (e.data.terminalError) queueManager.fail(taskId, e.data.terminalError);
  //     }
  //   });
}
```

集成到 [openclawRunner.runAnalysis](file:///Users/frankyang-mp2/Desktop/work/dev_proj/faq-analysis-platform/faq-analysis-platform/src/services/openclawRunner.js)：在 CLI 触发后，立刻 watch 对应 sessionId 的 trajectory 文件，**不再被动等输出文件**。

### 4.2 中期（3-5 个迭代，需小规模重构）

| 编号 | 优化项 | 影响范围 | 预期效果 |
|---|---|---|---|
| **M1** | **任务状态搬 SQLite** (`tasks.sqlite`) | services/fileManager + 新增 dbManager | 消除竞态、查询性能 10x |
| **M2** | **统一配置入口** | configManager 改为：FAQ-V2 配置 → 应用启动时 patch openclaw.json | 单一权威源 |
| **M3** | **secrets 集中** | 引入 `secrets/` 目录，软链 `.env.v2` | 减少明文外泄 |
| **M4** | **doctor.sh → openclaw doctor 风格** | 改写 `scripts/faq-v2-verify.sh` 为 Node.js 实现，按 OpenClaw 风格分 contribution + repair | 可编程、可单测 |
| **M5** | **测试架构现代化** | Jest → Vitest（与 OpenClaw 对齐），fixture 抽 helper | 测试启动速度 + 隔离度 |

#### M1 数据模型草案

```sql
CREATE TABLE tasks (
  task_id        TEXT PRIMARY KEY,
  status         TEXT NOT NULL,    -- pending|queued|analyzing|completed|failed
  agent_id       TEXT NOT NULL,
  session_key    TEXT,             -- 关联 OpenClaw session
  triggered_at   INTEGER,
  completed_at   INTEGER,
  fail_reason    TEXT,
  output_paths   TEXT,             -- JSON: ["revised-faq.md", ...]
  meta_json      TEXT              -- 原 meta.json 整体备份
);
CREATE INDEX idx_tasks_status ON tasks(status);
CREATE INDEX idx_tasks_triggered ON tasks(triggered_at DESC);
```

### 4.3 长期（6+ 迭代，战略级）

| 编号 | 优化项 | 备注 |
|---|---|---|
| **L1** | **内嵌 @openclaw/agent-core** | 替换 CLI 子进程 |
| **L2** | **FAQ-V2 → OpenClaw 插件** | 注册到 `extensions/faq-analysis/`，复用 OpenClaw 全部基础设施（auth、channels、doctor） |
| **L3** | **多 agent 编排** | 用 OpenClaw `acp-spawn` 模式实现 reviewer agent / scorer agent 协作 |
| **L4** | **可观测性平台** | OpenTelemetry trace + 把 trajectory 事件流送 ClickHouse / Loki |

---

## 5. 关键技术风险与应对

### 5.1 风险矩阵

| ID | 风险 | 概率 | 影响 | 应对 |
|---|---|---|---|---|
| R1 | minimax-m3 length 截断短期无法根治 | 高 | 阻塞业务 | S2（拆 SKILL.md） + S3（thinking low + fallbacks）双管齐下；同时准备切换 doubao-pro 作主模型的灰度方案 |
| R2 | trajectory.jsonl 格式 OpenClaw 版本变更 | 中 | 解析失败 | 锁定 OpenClaw 镜像 tag (2026.6.5)，升级前在 CI 跑契约测试；只消费稳定字段 (`type/data.status/data.terminalError/stopReason`) |
| R3 | 引入 SQLite 迁移老 meta.json 数据丢失 | 低 | 一次性 | 写迁移脚本 `scripts/migrate-tasks-to-sqlite.sh`，先 dry-run，备份原目录 |
| R4 | 内嵌 agent-core 包不稳定 | 中 | L1 落地受阻 | 先 spike 评估，写 ADR；保留 CLI 模式做 fallback |
| R5 | 配置统一过程中误改宿主机 openclaw.json | 高 | 宿主机原生 OpenClaw 失效 | **强约束**：所有配置脚本带 `assert "$file" != "/root/.openclaw/openclaw.json"`；CI 加 lint |
| R6 | host.docker.internal 在 Linux 不同 docker 版本表现不同 | 中 | ollama 不通 | 已用 `extra_hosts: host-gateway`（官方推荐）；提供 fallback 用宿主机 IP |
| R7 | upgrade 脚本在重建镜像时拉错 tgz | 低 | 升级失败 | `scripts/faq-v2-upgrade.sh` 已有 sha256 校验和 rollback 路径 |
| R8 | 新版 checkOutput 严格判定让历史 task 全标 failed | 低 | UX 倒退 | 重启恢复路径已写明"产物不完整 → failed + failReason 说明"，前端展示清晰原因 |

### 5.2 应对策略

#### 防御性设计原则

1. **永远保留 fallback**：trajectory watcher 出错时，仍回退到文件轮询；CLI 模式不删除直到 SDK 模式稳定 3 周
2. **配置改动皆备份**：沿用 `*.bak.YYYYMMDD-HHMMSS` 命名规范（agent.md §7 已立此规矩）
3. **双源配置→单源迁移期间**：写 read-through 适配器，runtime 优先读新源，找不到回退老源，doctor 周期性提醒迁移
4. **核心约束硬编码到工具链**：把 "禁止修改宿主机 openclaw.json" 写进 lint 规则 / git pre-commit / CI 检查

#### 灰度路径

```
S1 trajectory watcher (灰度开关 ENABLE_TRAJECTORY_WATCHER=true)
   ├─ Phase 1: 旁路观测，对比 watcher 判定 vs 文件轮询判定
   ├─ Phase 2: watcher 主判，轮询作 fallback
   └─ Phase 3: 删除轮询代码

M1 SQLite 迁移
   ├─ Phase 1: 双写（meta.json + tasks.sqlite）
   ├─ Phase 2: 读 SQLite，meta.json 仅作产物归档
   └─ Phase 3: meta.json 字段精简（只保留 task 元信息）
```

---

## 6. 优势盘点（避免"全盘否定"）

虽然报告主体在指出问题，但 FAQ-V2 当前架构有几个值得保留的亮点：

| 优势 | 说明 |
|---|---|
| ✅ **职责边界清晰** | routes/services/middleware 三层分明，没有过度抽象 |
| ✅ **Docker 自包含** | 单容器封装 OpenClaw + FAQ 应用，部署简单 |
| ✅ **运维脚本健壮** | upgrade/rollback/verify 三件套（共 845 行 + 多文档），灰度与回滚可控 |
| ✅ **测试覆盖广** | 110 测试覆盖 fileManager、openclawRunner、queueManager、tasks、upload，本会话改造后仍 93/95 通过 |
| ✅ **配置安全意识** | `.env.v2` 隔离、宿主机配置严禁修改、备份机制完整 |
| ✅ **文档密度高** | runbook、risk-assessment、audit、plan、test-reports 覆盖完整 |
| ✅ **本会话 C 方案落地** | ollama provider + memorySearch + extra_hosts 接入完成，doctor 通过 |

**评级**：当前架构在"原型 → MVP"阶段是合格的，但要走向"生产级 SaaS"还需 §4 中长期规划的逐步演进。

---

## 7. 行动看板（给下一位 agent）

```
P0 (本周)
├─ [S5] commit 未提交改动 + 镜像 r6 重建 + 远程部署
├─ [S3] thinking low + 加 fallbacks → 端到端测 task-20260613-001
└─ [S2] 拆 SKILL.md，验证 length 截断是否消除

P1 (下两周)
├─ [S1] trajectory watcher 实现并灰度
├─ [S4] 修 7 个历史遗留测试用例
└─ 清理 tasks/ 目录污染（agent.md §2.2）

P2 (下个月)
├─ [M1] 任务状态搬 SQLite
├─ [M2] 配置统一入口
└─ [M5] Vitest 迁移 spike

P3 (长期)
├─ [L1] @openclaw/agent-core 内嵌 spike
└─ [L2] FAQ-V2 plugin 化评估
```

---

## 附录 A：参考资料

- [openclaw/openclaw 主仓 README](https://github.com/openclaw/openclaw)
- [OpenClaw AGENTS.md（架构原则）](https://github.com/openclaw/openclaw/blob/main/AGENTS.md)
- [OpenClaw agent runtime architecture](https://github.com/openclaw/openclaw/blob/main/docs/agent-runtime-architecture.md)
- [OpenClaw agent runtime workflow](https://github.com/openclaw/openclaw/blob/main/docs/openclaw-agent-runtime.md)
- [OpenClaw DeepWiki](https://deepwiki.com/openclaw/openclaw)
- 本仓库交接文档 [agent.md](file:///Users/frankyang-mp2/Desktop/work/dev_proj/faq-analysis-platform/faq-analysis-platform/agent.md)

## 附录 B：术语对照表

| FAQ-V2 术语 | OpenClaw 术语 | 备注 |
|---|---|---|
| Agent 触发 | Agent attempt | OpenClaw 把单次 LLM 对话叫 attempt |
| 任务 (task) | Session | OpenClaw 的 session 比 task 粒度细，可多 attempt |
| meta.json | sessions.json + state.sqlite | OpenClaw 用 SQLite |
| checkOutput 完成判定 | resolveAttemptTrajectoryTerminal | OpenClaw 决策表 |
| openclawRunner | embedded-agent-runner | OpenClaw 进程内 runner |
| skill (`SKILL.md`) | skill manifest entry | OpenClaw 通过 package.openclaw.skills 声明 |
| 三件套产物 | tool 写文件 | OpenClaw 把文件写当作 tool 调用结果 |

---

**End of Architecture Review**
