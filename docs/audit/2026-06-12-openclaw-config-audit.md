# OpenClaw 配置审计与容器化部署评估

> **审计日期**：2026-06-12
> **审计对象**：FAQ-V2 (Docker 容器) + 宿主机（115.191.54.21）OpenClaw 配置
> **审计人**：Trae Claude
> **状态**：已完成调研 / 待决策

---

## 目录

1. [背景与触发问题](#1-背景与触发问题)
2. [数据采集与证据链](#2-数据采集与证据链)
3. [问题分析](#3-问题分析)
4. [优化方案](#4-优化方案)
5. [实施步骤](#5-实施步骤)
6. [测试策略](#6-测试策略)
7. [评估结论](#7-评估结论)
8. [附录](#8-附录)

---

## 1. 背景与触发问题

### 1.1 触发事件

用户在 FAQ-V2 前端点击"获取 Agent 信息"时，弹窗显示：
- `Agent ID: faq-analysis-v2` ✓
- `任务状态: analyzing` ✓
- `会话状态: unknown` ❌
- `预计剩余: —` ❌
- `数据源: openclaw-cli`（表面成功，但解析不出数据）

通过 `openclaw UI`（在宿主机）确认 agent 实际仍在运行。**前端 UI 拿不到准确的 Agent 状态**。

### 1.2 初步假设

最初假设 OpenClaw 仅支持 `main` 一个 agent，因而 `faq-analysis-v2` 被静默忽略。

### 1.3 真实情况

用户在宿主机执行 `openclaw agents list` 显示完整 16+ 个 agent，含 `faq-analysis`、`faq-analysis-v2` 等。初步假设错误。

---

## 2. 数据采集与证据链

### 2.1 容器挂载结构（来自 `docker inspect FAQ-V2`）

| 挂载源（宿主机） | 挂载目标（容器） | 模式 | 内容 |
|---|---|---|---|
| `/usrdata/faq-v2/openclaw-config` | `/home/appuser/.openclaw` | rw | 24KB openclaw.json + 19 agents（**缺 faq-analysis-v2**） |
| `/root/.openclaw/skills` | `/root/.openclaw/skills` | ro | 完整 skills |
| `/root/.openclaw/agents` | `/root/.openclaw/agents` | rw | 完整 20 agents（含 faq-analysis-v2） |
| `/usrdata/faq-v2/tasks` | `/data/tasks` | rw | 任务数据 |
| `/usrdata/faq-v2/config` | `/app/config` | rw | FAQ-V2 应用配置 |
| `/usr/lib/node_modules/openclaw` | `/usr/lib/node_modules/openclaw` | ro | openclaw npm 包 |

### 2.2 三处 openclaw.json 对比

| 位置 | 字节 | 是否含 `faq-analysis-v2` | 用途 |
|---|---|---|---|
| 宿主机 `/root/.openclaw/openclaw.json` | 24,710 B | ✓ | OpenClaw 主配置（含 16+ agents） |
| 容器内 `/home/appuser/.openclaw/openclaw.json` | 24,576 B | ❌ | 旧版快照（缺 faq-analysis-v2） |
| 容器内 `/root/.openclaw/openclaw.json` | **不存在** | N/A | **未挂载** |

**结论**：三处配置完全不一致。

### 2.3 openclaw CLI 启动读取行为（关键证据）

在 FAQ-V2 容器内执行同一 CLI 命令，仅切换 `HOME` 变量：

#### A. `HOME=/root openclaw agents list`
```
Agents:
- main (default)
  Workspace: ~/.openclaw/workspace
  Agent dir: ~/.openclaw/agents/main/agent
  Routing rules: 0
```
**结果**：仅 main。**CLI 在 `~/.openclaw/openclaw.json` 不存在时退化行为不完整**。

#### B. `HOME=/home/appuser openclaw agents list`
```
Agents:
- main (default) (manager)
  Workspace: /root/.openclaw/workspace
  Agent dir: /root/.openclaw/agents/main/agent
  Model: volcengine-agent-plan/ark-code-latest
  Routing rules: 1
- feishu-yangfanzhuli
  ...
- feishu-zhengke
  ...
- faq-analysis
  ...
- feishu-wuxueru
  ...
```
**结果**：可见 16+ agents（含 `faq-analysis`），**但缺 `faq-analysis-v2`**（因为旧 openclaw.json 中未注册）。

#### C. 宿主机 `openclaw agents list`（用户提供的）
```
- main
- feishu-yangfanzhuli
- feishu-liuli
- feishu-zhengke
- feishu-cyc
- qiyefeishu-frankyang
- feishu-caohang
- feishu-liming
- feishu-jiongming
- feishu-hejing
- feishu-wuxueru
- feishu-aojia
- feishu-zengxiaoyao
- feishu-wangmengyin
- faq-analysis
- faq-analysis-v2   ← 宿主机有，容器内配置无
```

### 2.4 容器内 agents 目录对比

#### `/root/.openclaw/agents/`（挂载自宿主机，含 faq-analysis-v2）
```
codex, dall-e, faq-analysis, faq-analysis-v2,
feishu-aojia, feishu-caohang, feishu-cyc, feishu-hejing,
feishu-jiongming, feishu-liming, feishu-liuli, feishu-miaomiao,
feishu-wangmengyin, feishu-wuxueru, feishu-yangfanzhuli,
feishu-zengxiaoyao, feishu-zhengke, main,
qiyefeishu-frankyang, volcengine-ark-code-latest
```
**20 个 agent**

#### `/home/appuser/.openclaw/agents/`（挂载自 `/usrdata/faq-v2/openclaw-config`）
```
codex, dall-e, faq-analysis, feishu-aojia, feishu-caohang,
feishu-cyc, feishu-hejing, feishu-jiongming, feishu-liming,
feishu-liuli, feishu-miaomiao, feishu-wangmengyin,
feishu-wuxueru, feishu-yangfanzhuli, feishu-zengxiaoyao,
feishu-zhengke, main, qiyefeishu-frankyang,
volcengine-ark-code-latest
```
**19 个 agent**（缺 `faq-analysis-v2`）

---

## 3. 问题分析

### 3.1 问题分级

| 编号 | 级别 | 问题 | 后果 |
|---|---|---|---|
| P-1 | 🔴 严重 | `/root/.openclaw/openclaw.json` 未挂载 | 容器内 `HOME=/root` 模式 CLI 退化 |
| P-2 | 🔴 严重 | `/usrdata/faq-v2/openclaw-config` 是过期快照 | 容器内旧配置不含 `faq-analysis-v2` |
| P-3 | 🟡 中等 | 双 openclaw.json 源，配置漂移 | 修改后两边不同步 |
| P-4 | 🟡 中等 | 无版本控制 / 自动同步 | 部署后配置漂移无法追踪 |
| P-5 | 🟡 中等 | 无冲突解决策略 | 多端修改时无声覆盖 |
| P-6 | 🟢 低 | `~/.openclaw/state/openclaw.sqlite` 在容器内独立 | 容器重启会丢失部分状态 |

### 3.2 根因图

```
┌──────────────────────────────────────────────────────────┐
│ 宿主机 /root/.openclaw/                                    │
│   ├─ openclaw.json  (truth)  ← 完整 16+ agents           │
│   ├─ agents/  (含 faq-analysis-v2)                       │
│   └─ skills/                                               │
└──────────┬──────────────────────────────────────────────┘
           │ docker bind mount
           ▼
┌──────────────────────────────────────────────────────────┐
│ 容器 FAQ-V2                                                │
│   /root/.openclaw/                                        │
│     ├─ openclaw.json ← ❌ 不存在                          │
│     ├─ agents/  ← ✓ 挂载自宿主机 (含 faq-analysis-v2)    │
│     └─ skills/ ← ✓ 挂载自宿主机                          │
│   /home/appuser/.openclaw/                                │
│     ├─ openclaw.json ← ❌ 过期快照 (缺 faq-analysis-v2)   │
│     └─ agents/ ← ❌ 过期快照 (缺 faq-analysis-v2)         │
└──────────────────────────────────────────────────────────┘
                  ↓
      openclaw CLI 启动读取行为
                  ↓
┌──────────────────────────────────────────────────────────┐
│ HOME=/root (默认)                                          │
│   → 读 /root/.openclaw/openclaw.json                      │
│   → ❌ 文件不存在 → CLI 退化到扫描 agents 目录            │
│   → 仅识别 main（agent.id 推断逻辑）                      │
│                                                          │
│ HOME=/home/appuser                                        │
│   → 读 /home/appuser/.openclaw/openclaw.json              │
│   → ✓ 找到旧版 → 看到 16 个 agent（含 faq-analysis）     │
│   → ❌ 缺 faq-analysis-v2（配置漂移）                     │
│                                                          │
│ sessions list 行为                                        │
│   → HOME=/root 默认: 仅看到 main 的 36 个 session        │
│   → 无法获取 faq-analysis-v2 的 session                  │
└──────────────────────────────────────────────────────────┘
```

### 3.3 调用链影响

```javascript
// src/services/openclawRunner.js:67-72
async function nudgeAgent(taskId, agentConfig, message, sessionKey) {
  const args = [
    'agent',
    '--agent', agentConfig.id,        // = 'faq-analysis-v2' （平台逻辑 id）
    '--session-key', sessionKey || `faq:${taskId}:${Date.now()}`,
    '--model', agentConfig.model,     // = 'volcengine-agent-plan/deepseek-v4-pro'
    ...
  ];
}
```

实际执行：
1. openclaw CLI 以 `root` 身份启动
2. CLI 试图用 `faq-analysis-v2` 注册 session
3. `HOME=/root` 下 openclaw.json 不存在 → **session 存储路径错乱**
4. session 可能落到 `/root/.openclaw/agents/main/sessions/`（fall back 到 main）
5. 后续 sessions list `--agent faq-analysis-v2` 找不到，**前端查不到 Agent 状态**

### 3.4 业务影响

| 用户场景 | 现状 | 修复后期望 |
|---|---|---|
| "获取 Agent 信息" | `sessionState=unknown` | 准确返回 processing/idle/stalled |
| "催促 Agent" | 投递到错位置（main fallback） | 投递到正确 session |
| "放弃任务" | OK（仅平台层） | OK |
| "查看会话" | 看到的 session key 与 OpenClaw UI 不一致 | 一致 |

---

## 4. 优化方案

### 4.1 方案 A：单源真相挂载（强烈推荐 ⭐⭐⭐⭐⭐）

**核心思想**：把宿主机 `/root/.openclaw` 整个目录作为单一挂载源，宿主机和容器共享。

#### 4.1.1 docker-compose.v2.yml 修改

```yaml
# 移除分散挂载
# volumes:
#   - /usrdata/faq-v2/openclaw-config:/home/appuser/.openclaw:rw
#   - /root/.openclaw/skills:/root/.openclaw/skills:ro
#   - /root/.openclaw/agents:/root/.openclaw/agents:rw

# 改为统一挂载
volumes:
  - /root/.openclaw:/root/.openclaw:rw
```

#### 4.1.2 优点
- ✅ 配置永远一致（容器内 `HOME=/root` 直接命中宿主机 openclaw.json）
- ✅ session 共享（容器重启不会丢）
- ✅ 零代码修改
- ✅ 单一职责挂载（减少配置分散）

#### 4.1.3 缺点
- ❌ 暴露所有 agent 配置给容器（但容器只跑 FAQ 分析，无影响）
- ❌ 容器内可写（误操作可能影响宿主机）→ **建议改为 `:ro`**

#### 4.1.4 推荐配置

```yaml
volumes:
  - /root/.openclaw:/root/.openclaw:ro    # 整个配置只读挂载
  # 单独挂载 sessions 目录以便写入
  - /usrdata/faq-v2/openclaw-data:/root/.openclaw-sessions:rw
  # 或者更稳妥：保留容器独立的 sessions 目录
```

#### 4.1.5 进阶版：分离"配置"与"运行时数据"

```yaml
volumes:
  # 配置（只读，单一来源）
  - /root/.openclaw/openclaw.json:/root/.openclaw/openclaw.json:ro
  - /root/.openclaw/agents:/root/.openclaw/agents:ro
  - /root/.openclaw/skills:/root/.openclaw/skills:ro
  # 运行时数据（读写，独立 volume）
  - faq-v2-state:/root/.openclaw/state
  - faq-v2-sessions:/root/.openclaw/agents/main/sessions
```

这样：
- 配置从宿主机只读挂载 → 容器内可读不可改
- 运行时数据（sessions, state, sqlite）独立 → 容器重启可恢复

### 4.2 方案 B：配置同步 + 健康检查（折中方案 ⭐⭐⭐⭐）

**核心思想**：保留现有挂载，但增加：
1. 启动时从宿主机同步 openclaw.json
2. inotify 监听配置变化，自动同步
3. 容器健康检查，验证配置完整性

#### 4.2.1 实现

在 `Dockerfile.v2` 中加入同步脚本：

```bash
#!/bin/bash
# /usr/local/bin/sync-openclaw-config.sh

set -e

SRC=/host-root/.openclaw/openclaw.json   # 通过 bind mount 进来的宿主配置
DST=/home/appuser/.openclaw/openclaw.json

echo "[sync] Initial config sync from $SRC to $DST"
mkdir -p "$(dirname "$DST")"
cp -f "$SRC" "$DST"
echo "[sync] Initial sync done"

# 后台监控 + 同步
inotifywait -m -e modify -e create "$SRC" | \
  while read -r path action file; do
    echo "[sync] $file changed, re-syncing"
    cp -f "$SRC" "$DST"
  done &
```

`docker-compose.v2.yml`：

```yaml
volumes:
  # 宿主配置挂到 /host-root/（只读）
  - /root/.openclaw:/host-root/.openclaw:ro
  # 应用配置保留
  - /usrdata/faq-v2/openclaw-config:/home/appuser/.openclaw:rw
  # 启动时跑同步
command: ["/bin/bash", "-c", "/usr/local/bin/sync-openclaw-config.sh && npm start"]
```

#### 4.2.2 优点
- ✅ 改动小（保留现有挂载）
- ✅ 自愈（每次启动保证同步）

#### 4.2.3 缺点
- ❌ inotify 需要容器内安装（增加镜像体积）
- ❌ 同步有延迟（事件驱动非实时）
- ❌ 配置漂移在多容器场景下无法统一

### 4.3 方案 C：环境变量强制 + 后端适配（最小修复 ⭐⭐⭐）

**核心思想**：不改容器挂载，改后端代码：
1. 所有 openclaw 命令调用前加 `env: { HOME: '/home/appuser' }`
2. 在 `/usrdata/faq-v2/openclaw-config/openclaw.json` 中**手动维护** agent 列表
3. 维护流程：宿主机修改后 → 手动 scp 到 `/usrdata/faq-v2/openclaw-config/`

#### 4.3.1 实现

`src/services/openclawRunner.js`：

```javascript
const { execFile } = require('child_process');
const { promisify } = require('util');
const execFileAsync = promisify(execFile);

// 统一封装：所有 openclaw 调用都通过 helper
function openclawExec(args, options = {}) {
  return execFileAsync('openclaw', args, {
    encoding: 'utf-8',
    ...options,
    env: {
      ...process.env,
      HOME: '/home/appuser',  // 强制使用 appuser 配置目录
      ...(options.env || {})
    }
  });
}
```

#### 4.3.2 优点
- ✅ 不动容器/挂载
- ✅ 不需要重新构建镜像
- ✅ 重启 FAQ-V2 容器即可生效

#### 4.3.3 缺点
- ❌ **治标不治本**：仍需手动维护 `/usrdata/faq-v2/openclaw-config/openclaw.json`
- ❌ 未来新增 agent 时容易遗漏同步
- ❌ 不符合"软件工程最佳实践"（不解决根因）

### 4.4 方案对比

| 维度 | 方案 A 单源挂载 | 方案 B 同步 + 监控 | 方案 C 后端适配 |
|---|---|---|---|
| 改动范围 | docker-compose + 容器重建 | docker-compose + 镜像 + 启动脚本 | 后端代码 2-3 处 |
| 实施难度 | 🟢 中 | 🟡 较高 | 🟢 低 |
| 维护成本 | 🟢 零（自动一致） | 🟡 中（要监控 inotify） | 🔴 高（每次手动同步） |
| 配置漂移风险 | 🟢 零 | 🟡 中 | 🔴 高 |
| 容器重启影响 | 🟢 零 | 🟢 零 | 🟡 需重启后端 |
| 镜像大小影响 | 🟢 无 | 🟡 增大（inotify-tools） | 🟢 无 |
| 业务连续性 | 🔴 需重建容器 | 🔴 需重建容器 | 🟢 仅重启应用 |
| 长期可维护性 | 🟢 优 | 🟡 良 | 🔴 差 |
| 符合最佳实践 | ⭐⭐⭐⭐⭐ | ⭐⭐⭐⭐ | ⭐⭐ |

### 4.5 推荐方案：A + C 组合

**A 为主，C 为过渡**：
1. **立即（1 天内）**：实施方案 C（后端适配），恢复前端功能
2. **短期（1 周内）**：实施方案 A（单源挂载），彻底解决配置漂移

---

## 5. 实施步骤

### 5.1 方案 A 详细实施

#### Task 1：备份当前挂载配置

```bash
ssh root@115.191.54.21
cd /usrdata/faq-v2
cp docker-compose.v2.yml docker-compose.v2.yml.bak.$(date +%Y%m%d_%H%M%S)
```

#### Task 2：修改 docker-compose.v2.yml

```yaml
# 删除以下三行
# - /usrdata/faq-v2/openclaw-config:/home/appuser/.openclaw:rw
# - /root/.openclaw/skills:/root/.openclaw/skills:ro
# - /root/.openclaw/agents:/root/.openclaw/agents:rw

# 替换为
- /root/.openclaw:/root/.openclaw:ro
- faq-v2-openclaw-sessions:/root/.openclaw/agents/main/sessions
- faq-v2-openclaw-state:/root/.openclaw/state
```

#### Task 3：验证配置

```bash
cd /usrdata/faq-v2
docker compose -f docker-compose.v2.yml config > /tmp/compose-config.yml
# 检查无明显错误
docker compose -f docker-compose.v2.yml config --services
```

#### Task 4：执行切换（需停机维护窗口）

```bash
# 停止容器
docker stop FAQ-V2

# 备份容器内数据
docker run --rm -v faq-v2-openclaw-sessions:/from -v /tmp/backup:/to \
  alpine cp -a /from /to/sessions-backup-$(date +%Y%m%d)

# 启动新配置
cd /usrdata/faq-v2
docker compose -f docker-compose.v2.yml up -d

# 验证
docker exec FAQ-V2 bash -c "openclaw agents list" 2>&1 | head -20
```

#### Task 5：前端 API 同步修复（tasks.js + openclawRunner.js）

如果方案 A 实施后，前端 agent-info API 仍不准确，需要检查：
- `src/routes/tasks.js` 中 agent-info 端点是否正确使用 `--all-agents` + sessionKey 反查
- `src/services/openclawRunner.js` 中所有 `execFileAsync('openclaw', ...)` 是否使用 helper

### 5.2 方案 C 详细实施（过渡用）

#### Task 1：在 `src/services/openclawRunner.js` 添加 helper

```javascript
// 文件顶部 require 区域
const { execFile } = require('child_process');
const { promisify } = require('util');
const execFileAsync = promisify(execFile);

// 新增 helper
function openclawExec(args, options = {}) {
  return execFileAsync('openclaw', args, {
    encoding: 'utf-8',
    ...options,
    env: { ...process.env, HOME: '/home/appuser', ...(options.env || {}) }
  });
}
```

#### Task 2：替换所有 `execFileAsync('openclaw', ...)` 调用点

在 `openclawRunner.js` 中查找并替换为 `openclawExec(...)`。

#### Task 3：在 `src/routes/tasks.js` 中同样替换

agent-info API 和 session API 中的 openclaw 调用。

#### Task 4：同步宿主机配置到 `/usrdata/faq-v2/openclaw-config/`

```bash
ssh root@115.191.54.21
cp /root/.openclaw/openclaw.json /usrdata/faq-v2/openclaw-config/openclaw.json
chmod 644 /usrdata/faq-v2/openclaw-config/openclaw.json
```

#### Task 5：重启 FAQ-V2 容器

```bash
docker restart FAQ-V2
sleep 6
docker exec FAQ-V2 bash -c "HOME=/home/appuser openclaw agents list | grep faq-analysis-v2"
```

#### Task 6：验证

前端触发新任务，验证 `agent-info` API 返回正确的 `sessionState`。

---

## 6. 测试策略

### 6.1 单元测试（容器内命令级）

```bash
# Test 1: openclaw 启动读取正确
docker exec FAQ-V2 bash -c "HOME=/root openclaw agents list | grep -c faq-analysis-v2"
# 期望：A 方案后 = 1, C 方案后 = 0（因为 HOME=/root 模式无 openclaw.json）

# Test 2: session 列表能查到本任务
docker exec FAQ-V2 bash -c "openclaw sessions list --json --all-agents | grep -c faq:task-20260612-001"
# 期望：有任务运行时应 ≥ 1

# Test 3: agent-info API 正确返回
curl -H "X-API-Key: faq-v2-2026-secure-key" \
  http://115.191.54.21:33991/api/tasks/<TASK_ID>/agent-info
# 期望：matchedSession 不为 null，sessionState 为 processing
```

### 6.2 集成测试（端到端）

```bash
# Test E2E 1: 触发新任务 + 等待 30s + 查 agent-info
1. 前端上传文档 + 触发分析
2. 等 30s
3. 点"获取 Agent 信息"
4. 期望：sessionState=processing, model 显示正确

# Test E2E 2: 多任务并发
1. 同时触发 2 个任务
2. 等 60s
3. 点每个任务的"获取 Agent 信息"
4. 期望：每个任务独立返回自己的 session 状态

# Test E2E 3: 跨容器配置一致性
1. 在宿主机修改 openclaw.json（添加一个 agent）
2. 验证容器内能立即看到（方案 A）
3. 或等 5s 看到（方案 B inotify）
4. 或手动同步后看到（方案 C）
```

### 6.3 回归测试

```bash
# Test Reg 1: 旧任务（task-20260612-001）查询
- 期望：matchedSession 可能为 null（旧 session 已清理），但不报错
- 期望：其他字段（status, triggeredAt 等）正常返回

# Test Reg 2: nudge 功能
- 触发新任务后立即 nudge
- 期望：openclaw CLI 调用成功（exit 0）
- 期望：日志中能看到 "催促消息已发送"

# Test Reg 3: 任务完成路径
- 等待任务 output 文件生成
- 期望：系统不会自动标 completed（用户决策）
- 期望：用户点"获取 Agent 信息"看到 outputReady=true
```

### 6.4 健康检查（部署后持续监控）

```yaml
# docker-compose.v2.yml
healthcheck:
  test: ["CMD", "bash", "-c", "HOME=/home/appuser openclaw agents list | grep -q faq-analysis-v2 || exit 1"]
  interval: 60s
  timeout: 10s
  retries: 3
  start_period: 30s
```

或更精细：
```bash
# /usr/local/bin/healthcheck.sh
#!/bin/bash
set -e
AGENT_COUNT=$(HOME=/home/appuser openclaw agents list 2>/dev/null | grep -c '^- ')
if [ "$AGENT_COUNT" -lt 16 ]; then
  echo "UNHEALTHY: only $AGENT_COUNT agents visible"
  exit 1
fi
echo "HEALTHY: $AGENT_COUNT agents"
```

---

## 7. 评估结论

### 7.1 当前部署的架构评分

| 维度 | 评分 | 理由 |
|---|---|---|
| 功能性 | 🟢 4/5 | 核心功能可用，但 Agent 信息查询不可靠 |
| 可维护性 | 🔴 2/5 | 配置分散、无版本控制、漂移严重 |
| 可靠性 | 🟡 3/5 | session 数据可能丢失（清理）、状态查询不准 |
| 性能 | 🟢 4/5 | 单任务轮询 10s 可接受 |
| 安全性 | 🟢 4/5 | API key 隔离、容器边界清晰 |
| **总评** | **🟡 2.8/5** | 短期内功能 OK，长期有配置漂移风险 |

### 7.2 业务影响等级

- **P0（生产阻塞）**：无
- **P1（功能受限）**：agent-info 查询不准、session 路径错位
- **P2（体验问题）**：UI 显示 unknown，nudge 可能投递到错 session
- **P3（可接受）**：配置漂移不立即引发故障

### 7.3 投资回报

| 投入 | 收益 |
|---|---|
| 方案 C：2 小时实施 | 立即恢复 UI 功能（1 周内回归） |
| 方案 A：4 小时实施（含重建容器） | 永久解决配置漂移、减少运维负担 |
| 监控 + 健康检查：2 小时 | 提前发现配置问题 |

### 7.4 最终建议

**建议分两阶段实施**：

**阶段 1（即时，方案 C）**：
- 估计工作量：2-3 小时
- 实施风险：低（仅改后端 + 重启）
- 业务影响：UI 立即可用
- 备注：仅作为过渡

**阶段 2（短期 1 周内，方案 A）**：
- 估计工作量：4-6 小时（含文档、测试、监控）
- 实施风险：中（需重建容器、停机窗口 15-30 分钟）
- 业务影响：永久解决根因
- 备注：应作为正式技术债务清偿

**不接受方案 B**：引入 inotify 增加镜像复杂度和维护成本，与方案 A 相比无显著优势。

### 7.5 长期建议

1. **建立 OpenClaw 配置管理规范**：
   - 文档化所有 agent 配置变更流程
   - 配置变更必须经过 PR review
2. **引入配置即代码**：
   - 维护一个 `openclaw-config.json` 模板
   - 部署时由 Ansible/Terraform 注入
3. **添加配置校验**：
   - CI 中验证 `openclaw.json` 合法性
   - 启动时验证 `faq-analysis-v2` 必需字段
4. **监控告警**：
   - 容器健康检查发现 agent 数量 < 期望值时告警
   - 宿主机 vs 容器配置 diff 监控

---

## 8. 附录

### 8.1 完整证据：所有 openclaw 命令输出

#### 8.1.1 `docker inspect FAQ-V2 --format='{{json .Mounts}}'`

```json
[
  {
    "Type": "bind",
    "Source": "/usrdata/faq-v2/openclaw-config",
    "Destination": "/home/appuser/.openclaw",
    "Mode": "rw",
    "RW": true,
    "Propagation": "rprivate"
  },
  {
    "Type": "bind",
    "Source": "/root/.openclaw/skills",
    "Destination": "/root/.openclaw/skills",
    "Mode": "ro",
    "RW": false,
    "Propagation": "rprivate"
  },
  {
    "Type": "bind",
    "Source": "/root/.openclaw/agents",
    "Destination": "/root/.openclaw/agents",
    "Mode": "rw",
    "RW": true,
    "Propagation": "rprivate"
  },
  {
    "Type": "bind",
    "Source": "/usrdata/faq-v2/tasks",
    "Destination": "/data/tasks",
    "Mode": "rw",
    "RW": true,
    "Propagation": "rprivate"
  },
  {
    "Type": "bind",
    "Source": "/usrdata/faq-v2/config",
    "Destination": "/app/config",
    "Mode": "rw",
    "RW": true,
    "Propagation": "rprivate"
  },
  {
    "Type": "bind",
    "Source": "/usr/lib/node_modules/openclaw",
    "Destination": "/usr/lib/node_modules/openclaw",
    "Mode": "ro",
    "RW": false,
    "Propagation": "rprivate"
  }
]
```

#### 8.1.2 容器内 `openclaw agents list` 行为

| HOME | 输出 agents 数 | 含 faq-analysis-v2 |
|---|---|---|
| `/root`（默认） | 1 (main) | ❌ |
| `/home/appuser` | 16+ | ❌（配置缺） |
| 宿主机 `/root` | 16+ | ✓ |

#### 8.1.3 容器内 `openclaw sessions list` 行为

| HOME | session store 路径 | session 数 |
|---|---|---|
| `/root`（默认） | `/root/.openclaw/agents/main/sessions/sessions.json` | 36 |
| `/home/appuser` | `/home/appuser/.openclaw/agents/main/sessions/sessions.json` | （未测，预期不同） |

### 8.2 相关代码位置

| 文件 | 行 | 关键调用 |
|---|---|---|
| `src/services/openclawRunner.js` | 67-82 | `nudgeAgent` 中 `execFileAsync('agent', ...)` |
| `src/routes/tasks.js` | 113-141 | `GET /api/tasks/:taskId/session` 中 openclaw sessions tail |
| `src/routes/tasks.js` | 188-228 | `GET /api/tasks/:taskId/agent-info` 中 openclaw sessions list |
| `docker-compose.v2.yml` | volumes 段 | 三个 openclaw 相关挂载 |

### 8.3 术语表

| 术语 | 含义 |
|---|---|
| OpenClaw | 字节内部 AI Agent 运行时（npm 包） |
| Agent | OpenClaw 注册的对话代理（含 model、workspace、IDENTITY 等） |
| Session | Agent 的一次对话实例，由 `--session-key` 标识 |
| Workspace | Agent 的工作目录（FAQ-V2 中是 `/usrdata/faq-v2/tasks`） |
| IDENTITY | Agent 的人设描述文件（IDENTITY.md） |
| Bind Mount | Docker 的主机-容器目录直挂载方式 |

### 8.4 引用文档

- [OpenClaw 官方文档 - Model Failover](https://docs.openclaw.ai/concepts/model-failover)
- [OpenClaw 官方文档 - Sessions](https://docs.openclaw.ai/concepts/sessions)
- [Docker Bind Mounts 文档](https://docs.docker.com/storage/bind-mounts/)
- [十二要素应用 - 配置](https://12factor.net/zh_cn/config)

---

**审计完成。等待决策：**
1. 是否采纳方案 A 作为最终方案？
2. 是否需要先实施方案 C 作为过渡？
3. 是否需要为方案 A 准备停机窗口？
