# FAQ-V2 项目交接文档（Agent Handover）

> **文档版本**: 2026-06-13
> **上一位 Agent**: Trae 助手
> **下一位 Agent**: 接手者请先完整阅读本文档，再动手任何修改
> **核心约束**: ⚠️ **绝不修改宿主机 `/root/.openclaw/openclaw.json` 等任何宿主机原生 OpenClaw 配置**；只允许改 v2 自身配置（`/usrdata/faq-v2/...`）

---

## 0. 快速索引

| 你想做什么 | 直接看哪一节 |
|---|---|
| 了解项目背景与架构 | [§1 项目现状概述](#1-项目现状概述) |
| 知道当前哪里坏了 | [§2 问题清单](#2-问题清单) |
| 看排查思路与已尝试方案 | [§3 问题分析过程](#3-问题分析过程) |
| 接手后从哪里继续干 | [§4 待完成任务](#4-待完成任务) |
| 执行环境/SSH/路径速查 | [§5 环境速查表](#5-环境速查表) |
| 文件改动记录 | [§6 修改清单与提交建议](#6-修改清单与提交建议) |

---

## 1. 项目现状概述

### 1.1 项目目标

FAQ-V2 是一个**统一容器化的 FAQ 文档分析平台**：用户上传"原始文档 + FAQ 文档"，平台调度 OpenClaw Agent（搭载火山引擎 minimax-m3 模型）对 FAQ 进行结构化打分与改写，输出三件产物：

- `revised-faq.md`（修订版 FAQ）
- `analysis-report.md`（分析报告）
- `score-summary.json`（评分摘要 JSON）

**与"V1 旧方案"的区别**：FAQ 应用 + OpenClaw Agent **同一容器**部署，不再依赖宿主机的 OpenClaw 实例；通过 docker bind mount 持久化数据。

### 1.2 技术架构

```
┌────────────────────────── 宿主机 (115.191.54.21) ──────────────────────────┐
│                                                                            │
│  ┌─ ollama-server (app-network 172.18) ────┐                               │
│  │   bge-m3 / 0.0.0.0:11434                │                               │
│  └─────────────────────────────────────────┘                               │
│                ▲                                                           │
│                │ host.docker.internal:11434/v1 (host-gateway)              │
│                │                                                           │
│  ┌─ FAQ-V2 容器 (faq-v2-net 172.21) ────────────────────────────────┐       │
│  │   image: faq-v2-openclaw:2026.06.12-r5                           │       │
│  │                                                                  │       │
│  │   ┌─ FAQ 应用 (Node.js Express) ─┐                               │       │
│  │   │  :3000  /api/upload          │                               │       │
│  │   │         /api/trigger/:id     │                               │       │
│  │   │         /api/tasks/:id       │                               │       │
│  │   └──────────┬───────────────────┘                               │       │
│  │              │ openclaw agent (CLI exec)                         │       │
│  │              ▼                                                   │       │
│  │   ┌─ OpenClaw Agent (2026.6.5) ─┐                                │       │
│  │   │  /opt/openclaw/dist          │                               │       │
│  │   │  workspace: /home/node/.openclaw/workspace                   │       │
│  │   │  workspace/tasks → /app/data/tasks (symlink)                 │       │
│  │   └──────────────────────────────┘                               │       │
│  │                                                                  │       │
│  │   挂载：                                                         │       │
│  │   ├─ openclaw-data → /home/node/.openclaw                        │       │
│  │   ├─ tasks         → /app/data/tasks (-> /usrdata/faq-v2/tasks)  │       │
│  │   └─ data/config   → /app/data/config (agents.json, defaults)    │       │
│  └──────────────────────────────────────────────────────────────────┘       │
│                                                                            │
└────────────────────────────────────────────────────────────────────────────┘
```

### 1.3 关键依赖与版本

| 组件 | 版本/规格 | 备注 |
|---|---|---|
| 镜像 | `faq-v2-openclaw:2026.06.12-r5` | 多阶段构建，包含 OpenClaw 与 FAQ 应用 |
| Node.js | (镜像内) 容器基础 | Express 服务 |
| OpenClaw | 2026.6.5 | `/opt/openclaw/dist/*.js` |
| 模型 | `volcengine-agent-plan/minimax-m3` | reasoning=true, contextWindow=512000, maxTokens=65536 |
| API 风格 | `openai-completions` | 通过 `reasoning_effort` 字段传 thinking 等级 |
| Embedding | ollama `bge-m3` | 容器通过 `host.docker.internal:11434/v1` 接入 |
| Docker network | `faq-v2-net` (172.21.0.0/16) | 与 ollama 所在 `app-network` 隔离，靠 host-gateway 通 |
| Compose 文件 | 远程 `/usrdata/faq-v2/docker-compose.v2.yml` | 本地仓库已同步 |

### 1.4 已完成工作（按时间线）

✅ **基础设施**
- Dockerfile.v2 多阶段构建（`HEARTBEAT.md` 用 `COPY --from=openclaw-deps`、`node_modules/.bin/openclaw` symlink）
- 镜像演进：r2 → r3 → r4 → **r5（当前线上）**
- entrypoint.sh：原子化创建 `workspace/tasks → /app/data/tasks` symlink（step 2.4）
- entrypoint.sh：持久化 `gateway.controlUi.allowedOrigins`，解决 SSH 隧道下 WebSocket origin 4008 错误（step 2.5）

✅ **应用层 Bug 修复**
- 同名 FAQ 文件无法重新触发分析：`handleFileSelect` 末尾清空 `event.target.value`
- `maxPollMs` const 块级作用域 → 提升到外层 `let`
- `checkOutput` 严格校验三件套（`revised-faq.md / analysis-report.md / score-summary.json`），新增 `complete/missing/outputPartial` 字段，避免老 `test.md` 残留误判 completed
- 重启恢复路径用 `complete` 严格判定，部分产物视为失败

✅ **运维脚本套件**
- `scripts/lib/common.sh` (154 行) + `scripts/lib/docker-helpers.sh` (224 行)
- `scripts/faq-v2-verify.sh` (405 行，9 维度 37 项检查)
- `scripts/faq-v2-upgrade.sh` (280 行，6 阶段升级)
- `scripts/faq-v2-rollback.sh` (160 行回滚)
- 文档：`docs/runbook/upgrade-rollback-guide.md`、`docs/risk-assessment/upgrade-scripts-risks.md`

✅ **OpenClaw 配置 C 方案落地（本次会话）**
- v2 `openclaw.json` 加 `models.providers.ollama` 块（baseUrl 用 `host.docker.internal:11434/v1`）
- v2 `openclaw.json` 加 `agents.defaults.memorySearch`（hybrid 检索：vector 0.7 / text 0.3 + MMR + 时间衰减 30 天）
- v2 `openclaw.json` 加 `plugins.allow: [..., ollama]`、`plugins.entries.ollama.enabled: true`
- `docker-compose.v2.yml` 加 `extra_hosts: host.docker.internal:host-gateway`
- `agents.json` 的 `thinking` 由 `high → medium`
- `openclaw doctor` 显示 `Plugins Loaded: 3`，memorySearch 调用通畅

✅ **测试同步**
- `tests/unit/fileManager.test.js` 重构 4 case，新增 `complete:true` 用例
- `tests/unit/openclawRunner.test.js` 加 `writeCompleteOutput` helper，8 处 fixture 改写三件套
- 测试基线：**2 failed / 93 passed**（2 个失败均为历史遗留，与本次改动无关；详见 §2.5）

---

## 2. 问题清单

### 2.1 【P0 / 未解决】minimax-m3 通过 SKILL.md 触发时 `stopReason=length`

- **描述**: 通过 FAQ-V2 `/api/trigger/:taskId` 触发的任务，OpenClaw session 在第 3 个 assistant turn 就被 `stopReason="length"` 截断，`assistantTexts: []`，`terminalError: non_deliverable_terminal_turn`，session 仅 7 个 events 就结束（约 60-90 秒）。
- **复现步骤**:
  1. SSH 到宿主机：`ssh root@115.191.54.21`
  2. 触发任务：`curl -X POST http://127.0.0.1:33991/api/trigger/task-20260613-001 -H "X-API-Key: faq-v2-2026-secure-key" -d '{}'`
  3. 等 90 秒，看 trajectory：`/usrdata/faq-v2/openclaw-data/agents/faq-analysis-v2/sessions/<sessionId>.trajectory.jsonl`
  4. 用 jq 看 `select(.type=="model.completed")`，会发现第 3 turn 只有 thinking 而没有 text/toolCall
- **对照实验**: `docker exec FAQ-V2 timeout 180 openclaw agent --message '请读取 task-XXX/original.md 写一个 test.md，完成后回复 DONE'` **能跑通**，agent 写出 test.md 并回复 DONE
- **影响范围**:
  - **彻底阻塞业务**：所有走 SKILL.md 触发的 FAQ 分析任务都失败
  - 用户只能拿到不完整产物（甚至空 output 目录）
- **当前止损**: `checkOutput` 已严格判定，**不再误标 completed**，前端会展示 `outputPartial: true / outputMissing: [...]` 状态

### 2.2 【P1】tasks 目录被 workspace 文件污染

- **描述**: `/usrdata/faq-v2/tasks/` 目录下混有 `AGENTS.md / SOUL.md / HEARTBEAT.md` 等历史 workspace 残留文件，与 `task-20260613-XXX` 任务目录混在一起
- **影响范围**: 不影响业务功能，但会让运维人员误以为这些是任务；前端 `listTasks` 已对非 `task-` 前缀做过滤，所以前端不可见
- **复现**: `ls /usrdata/faq-v2/tasks/`

### 2.3 【P2】FAQ-V2 误判 completed 已修复但需端到端验证

- **描述**: 历史 bug：`fileManager.checkOutput` 仅校验 `*.md` 文件数 > 0，导致历史 CLI 测试残留的 `test.md` 让任务被误判 completed
- **修复**: 见 [§6 修改清单](#6-修改清单与提交建议) 中 `src/services/fileManager.js`、`src/services/openclawRunner.js`、`src/server.js`、`src/routes/tasks.js`
- **状态**: 单测已绿，**未在远程容器实证**——下一位 agent 接手后须重建镜像并验证

### 2.4 【P3】tests/integration/tasks.test.js 中 5 个用例失败（历史遗留）

- **描述**: 这 5 个测试期望 `GET /api/tasks/:id` 自动判超时为 failed、自动判 output 存在为 completed、自动返回 scoreSummary 字段；但 commit `d55acc3` 主动删除了这些自动判定（注释明写"任务状态变更完全由用户决策"），删功能时**忘记同步删测试**
- **失败用例**:
  - `Tasks Integration › Timeout detection › marks timed-out analyzing tasks as failed`
  - `Tasks Integration › Timeout detection › detects output during analyzing and marks completed`
  - `Tasks Integration › Timeout detection › list endpoint also detects timeout`
  - `Tasks Integration › Score summary › returns score summary when available`
  - `Tasks Integration › Score summary › handles invalid score summary gracefully`
- **影响范围**: 不影响业务，但 CI 会一直红
- **处理建议**: 删除这 5 个测试，或重新引入对应功能（需产品决策）

### 2.5 【P3】tests/unit/openclawRunner.test.js 中 2 个用例失败（历史遗留）

- **失败用例 1**: `nudge messages escalate correctly by count` —— 断言函数源码包含 `'检查所有子任务'` 字面量，但当前函数实际写的是 `'请检查当前分析进度'`
- **失败用例 2**: `triggers nudge when completion signal detected but no output` —— Jest 15s 超时，因为 nudge 触发逻辑已被去掉，case 改走完整轮询路径
- **影响范围**: 不影响业务
- **处理建议**: 更新测试断言字符串、或对 nudge 测试加 `jest.useFakeTimers()`

### 2.6 【P4】OpenClaw doctor 残留警告（来自上一轮会话）

| 警告 | 状态 |
|---|---|
| memorySearch openai fallback warning | ✅ 本会话 C 方案已解决 |
| origin-mismatch 4008 | ✅ entrypoint.sh step 2.5 已解决 |
| HEARTBEAT.md 缺失 | ✅ Dockerfile 已 COPY |
| **P3 doctor 重写** | ⏳ 未处理 |
| **P4 secrets 明文** | ⏳ 未处理（API key 仍以明文存于 openclaw.json） |
| **P6 sessions 状态** | ⏳ 未处理 |
| **P7 agent IDENTITY/SOUL 模板** | ⏳ 未处理 |
| **P8 plugins.allow 冲突** | ⏳ 未处理（已加 ollama 但未做对账） |

---

## 3. 问题分析过程

### 3.1 排查方法学（推荐沿用）

1. **永远先只读对比**：宿主机能跑通的实例是 ground truth。先用 `scp` 把 `/root/.openclaw/openclaw.json` 拉到本地 `/tmp/faq-v2-compare/host-openclaw.json`，再 `jq` 对比顶层 keys。
2. **看 trajectory.jsonl 而不是看 stdout**：OpenClaw 的真相只在 `*.trajectory.jsonl` 里，stdout 是被截断/包装过的。
3. **对照 `dist/*.js` 源码**：OpenClaw 是 minified ESM 但变量名和字符串还在；`grep` 关键字符串如 `non_deliverable_terminal_turn / thinkingLevel / adjustMaxTokensForThinking` 直接定位逻辑。
4. **简化 prompt 实验**：用 `docker exec FAQ-V2 timeout 180 openclaw agent --message '...短指令...'` 直接调，绕开 SKILL.md，定位 prompt 复杂度的影响。
5. **绝不动宿主机配置**：所有改动只能落到 v2 自己的 namespace。

### 3.2 minimax-m3 length 截断的完整推理链（已锁定根因）

#### 关键源码定位

**[`/opt/openclaw/dist/selection-But6hGR0.js#L7424-L7445`](file:///opt/openclaw/dist/selection-But6hGR0.js)** 中的决策表：

```javascript
function resolveAttemptTrajectoryTerminal(params) {
  if (params.promptError) return { status: "error" };
  if (params.aborted && params.externalAbort || params.timedOut) return { status: "interrupted" };
  const hasExplicitTerminalDelivery = ...; // messaging tool / spawn / async / heartbeat
  // ① toolUse 但没有交付证据 → 报错
  if (params.lastAssistantStopReason === "toolUse" && !hasExplicitTerminalDelivery)
    return { status: "error", terminalError: "non_deliverable_terminal_turn" };
  // ② 有 text 或交付证据 → 成功
  if (hasExplicitTerminalDelivery || hasNonEmptyAssistantText(params.assistantTexts) || ...)
    return { status: "success" };
  // ③ 兜底：全空 → 报错（v2 的失败 session 落到这里）
  return { status: "error", terminalError: "non_deliverable_terminal_turn" };
}
```

**[`/opt/openclaw/dist/sanitize-unicode-Cy46UFkR.js#L76-L93`](file:///opt/openclaw/dist/sanitize-unicode-Cy46UFkR.js)** 中的 thinking budget 表（**仅对 anthropic-messages API 生效**）：

```
minimal: 1024 / low: 2048 / medium: 8192 / high: 16384 / max: 32768
```

由于 v2 的 minimax-m3 使用 `api: openai-completions`，OpenClaw 只把 `reasoning_effort: high|medium|low` 透传给火山引擎，**没有 budget_tokens 的精细控制权**。

#### 失败 session 还原（task-20260613-001 / session 1c3d4bcc）

| Turn | role | stopReason | thinking | text | toolCall |
|---|---|---|---|---|---|
| 1 | user | — | — | "/skill faq-analysis ..." | — |
| 2 | assistant | toolUse | 96 字符 | ❌ | read SKILL.md + ls task-dir |
| 3 (toolResult) | — | — | — | — | SKILL.md (8687B) + 目录列表返回 |
| 4 | assistant | toolUse | 517 字符 | ❌ | read original.md + read faq.md + ls images+meta |
| 5 (toolResult) | — | — | — | — | original.md + faq.md + meta.json 返回 |
| **6** | **assistant** | **`length`** | **4400+ 字符（已把 Q1-Q6 全部分析完，结论"都是2分"）** | **❌ 空** | **❌ 空** |
|  → 落到 `resolveAttemptTrajectoryTerminal` 兜底分支 → `non_deliverable_terminal_turn` |

#### 对照：宿主机能跑通的原因

宿主机老 faq-analysis session（`1a12eaee`）也曾撞 `length`，但**之前已经有过 291 字符的 text 输出** → `hasNonEmptyAssistantText` 为 true → 走 success。

#### 已尝试方案与效果

| 方案 | 实施 | 效果 |
|---|---|---|
| ❌ workspace symlink | 已落地（entrypoint step 2.4） | 解决了 read 失败，但 length 依旧 |
| ❌ thinking high→medium | 已落地（agents.json） | thinking 字符 613→388（-37%），仍 length |
| ✅ memorySearch hybrid | 已落地（C 方案） | 接入了 ollama bge-m3，doctor 通过；但**与 length 无直接关系** |
| ⏳ thinking medium→low | 未实施 | 待下一位 agent 试 |
| ⏳ agent fallbacks (doubao-pro/kimi/deepseek) | 未实施 | 待下一位 agent 试 |
| ⏳ 简化 SKILL.md (8687B) | 未实施 | 待下一位 agent 试 |

### 3.3 ollama 网络拓扑探索过程

- ollama-server 在 `app-network` (172.18.0.0/16)
- FAQ-V2 在 `faq-v2-net` (172.21.0.0/16)
- 两网隔离 → 直接 docker network connect 会污染拓扑
- **解法**：用 Docker 官方 `host-gateway` 机制，让容器通过宿主机网关 IP（`172.17.0.1`）回环访问 ollama 监听的 `0.0.0.0:11434`
- 验证：`curl http://host.docker.internal:11434/v1/embeddings -d '{"model":"bge-m3","input":"hello"}'` 返回 1024 维向量 ✅

### 3.4 配置对比的关键差异（宿主机 24710B vs v2 10038B）

| 维度 | 宿主机 | V2 容器 | 是否问题点 |
|---|---|---|---|
| volcengine baseUrl | `https://ark.cn-beijing.volces.com/api/plan/v3` | 同 | ❌ |
| minimax-m3 maxTokens | 65536 | 同 | ❌ |
| **agents[faq-analysis-v2].model** | `{primary, fallbacks: [doubao-pro, kimi, deepseek]}` | 单字符串无 fallbacks | ✅ 关键差异 |
| **agents[faq-analysis-v2].thinkingDefault** | `medium` | agents.json 配的 `medium`（已从 high 改回） | 已对齐 |
| **agents.defaults.memorySearch** | provider:ollama+bge-m3+hybrid | 本会话已对齐 | ✅ 已修 |
| plugins.slots.contextEngine | `openviking` | `legacy` | ⚠️ 业务无关，不动 |

---

## 4. 待完成任务

### 4.1 【P0】解决 length 截断真正业务跑通

> ⚠️ 这是阻塞性任务，必须最先做。

**技术要求**:
- 不修改宿主机任何 OpenClaw 配置
- 修改范围限定 `/usrdata/faq-v2/data/config/agents.json` 与 `/usrdata/faq-v2/openclaw-data/openclaw.json`
- 每次改动都先 `cp openclaw.json openclaw.json.bak.$(date +%Y%m%d-%H%M%S)`

**建议尝试顺序**:
1. **降 thinking 到 `low`**（最快验证，零代码改动）：`jq '.agents[0].thinking = "low"' agents.json`，触发任务回归
2. **加模型 fallbacks**（参考宿主机方式）：把 `agents.list[0].model` 改为对象结构 `{primary, fallbacks}`；需要先确认 v2 容器内能调通 doubao-pro 的 endpoint
3. **简化 SKILL.md**：当前 `skills/faq-analysis/SKILL.md` 8687 字节，去掉"重要提醒"等冗余段落，让 prompt 输入压缩
4. **方案 D（兜底）**：让 SKILL.md 强制要求"先输出一句 ACK 文本，再开始 thinking"，避免触发 `assistantTexts: []` 兜底分支

**预期成果**: `task-20260613-001` 通过 `/api/trigger` 触发后，能产出完整三件套，trajectory 末尾 `session.ended.status === "success"`

### 4.2 【P0】部署本地未提交代码到远程容器

> 当前所有 checkOutput 修复都还在本地，**远程容器还在跑 r5 旧代码**

**技术要求**:
- 需要重建镜像（因为修改了 `src/services/*.js`，这些文件 COPY 进镜像）
- 镜像 tag 建议 `2026.06.13-r6`
- **绝不能** `docker cp` 到运行容器再期望 `compose up --force-recreate` 后保留——上一轮会话已经踩过这个坑

**步骤**:
```bash
# 本地（macOS）
cd /Users/frankyang-mp2/Desktop/work/dev_proj/faq-analysis-platform/faq-analysis-platform
git diff --stat   # 先确认所有改动
# 把镜像 tag 提到 r6
sed -i.bak 's/2026.06.12-r5/2026.06.13-r6/' docker-compose.v2.yml

# 远程构建并重启
ssh root@115.191.54.21
cd /usrdata/faq-v2
# scp/rsync 同步本地代码到 /usrdata/faq-v2 后
docker buildx build -f Dockerfile.v2 -t faq-v2-openclaw:2026.06.13-r6 . --load
docker compose -f docker-compose.v2.yml up -d
docker logs FAQ-V2 -f
```

**验证脚本**: 复用 `scripts/faq-v2-verify.sh`

### 4.3 【P1】端到端业务验证

完成 P0 后，使用现有测试文件：
- `test-files/original.md`（1010 字节，产品介绍）
- `test-files/faq.md`（446 字节，故意含糊的 FAQ）

**验证清单**:
- [ ] 上传成功
- [ ] 重复上传同名 FAQ 文件能再次触发分析（曾经的 file input bug 不复现）
- [ ] 触发后 5-15 分钟内 `/api/tasks/:id` 返回 `outputReady: true`
- [ ] 三件套全在：`revised-faq.md / analysis-report.md / score-summary.json`
- [ ] `score-summary.json` 内容合理（非空、字段齐全）
- [ ] `analysis-report.md` 包含 Q1-Q6 评分
- [ ] 容器无 OOM、无重启

### 4.4 【P2】提交 git commit

**未提交清单（见 §6）**：
```
modified:   docker-compose.v2.yml
modified:   docker/entrypoint.sh
modified:   public/js/app.js
modified:   src/routes/tasks.js
modified:   src/server.js
modified:   src/services/fileManager.js
modified:   src/services/openclawRunner.js
modified:   tests/unit/fileManager.test.js
modified:   tests/unit/openclawRunner.test.js
```

**建议拆成 3-4 个 commit**：
1. `feat(workspace): symlink + origin allowlist 持久化（entrypoint 强化）`
2. `fix(ui): 同名文件无法触发 change + maxPollMs 作用域修复`
3. `feat(checkOutput): 严格三件套校验，新增 complete/missing/outputPartial 字段`
4. `feat(openclaw): C 方案 ollama + memorySearch hybrid 接入`

### 4.5 【P3】清理 tasks 目录污染

```bash
ssh root@115.191.54.21 'cd /usrdata/faq-v2/tasks && \
  for f in AGENTS.md SOUL.md HEARTBEAT.md README.md IDENTITY.md; do \
    [ -f "$f" ] && mv "$f" "$f.archive-$(date +%Y%m%d)"; done; \
  ls'
```

### 4.6 【P3】修历史遗留测试

详见 §2.4 与 §2.5。优先级低，但建议清理掉 CI 红色噪音。

### 4.7 【P4】OpenClaw doctor 残留警告

P3-P8 共 5 项（详见 §2.6 表格）。每一项都需要先了解 OpenClaw 设计意图再动手，建议作为日常运维渐进消化，不阻塞 P0/P1。

---

## 5. 环境速查表

### 5.1 SSH 与远程路径

```bash
# 唯一登录方式
ssh root@115.191.54.21

# 关键远程路径
/usrdata/faq-v2/                              # FAQ-V2 部署根目录
├── docker-compose.v2.yml                     # 编排配置
├── .env.v2                                   # FAQ_V2_API_KEY=faq-v2-2026-secure-key
├── openclaw-data/                            # 容器内 /home/node/.openclaw
│   ├── openclaw.json                         # ⚠️ 本会话改动目标，不要碰宿主机的 /root/.openclaw/openclaw.json
│   ├── openclaw.json.bak.20260613-21*        # 备份
│   ├── agents/faq-analysis-v2/sessions/*.trajectory.jsonl   # 真相日志
│   └── agents/faq-analysis-v2/agent/SKILL.md (8687B)
├── data/config/
│   ├── agents.json                           # thinking 当前 medium
│   └── agents.json.bak.20260613-21*
└── tasks/
    ├── task-20260613-001/                    # 业务 task
    │   ├── original.md / faq.md / images/
    │   ├── meta.json
    │   └── output/                           # 三件套预期产出位置
    └── (污染) AGENTS.md / SOUL.md / HEARTBEAT.md  # 待清理

# 永远不要修改的宿主机文件
/root/.openclaw/openclaw.json                 # ⚠️ 宿主机原生 OpenClaw，能跑通的对照组
/root/.openclaw/agents/faq-analysis/sessions/ # ⚠️ 仅可只读对比
```

### 5.2 容器与端口

```bash
docker ps --filter name=FAQ-V2
# Container: FAQ-V2 (image: faq-v2-openclaw:2026.06.12-r5)
# 宿主机端口映射:
#   :33991 → :3000  (FAQ 应用 HTTP)
#   :33980 → :8080  (OpenClaw control UI)
```

### 5.3 常用诊断命令

```bash
# 看 trajectory 最新一条 session
ssh root@115.191.54.21 '
  LF=$(ls -t /usrdata/faq-v2/openclaw-data/agents/faq-analysis-v2/sessions/*.trajectory.jsonl | head -1)
  echo "Latest: $LF"
  jq -c "select(.type==\"model.completed\") | {seq, terminalError: .data.terminalError, stopReasons: [.data.messagesSnapshot[]|select(.role==\"assistant\")|.stopReason]}" "$LF"
'

# 触发任务（API key 来自 .env.v2）
curl -X POST http://127.0.0.1:33991/api/trigger/task-20260613-001 \
     -H "X-API-Key: faq-v2-2026-secure-key" -d '{}'

# 查任务状态
curl http://127.0.0.1:33991/api/tasks/task-20260613-001 \
     -H "X-API-Key: faq-v2-2026-secure-key" | jq

# OpenClaw 自检
docker exec FAQ-V2 timeout 60 openclaw doctor

# memorySearch 验证
docker exec FAQ-V2 timeout 60 openclaw memory search --query "test"
# 预期：No matches（库空但 embedding 通了）
```

### 5.4 本地仓库

```
/Users/frankyang-mp2/Desktop/work/dev_proj/faq-analysis-platform/faq-analysis-platform/

src/services/fileManager.js        # checkOutput 严格三件套（已改）
src/services/openclawRunner.js     # waitForOutput + 主流程用 complete（已改）
src/server.js                      # 重启恢复严格判定（已改）
src/routes/tasks.js                # outputReady=complete + outputPartial（已改）
public/js/app.js                   # file input change 修复（已改）
docker-compose.v2.yml              # tag r5 + extra_hosts（已改）
docker/entrypoint.sh               # step 2.4 symlink + step 2.5 origin（已改）

tests/unit/fileManager.test.js     # checkOutput 新行为（已改）
tests/unit/openclawRunner.test.js  # writeCompleteOutput helper（已改）

skills/faq-analysis/SKILL.md       # ⚠️ 8687B 复杂指令，疑似 length 截断帮凶之一

scripts/lib/common.sh
scripts/lib/docker-helpers.sh
scripts/faq-v2-verify.sh           # 9 维度 37 项检查
scripts/faq-v2-upgrade.sh
scripts/faq-v2-rollback.sh
docs/runbook/upgrade-rollback-guide.md
docs/risk-assessment/upgrade-scripts-risks.md
docs/audit/2026-06-12-openclaw-config-audit.md
docs/plans/2026-06-13-faq-v2-upgrade-scripts.md
docs/test-reports/faq-v2-scripts-test-2026-06-13.md
```

---

## 6. 修改清单与提交建议

### 6.1 未提交修改（共 9 个文件）

| 文件 | 类别 | 关键改动 |
|---|---|---|
| `docker-compose.v2.yml` | 部署 | image tag `r4 → r5`；`extra_hosts: host.docker.internal:host-gateway` |
| `docker/entrypoint.sh` | 部署 | step 2.4 workspace/tasks symlink；step 2.5 origin allowedOrigins 持久化 |
| `public/js/app.js` | 前端 | `handleFileSelect` 末尾清空 input.value；`resetUploadForm` 清空 $refs |
| `src/services/fileManager.js` | 后端 | `checkOutput` 增加 `complete/missing` 字段，扫描范围扩到 `.md+.json` |
| `src/services/openclawRunner.js` | 后端 | `waitForOutput` 用 `complete` 判定；主流程 `maxPollMs` 提到外层 `let`；日志加 missing 提示 |
| `src/server.js` | 后端 | 重启恢复用 `complete` 严格判定，部分产物视为 failed |
| `src/routes/tasks.js` | 后端 | `outputReady = complete`；新增 `outputPartial / outputMissing` 给前端 |
| `tests/unit/fileManager.test.js` | 测试 | 重构 4 case 适配新行为；新增 `complete:true` 三件套全场景 |
| `tests/unit/openclawRunner.test.js` | 测试 | 加 `writeCompleteOutput` helper；8 处 fixture 改写三件套 |

### 6.2 提交建议（拆分为 4 个 commit）

```bash
# 1. 容器底层与边界修复
git add docker-compose.v2.yml docker/entrypoint.sh
git commit -m "feat(docker): r5 镜像 + workspace symlink + extra_hosts 接入 ollama

- image tag 升级到 2026.06.12-r5
- entrypoint.sh step 2.4 创建 workspace/tasks → /app/data/tasks symlink，
  解决 OpenClaw agent 只能在 workspace 内操作的边界限制
- entrypoint.sh step 2.5 持久化 gateway.controlUi.allowedOrigins，
  解决 SSH 隧道访问下 WebSocket origin 4008 错误
- compose 加 extra_hosts: host.docker.internal:host-gateway，
  让容器内可通过宿主机网关访问 ollama-server (11434)"

# 2. 前端 file input bug 修复
git add public/js/app.js
git commit -m "fix(ui): 同名文件再次选择无法触发 change 事件

handleFileSelect 处理完文件后清空 event.target.value，
resetUploadForm 也同步清空两个 \$refs，解决用户重新选择同一个 faq.md 时
无法启动新分析的问题"

# 3. checkOutput 严格三件套 + 测试同步
git add src/services/fileManager.js src/services/openclawRunner.js \
        src/server.js src/routes/tasks.js \
        tests/unit/fileManager.test.js tests/unit/openclawRunner.test.js
git commit -m "feat(checkOutput): 严格校验三件套（revised-faq.md / analysis-report.md / score-summary.json）

- fileManager.checkOutput 返回 {hasOutput, complete, files, missing}
  兼容旧调用方，新增 complete 字段做严格判定
- openclawRunner waitForOutput 用 complete 替代 hasOutput；
  顺手修复 maxPollMs const 块级作用域 bug（提升到外层 let）
- server.js 重启恢复路径：仅 complete=true 才标 completed，否则标 failed
- routes/tasks.js: outputReady=complete，新增 outputPartial/outputMissing
  给前端展示部分产物状态
- 测试同步：fileManager.test.js 重构 4 case 加新场景；
  openclawRunner.test.js 加 writeCompleteOutput helper，8 处 fixture 改写"
```

> **说明**：openclaw.json / agents.json 的改动落在远程宿主机，不在 git 仓库内，已通过 `.bak.20260613-21*` 备份保留回滚点。

---

## 7. 致下一位 Agent 的话

1. **请先回头读 §2.1 的 length 截断分析**——那是当前最大的拦路虎，C 方案虽然落地但不解决核心问题
2. **永远不要碰 `/root/.openclaw/openclaw.json`**——那是用来跑通对照组的金标准
3. **用 trajectory.jsonl 而不是 stdout 看真相**——OpenClaw 的所有决策都在那里
4. **每次配置改动前都先备份**——`cp <file> <file>.bak.$(date +%Y%m%d-%H%M%S)`
5. **业务侧改动尽量先在本地单测验证**——`npm test -- --testPathPatterns="..."`，避免远程容器反复重建
6. **发现新坑请追加到本文档 §2 末尾**，保持交接信息更新

---

**End of Handover**
