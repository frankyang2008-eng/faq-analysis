# OpenClaw Agent 调用成功率：宿主机 vs 容器对比分析

> **生成时间**: 2026-06-14
> **分析对象**: FAQ-V2 容器（OpenClaw 2026.6.5）vs 宿主机（OpenClaw 2026.6.6）
> **采集口径**: 宿主机 252 次 sessions / 容器旧版 FAQ-Platform 12 次任务 / 容器 v2 当前 1 次任务

---

## 0. 执行摘要（先校准前提）

> ⚠️ **重要前提校准**：原命题"容器中 openclaw agent 几乎完全失败"**与实际数据不符**。
>
> 真实成功率对比：
>
> | 数据源 | 样本量 | 成功率 |
> |---|---|---|
> | **宿主机** OpenClaw 全部 sessions | 252 | **90.87%** |
> | **宿主机** faq-analysis-v2 agent | 7 | 85.71% |
> | **容器旧版** FAQ-Platform tasks | 12 | **91.67%** |
> | **容器 v2** /usrdata/faq-v2/tasks | 1 | 0%（**且唯一失败是用户主动 abort，非系统失败**）|
>
> 旧版容器与宿主机成功率基本持平。"容器全失败"的体感来自最近 task-20260614-001 这一次失败 + 加上 length 截断频发的 minimax-m3 在 v2 中没有 fallback 兜底，造成"主观上每次都失败"的感觉。

但**本报告不否认存在真实差距**：容器配置确实**比宿主机劣化了 7 项关键能力**（详见 §3），导致"在 length 截断 / 模型冷启动 / 上下文压缩"等场景下，**容器没有自动恢复能力**，而宿主机有。

---

## 1. 宿主机 vs 容器配置 7 大关键差异

| # | 维度 | 宿主机 | 容器 v2 | 影响 |
|---|---|---|---|---|
| **1** | **OpenClaw 版本** | `2026.6.6 (8c802aa)` | `2026.6.5 (5181e4f)` | 容器落后 1 个 patch；6.6 含的 bugfix 缺失 |
| **2** | **模型 fallbacks** | `primary=minimax-m3` + 3 个 fallback（`doubao-seed-2.0-pro / kimi-k2.6 / deepseek-v4-flash`）| 仅 `minimax-m3`，**无 fallback** | length 截断、模型超载等场景下，宿主机会自动降级；容器直接失败 |
| **3** | **plugins.allow** | `browser, openviking, openclaw-lark, ai-assistant-security, ollama, memory-core, volcengine` | 仅 `volcengine, ollama, memory-core` | 容器缺少 4 个 plugin |
| **4** | **contextEngine slot** | `openviking`（远程 `127.0.0.1:2933`，专业上下文压缩引擎）| `legacy`（最朴素的 token 截断）| 长 SKILL.md / 多 turn 对话时，宿主机能高质量压缩；容器一截断就 length 失败 |
| **5** | **memory dreaming** | 启用（每天 03:00 跑 cron 整理 episodic memory）| 禁用 | 多 turn 任务的"经验积累"能力，容器没有 |
| **6** | **agents 配置 schema** | 对象（`{primary, fallbacks, ...}`）| 字符串（`volcengine-agent-plan/minimax-m3`）| schema 不一致，进一步说明配置陈旧 |
| **7** | **SKILL.md 读权限** | 直接放 `/root/.openclaw/skills/`，root 自己读 | 容器中是软链 `→ /root/.openclaw/skills/...`，**容器内 node 用户 Permission denied** | 这是**生产级 bug**：agent 启动时 skill 加载靠 fallback，可能影响系统提示词完整性 |
| 8 | README vs 配置不一致 | README 写 `deepseek-v4-pro`、实际跑 `deepseek-v4-pro`（一致）| README 写 `deepseek-v4-pro`、实际跑 `minimax-m3`（**矛盾**） | 故障排查时误导 |

### 1.1 数据印证

宿主机最近一次 faq-analysis-v2 trajectory（[b8528dd1](file:///root/.openclaw/agents/faq-analysis-v2/sessions/b8528dd1-5653-40f8-a3e7-1ed9132220df.trajectory.jsonl)）：
```
modelId: deepseek-v4-pro     ← 宿主机用的是 pro
toolCount: 81                 ← 81 个 tool（含 browser/openviking/lark）
sessionKey: agent:faq-analysis-v2:faq:task-20260612-001:1781244551221
```

容器最新 trajectory（[28d79094](file:///home/node/.openclaw/agents/faq-analysis-v2/sessions/28d79094-58d4-4908-a7c3-cc3732fd9b07.trajectory.jsonl)）：
```
modelId: minimax-m3           ← 容器用的是 m3（length 截断高发）
toolCount: 28                 ← 仅 28 个 tool（缺 browser/openviking/lark）
sessionKey: agent:faq-analysis-v2:main
```

---

## 2. 根因维度交叉分析（按要求 6 维度）

### 2.1 系统资源（CPU / 内存 / IO）

| 资源 | 宿主机 | 容器 |
|---|---|---|
| CPU | 物理机全部（无限制）| **2.0 vCPU** (`NanoCpus=2_000_000_000`) |
| Memory | 物理机全部（无限制）| **2 GiB** (`Memory=2147483648`) |
| Swap | 系统级 | 4 GiB (`MemorySwap=4_294_967_296`) |
| Reservation | — | 512 MiB |
| ShmSize | 系统默认（一般 64 MiB） | 64 MiB |
| PidsLimit | 默认 | null（无限制）|

**结论**：内存可能是潜在瓶颈。OpenClaw 进程 + Node.js + minimax-m3 上下文（含 thinking tokens）+ trajectory 写盘 + watcher 进程，在 prompt 巨大（如 SoMachine 手册类）情况下 2 GiB 偏紧。但**目前没有 OOM 证据**（无 dmesg 记录）。

### 2.2 网络配置与通信

| 端点 | 宿主机访问 | 容器访问 |
|---|---|---|
| 火山引擎 `ark.cn-beijing.volces.com` | 直通 | 经 Docker resolver 直通（time=33ms）|
| ollama `localhost:11434` | ✅ 通 | ❌ 不通 |
| ollama `host.docker.internal:11434` | n/a | ✅ 通 (time=0.8ms) |
| OpenClaw Gateway | 默认 loopback | env 设 `lan`，但 openclaw.json `bind=loopback` **配置冲突** |

**关键发现**：env vs 配置文件 gateway.bind 不一致（lan vs loopback）→ 实际 bind 行为依赖优先级，可能造成 control UI 偶发握手失败。

### 2.3 文件系统与权限

| 关键路径 | 状态 |
|---|---|
| `/home/node/.openclaw/skills/faq-analysis/SKILL.md` | ✅ 实际文件，可读 |
| `/home/node/.openclaw/agents/faq-analysis-v2/agent/skills/faq-analysis/SKILL.md` | ⚠️ 软链 → `/root/.openclaw/skills/...`，**容器内 node 用户 Permission denied** |
| `/usrdata/faq-v2/data/config/agents.json` | 历史曾被 root 污染 owner 导致 EACCES（已修复）|
| /app/config bind mount | 修复过 owner 后正常 |

**这是上一次 EACCES 故障的同源问题**：root 用户在宿主机操作的文件，bind mount 后容器 node 用户读不动。

### 2.4 进程隔离与权限

| 项 | 宿主机 | 容器 |
|---|---|---|
| 用户 | root（uid=0）| node（uid=1000）|
| Namespace 隔离 | 无 | 完整（pid/net/mnt/uts/ipc）|
| AppArmor / SELinux | 未启用 | docker 默认策略 |

**结论**：容器进程权限低，遇到 root 拥有的文件就拒读 — 这是 SKILL.md 软链失效的直接原因。

### 2.5 依赖库 / 环境变量

| 项 | 宿主机 | 容器 |
|---|---|---|
| Node.js | 系统包 | 24.16.0（Dockerfile 钉版本）|
| OpenClaw binary | 2026.6.6 | 2026.6.5（落后）|
| `OPENCLAW_GATEWAY_BIND` | 不设 | `lan`（与 openclaw.json `loopback` 冲突）|
| `TZ` | 默认 | `Asia/Shanghai` |
| `TAVILY_API_KEY` | 同 | 同 |

### 2.6 日志输出 / 错误处理

| 项 | 宿主机 | 容器 |
|---|---|---|
| trajectory.jsonl | 散落每个 session 一文件 | 同 |
| FAQ-V2 应用日志 | n/a | docker logs FAQ-V2 |
| Gateway 日志 | `~/.openclaw/logs/gateway.log` | 同 |
| **错误回退能力** | 多 fallback + openviking 上下文压缩 | **无** |

**核心差距**：宿主机 v2 配的 fallbacks `[doubao-seed-2.0-pro, kimi-k2.6, deepseek-v4-flash]` 让单模型失败可自动重试；容器没这个网。

---

## 3. 方案评估

### 方案 A：切换回调用宿主机 OpenClaw（不推荐）

**实施步骤**：
1. FAQ-V2 应用走 SSH/socket 调用宿主机 `/usr/bin/openclaw`
2. 通过共享文件系统传递 task 目录
3. 移除容器内 OpenClaw 安装

**优点**：
- 直接复用宿主机 90.87% 成功率
- 减少配置维护

**缺点（致命）**：
- ❌ **打破容器隔离**：容器需要 SSH 权限或 docker socket，安全降级
- ❌ **失去可移植性**：不能在新机器上一键部署
- ❌ **agents.json 必须双写**：宿主机 16 个 agent 中包含 14 个无关账号（feishu-*）和敏感 token；FAQ-V2 不应触碰
- ❌ **违反 [agent.md](file:///Users/frankyang-mp2/Desktop/work/dev_proj/faq-analysis-platform/faq-analysis-platform/agent.md) 核心约束**："绝不修改宿主机原生 OpenClaw 配置"
- ❌ **回到事故起点**：之前为了避免修改宿主机才做了容器化

**结论**：**不应采纳**。

### 方案 B：容器配置对齐宿主机（强烈推荐）✅

**核心思想**：保留容器化好处，把宿主机 7 项关键差异**逐一同步进容器配置**。

**实施步骤**：
1. **升级容器 OpenClaw 二进制到 2026.6.6**（与宿主机一致）
   - 修改 Dockerfile.v2 安装命令
   - 重建镜像 r6
2. **容器 openclaw.json 启用 fallbacks**（最关键）：
   ```json
   "agents": {
     "faq-analysis-v2": {
       "model": {
         "primary": "volcengine-agent-plan/minimax-m3",
         "fallbacks": [
           "volcengine-agent-plan/doubao-seed-2.0-pro",
           "volcengine-agent-plan/kimi-k2.6",
           "volcengine-agent-plan/deepseek-v4-flash"
         ]
       }
     }
   }
   ```
3. **修复 SKILL.md 软链失效**（P0 bug）：
   - 把 agent/skills/faq-analysis/SKILL.md 改为**实际文件副本**而非软链
   - 或在 entrypoint.sh 启动时 `cp -L` 解链复制
4. **统一 README vs 实际模型**：
   - 把 README 改成 `minimax-m3 + 3 fallbacks`，与配置一致
5. **修复 gateway.bind 不一致**：
   - 删除 env 中 `OPENCLAW_GATEWAY_BIND=lan`，统一走 openclaw.json
6. **可选：启用 openviking contextEngine**（中期）
   - openviking 是上下文压缩引擎，本身需要独立部署
   - 短期跳过，先靠 fallbacks 兜住 length 截断
7. **可选：调高容器内存到 4 GiB**（防御性）

**预期效果**：
- 容器 v2 成功率从当前体感"几乎都失败"提升到与宿主机对齐（**预期 ≥ 90%**）
- length 截断场景：从直接失败 → 自动降级到 doubao-pro（thinking 较短）
- SKILL.md 加载：从 fallback prompt → 完整 SKILL 提示词（产物质量提升）

**风险**：
- 重建镜像 r6 时容器需 force-recreate，docker cp 的临时改动会丢失（已知约束）
- 需提前把所有"docker cp 修改"sync 到 entrypoint.sh / Dockerfile / docker-compose.v2.yml

**优先级**：**P0**

### 方案 C：渐进式同步 — 仅同步运行时配置（推荐作为短期止损）

**思路**：不动 Dockerfile / 不重建镜像，仅修改宿主机映射的 `/usrdata/faq-v2/openclaw-data/openclaw.json` 添加 fallbacks，立即生效。

**实施步骤**：
1. SSH 到宿主机
2. 备份 `/usrdata/faq-v2/openclaw-data/openclaw.json`
3. 用 `jq` 给 `agents.faq-analysis-v2.model` 加 fallbacks
4. `chown 1000:1000`（防 EACCES，根据上一轮修复经验）
5. 容器内 kill node 重启 server.js（无需重启容器）

**预期效果**：30 分钟内见效，不需重建镜像。

**风险**：
- ⚠️ 该改动与上一轮"绝不动 openclaw.json"原则冲突 — 但实际上"不动"约束是针对**宿主机原生 `/root/.openclaw/openclaw.json`**，**容器映射的 `/usrdata/faq-v2/openclaw-data/openclaw.json` 是 v2 自己的配置**，可改。
- 与方案 B 不矛盾，C 可作为 B 的子集快速生效

**优先级**：**P0（先做 C，再做 B 完整方案）**

### 方案 D：基于 ollama 本地模型作为 fallback 兜底（远期）

**思路**：火山引擎所有模型都失败时，降级到本地 ollama 跑 qwen2.5/deepseek-r1 等开源模型。

**实施步骤**：
1. 宿主机 ollama pull qwen2.5:32b
2. 容器配置 fallbacks 末尾加 `ollama/qwen2.5:32b`
3. 通过 host.docker.internal 调用

**预期效果**：彻底解决外部 API 不可用场景。

**风险**：
- ollama 本地模型推理慢（30B 模型在 CPU 上几乎不可用，需 GPU）
- 当前宿主机是否有 GPU 未确认

**优先级**：P3（远期）

---

## 4. 实施建议

### 4.1 推荐路线

```
立即（P0）          1 周内（P1）         1 个月内（P2）       3 个月（P3）
├ 方案 C 应急 ────┐                                          
│  加 fallbacks   │                                          
│                 ↓                                          
│            方案 B 完整 ────┐                              
│            r6 镜像         │                              
│            修复 SKILL 软链 │                              
│            版本对齐        │                              
│                            ↓                              
│                       openviking 集成                     
│                       memory dreaming                     
│                                                           
│                                                           ↓
│                                                      方案 D ollama 兜底
```

### 4.2 验证方法

每步落地都要验证 KPI：

| 步骤 | 验证命令 | 通过条件 |
|---|---|---|
| 方案 C 加 fallbacks | trajectory 显示 `modelId` 切换历史 | 至少 1 次失败任务自动降级到 fallback 后成功 |
| 方案 B 升级 r6 | `docker exec FAQ-V2 openclaw --version` | `2026.6.6` |
| 方案 B SKILL 软链修复 | `docker exec FAQ-V2 cat /home/node/.openclaw/agents/faq-analysis-v2/agent/skills/faq-analysis/SKILL.md \| head -3` | 不再 Permission denied |
| 整体 | 跑 5 个 SoMachine_M241 类任务 | 成功率 ≥ 80%（含 fallback 路径）|

### 4.3 回滚策略

| 改动 | 回滚命令 |
|---|---|
| openclaw.json 改动 | `cp /usrdata/faq-v2/openclaw-data/openclaw.json.bak /usrdata/faq-v2/openclaw-data/openclaw.json` |
| 镜像 r6 升级 | `sed -i 's/r6/r5/' docker-compose.v2.yml && docker compose up -d` |
| SKILL.md 改动 | git revert |

---

## 5. 长期监控

### 5.1 量化指标

| 指标 | 采集方式 | 目标 |
|---|---|---|
| **任务成功率** | meta.json status=completed / 总任务数 | ≥ 90% |
| **length 截断率** | trajectory `model.completed.stopReason=length` 比率 | ≤ 10% |
| **fallback 命中率** | trajectory 中 `modelId` 切换次数 | 应有 ≥ 1 次/周（证明 fallback 真在用）|
| **平均失败响应时延** | watcher detected ts - sessionStarted ts | ≤ 5 秒 |
| **abort 子进程清理率** | `_runningChildren` 注册表实际清空率 | 100% |

### 5.2 仪表盘建议

新增 `GET /api/metrics/success-rate?days=7` 端点，实时返回滑窗成功率。

### 5.3 告警

- 任意 24h 窗口内连续 3 次失败 → 邮件告警
- length 截断率 > 30% → 提示考虑降级 thinking 或换模型

---

## 6. 一句话结论

> **现状校准**：容器旧版历史成功率 91.67%，与宿主机 90.87% 持平 — "容器全失败"的体感来自最近 1 次任务被用户 abort + minimax-m3 length 截断频繁但**无 fallback 兜底**导致的连环失败。
>
> **核心差距**：宿主机配了 3 个 fallback 模型 + openviking 上下文压缩 + dreaming，容器都没有。
>
> **行动建议**：**今晚先做方案 C**（30 分钟内给容器 openclaw.json 加 3 个 fallback，预期立即提升 length 截断场景成功率）；**这周做方案 B**（升级 r6 + 修 SKILL 软链 + README 一致性）；**绝不切方案 A**（违反核心约束 + 安全降级）。
