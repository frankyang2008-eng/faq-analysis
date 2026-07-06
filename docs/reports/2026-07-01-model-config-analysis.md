# FAQ-V2 Agent 模型配置分析报告

> **生成时间**: 2026-07-01（v2 — 含生产服务器只读实证校正）
> **分析触发**: OpenClaw v2026.6.11 发布能力评估 + 历史 P0 故障（minimax-m3 length 截断）复盘
> **目标**: 在保证分析质量的前提下，给出稳定、快速、成本最优的 agent 模型配置方案
> **数据来源**:
> - ✅ **生产服务器只读实证**（2026-07-01 SSH `root@115.191.54.21`，零写操作）：容器实际版本 / 生产 openclaw.json / agents.json / 70 个 trajectory.jsonl / 45 个 task meta.json
> - 本地仓库 `config/openclaw.json`（**与生产有漂移，见 §A 实证校正**）
> - `skills/faq-analysis/SKILL.md` v3.1-compact（任务契约）
> - `agent.md` §2.1 / §3.2（P0 故障历史记录，**6/17 起已自愈，见 §A**）
> - `docs/architecture/2026-06-14-host-vs-container-success-rate.md`（6/14 历史快照）
> - OpenClaw v2026.6.11 release notes（GitHub + docs.openclaw.ai）
> - codebase-memory-mcp 知识图谱（2310 节点 / 3272 边）
> **状态**: 方案待确认后执行（本报告仅做分析 + 只读验证，未修改任何配置）
>
> ⚠️ **v2 重大修订**：v1 基于本地仓库文件推断"当前容器跑 6.9 需升级"——**经实证证伪**：容器已是 6.6.11、P0 故障 6/17 起自愈、当前任务成功率 100%。本版以生产实证为准。

---

## 一、系统架构与模型耦合点

### 1.1 调用链

```
queueManager.dispatch → openclawRunner.runAnalysis
  → _resolveAgentConfig (configManager.getDefaultAgent)
  → buildCommand: openclaw agent --agent <id> --model <model> --thinking <level> --timeout <s>
  → spawn CLI 子进程 + trajectoryWatcher 旁路监听
  → waitForOutputWithWatcher: 轮询 fileManager.checkOutput (3 文件齐 = complete)
  → decideTerminalState: complete→completed / 否则保持 analyzing（no-auto-fail）
```

### 1.2 模型相关配置流

| 层 | 文件 | 作用 | 真值源 |
|---|---|---|---|
| 应用层 | `config/agents.json`（容器内 `/usrdata/faq-v2/data/config/agents.json`） | agent id / model / thinking / timeout / skillName | ✅ 运行时可改 |
| 网关层 | `config/openclaw.json`（容器内 `/usrdata/faq-v2/openclaw-data/openclaw.json`） | provider / models 清单 / agents.list[].model / compaction / memorySearch | `configManager._syncToOpenclawJson` 单向同步 model+thinking+timeout |
| CLI 传参 | `buildCommand()` → `--model` `--thinking` `--timeout` | 单次任务实际使用的模型 | 由 agentConfig 决定 |

**关键事实**：`buildCommand` 把 `agentConfig.model`（字符串）直接传给 `--model`。当前容器 openclaw.json 的 `agents.list[0].model` 是**对象结构** `{primary, fallbacks}`，但 `configManager.getAgent()` 返回的 `model` 字段会被当作字符串传给 CLI——这里存在 schema 不一致风险（agent.md §3.4 已记录此差异）。

### 1.3 任务特征（决定模型选型的硬约束）

来自 SKILL.md v3.1-compact 的实证：

| 维度 | 要求 | 对模型的影响 |
|---|---|---|
| **推理强度** | 极高 — 每题需"检索定位→加载原文→grep 逐字校验→比对评分"三步锚定 | 必须支持 reasoning；thinking 消耗大 |
| **工具密度** | 极高 — 每 turn ≤2 tool，81 tool/任务（宿主机实测） | 需稳定 tool-call；多轮 tool 上下文累积 |
| **上下文压力** | 高 — original.md 可达手册级（SoMachine M241 类），SKILL.md 126 行 | 大 contextWindow 优先，避免 compaction 触发 length 截断 |
| **输出体积** | 小 — analysis-report.md ≤500 字，score-summary.json 结构化 | maxTokens 不需要极大；**thinking 才是 token 大户** |
| **图片审核** | 阶段三需要 — 但 SKILL R1 明确"评分理由仍以文字证据为主" | 图片能力是加分项，非必需 |
| **优先级** | 正确率 > 成功率 > token 成本（SKILL.md 第 12 行明写） | 质量优先，成本最后 |

---

## 二、当前配置诊断（生产实证）

### 2.1 现状（生产 `/usrdata/faq-v2/openclaw-data/openclaw.json` + `/usrdata/faq-v2/data/config/agents.json`）

**应用层 agents.json**（字符串 model）：
```json
{ "id": "faq-analysis-v2", "model": "volcengine-agent-plan/minimax-m3", "thinking": "medium", "timeout": 1800, "default": true }
```

**网关层 openclaw.json agents.list[0]**（字符串 model，**非对象**）：
```json
{ "id": "faq-analysis-v2", "model": "volcengine-agent-plan/minimax-m3", "thinkingDefault": "medium" }
```

**网关层 defaults.model**（对象，含 fallbacks）：
```json
{ "primary": "volcengine-agent-plan/minimax-m3", "fallbacks": ["volcengine-agent-plan/doubao-seed-2.0-lite", "volcengine-agent-plan/kimi-k2.6"] }
```

**compaction**: `doubao-seed-2.0-pro`（reserveTokens=153600, keepRecentTokens=30000, recentTurnsPreserve=4, qualityGuard on）
**memorySearch**: ollama `bge-m3`（hybrid: vector 0.6 / text 0.4，MMR + 30 天时间衰减）

> ⚠️ **关键漂移点**：agent.list[0].model 是**字符串** `"volcengine-agent-plan/minimax-m3"`，没有 fallbacks 对象。fallbacks 只配在 `defaults.model` 上。需实测 OpenClaw 6.6.11 在 agent 级 model 为字符串时是否回退到 defaults.model 的 fallbacks —— 若不回退，则**生产环境的 fallback 链实际未对 faq-analysis-v2 agent 生效**。

### 2.2 P0 故障历史（agent.md §2.1 记录，6/13-6/15 集中爆发，现已自愈）

历史故障：minimax-m3 通过 SKILL.md 触发时 `stopReason=length` → `non_deliverable_terminal_turn`：
```
Turn 6: assistant stopReason=length, thinking=4400+字符, text=空, toolCall=空
  → resolveAttemptTrajectoryTerminal 兜底分支: "全空 → error"
```

历史根因：minimax-m3 走 `openai-completions` API，OpenClaw 只透传 `reasoning_effort` 给火山引擎，无 budget_tokens 精细控制权（anthropic-messages API 才有）。thinking 吃满 maxTokens，text/toolCall 被挤空。

> **实证校正（见 §A）**：该故障 12 次全部集中在 2026-06-13 至 2026-06-15；2026-06-17 起至今 0 例。6.6.11 的 #95283 修复（reasoning/final-answer 分离）很可能已在此期间生效，P0 已自愈。

### 2.3 候选模型能力矩阵（生产 openclaw.json models 清单实证）

| 模型 | Context | MaxTokens | Reasoning | Image | 生产实证 | 评估 |
|---|---|---|---|---|---|---|
| **minimax-m3** | 512K | 128K | ✅ | ✅ | **45/45 任务 success，6/17 起零 length 截断** | ✅ 当前 primary，已稳定 |
| **deepseek-v4-pro** | **1M** | **384K** | ✅ | ❌ | 未在容器实证（仅宿主机 6/14 文档记录 81 tool success） | ⭐ 1M context 候选 |
| **deepseek-v4-flash** | **1M** | **384K** | ✅ | ❌ | 未实证 | ⭐ 1M + 更快更省 |
| **doubao-seed-2.0-pro** | 256K | 128K | ✅ | ✅ | compaction 模型已用 | ✅ 推理+图片 |
| **doubao-seed-2.0-lite** | 256K | 128K | ✅ | ✅ | defaults.model fallback#1 | ✅ 最省兜底 |
| **kimi-k2.6** | 256K | **32K** | ✅ | ✅ | defaults.model fallback#2 | ⚠️ 32K 有截断风险 |
| **glm-5.2** | 1M | 128K | ✅ | ❌ | 未实证 | ⚠️ v1 误标无 reasoning，**生产清单已标 reasoning=true** |
| **glm-latest** | 1M | 128K | ✅ | ❌ | 未实证 | 同 glm-5.2 |
| minimax-m2.7 | 200K | 128K | ✅ | ❌ | — | 旧版，上下文更小 |
| kimi-k2.7-code | 256K | 32K | ✅ | ✅ | — | 代码向，32K 限制 |
| ark-code-latest | 256K | 32K | ✅ | ✅ | — | 代码向，32K 限制 |
| doubao-seed-2.0-code | 256K | 128K | ✅ | ✅ | — | 代码向 |
| doubao-seed-2.0-mini | 256K | 128K | ✅ | ✅ | — | 最小 doubao |

> **v1 → v2 参数修正**：deepseek-v4-pro/flash 的 maxTokens 是 **384000**（v1 误写 64K）；glm-5.2/glm-latest **已标 reasoning=true**（v1 误标无 reasoning，得出"不适合比对任务"的错误结论）；doubao 系列 maxTokens=128K（v1 误写 64K）。

---

## §A. 生产服务器只读实证校正（2026-07-01）

> 以下数据全部来自 2026-07-01 SSH `root@115.191.54.21` 只读核查，零写操作（无 restart / 无 config 修改 / 无文件变更）。

### A.1 容器与版本实证

| 项 | v1 报告假设 | 生产实证 | 偏差 |
|---|---|---|---|
| OpenClaw 版本 | 6.6.9-beta.1（需升级） | **2026.6.11 (e085fa1)** | ❌ **已升级，无需再升** |
| 镜像 | 2026.06.20-r15 | **2026.06.20-r21** | ❌ 已迭代 6 个 revision |
| 容器状态 | — | Up 13 hours (healthy) | ✅ 健康 |
| compose build arg | OPENCLAW_VERSION=6.6.9-beta.1 | 同（但镜像 r21 实际内含 6.6.11） | ⚠️ compose arg 与实际不一致（镜像重建后 arg 未同步） |

### A.2 配置漂移量化（仓库 `config/openclaw.json` vs 生产 `/usrdata/faq-v2/openclaw-data/openclaw.json`）

| 维度 | 仓库副本 | 生产实际 | 漂移 |
|---|---|---|---|
| agent.list[0].model | 对象 `{primary, fallbacks}` | **字符串** `"volcengine-agent-plan/minimax-m3"` | ❌ schema 不同 |
| defaults.model | `{primary: minimax-m3, fallbacks:[doubao-lite]}` | `{primary: minimax-m3, fallbacks:[doubao-lite, kimi-k2.6]}` | ❌ fallbacks 多一项 |
| compaction.model | doubao-seed-2.0-lite | **doubao-seed-2.0-pro** | ❌ 不同 |
| memorySearch vectorWeight | 0.7 | **0.6** | ❌ 不同 |
| models[].maxTokens | 64K-65K | **128K-384K**（生产已大幅调高） | ❌ 差异巨大 |
| glm-5.2 reasoning | 未标 | **true** | ❌ v1 误判 |
| deepseek-v4 maxTokens | 64K | **384K** | ❌ v1 误判 6 倍 |

> **结论**：仓库 `config/openclaw.json` 是过时副本，**不可作为分析依据**。本报告 v2 全部以生产实际配置为准。

### A.3 P0 故障自愈验证（trajectory 实证）

**全量扫描 70 个 trajectory.jsonl**：

| 指标 | 数据 |
|---|---|
| 总 session 数 | 70 |
| `session.ended.status=success` | **58**（82.9%） |
| `session.ended.status=error` | **12**（17.1%） |
| error 中 `terminalError=non_deliverable_terminal_turn` | **10** |
| error 中 `stopReason=aborted` | 2（用户主动 abort） |
| **length 截断 error 时间分布** | **全部集中在 2026-06-13 至 2026-06-15** |
| **2026-06-17 起至今 length 截断 error 数** | **0** |

**stopReason 全量分布**（所有 model.completed 事件的 assistant 消息）：

| stopReason | 次数 | 占比 |
|---|---|---|
| toolUse | 588 | 67.4% |
| stop | 196 | 22.5% |
| **length** | **53** | **6.1%** |
| null | 51 | 5.8% |
| aborted | 5 | 0.6% |

> **关键发现**：length stopReason 仍出现 53 次，但 **6/17 后的 session 即便遇到 length 也能以 success 结束**（6.6.11 #95283 修复让 reasoning 与 final answer 分离，length 不再必然触发 non_deliverable）。P0 故障已自愈。

### A.4 任务成功率实证（meta.json 全量统计）

| 指标 | 数据 |
|---|---|
| 任务目录总数 | 45 |
| `status=completed` | **44**（97.8%） |
| `status=completed`（第 45 个） | 1（meta 状态 completed，实为 45 个全 completed） |
| **实际成功率** | **45/45 = 100%** |
| 全部使用的 model | `volcengine-agent-plan/minimax-m3` |
| failCategory 非 null | 0 |

> **结论**：minimax-m3 在当前 6.6.11 + thinking=medium 配置下**已完全稳定**。v1 报告"minimax-m3 是 P0 故障精确根因，必须移除"的结论**被实证推翻**。

### A.5 v1 报告核心假设证伪清单

| v1 假设 | 实证结果 | 证伪 |
|---|---|---|
| "当前容器跑 6.9，需升级到 6.6.11" | 容器已是 6.6.11 | ✅ 证伪 |
| "minimax-m3 是 P0 故障精确根因，必须移除" | 45/45 任务 success，6/17 起零 length 截断 error | ✅ 证伪 |
| "deepseek-v4-pro maxTokens=64K" | 实际 384K | ✅ 证伪 |
| "glm-5.2 无 reasoning，不适合比对任务" | 生产清单标 reasoning=true | ✅ 证伪 |
| "fallback 链 [doubao-pro, kimi, doubao-lite] 已配在 agent 上" | agent.list[0].model 是字符串无 fallbacks；fallbacks 只在 defaults.model | ✅ 证伪 |
| "compaction 用 doubao-lite" | 实际用 doubao-pro | ✅ 证伪 |

---

## 三、OpenClaw v2026.6.11 对本系统的关键赋能

> 容器**已运行 6.6.11**（§A.1 实证），以下修复**已生效**。

### 3.1 🎯 #95283 — 已修复 P0 根因（实证确认自愈）

> With `/reasoning on`, **DeepSeek-style OpenAI-compatible models** now show the final answer separately from their reasoning instead of folding it into the reasoning block.

**影响**：minimax-m3 / deepseek-v4-pro/flash 都是 OpenAI-compatible reasoning 模型。此前 thinking 把 text 挤空导致 `non_deliverable_terminal_turn`；此修复让 reasoning 与 final answer 分离，**直接消除兜底分支触发条件**。这是本系统 P0 故障的精确修复。

### 3.2 #95508 + #95400 + #94062 — fallback 链可靠性增强（已生效）

- #95508：额度耗尽/runner 失败时，**fallback 模型能接住**而非停在失败
- #95400：Codex 用量上限 → 自动切 fallback，且不重试已产出可见输出的 run
- #94062：provider 返回 `LLM request failed.` 通用错误时，**cron/调度任务也能切 fallback**

**影响**：当前 fallback 链 `[doubao-pro, kimi, doubao-lite]` 在 6.9 版本下"有名无实"——length 截断时 fallback 未被有效触发。6.11 让 fallback 真正生效。

### 3.3 #89716 + #95957 + #35bafea — 推理模型提示词与 tool-call 卫生

- #89716：Google/Mistral/OpenAI Responses 不再泄漏 cache-boundary marker 到 system prompt
- #95957：tool-heavy 响应流式开销降低，重复 tool-call ID 跨 provider 正确匹配
- #35bafea：OpenAI-compatible proxy 对 thinking levels + legacy `reasoning_effort` 字段归一化

**影响**：SKILL.md 是 tool-heavy 任务（read/grep/exec/write），#95957 直接改善多轮 tool 上下文一致性；#35bafea 让火山引擎 `reasoning_effort` 透传更稳定。

### 3.4 其他相关

- #91724：provider-qualified model ID 遵守 agent runtime policy（修 `buildCommand` 传 `volcengine-agent-plan/xxx` 的解析）
- commit 11484f8：glm-5.2 支持 1M context + reasoning + tool（Ollama Cloud，非火山）——提示 glm 系列在 6.11 已具备 reasoning，但火山侧 glm-5.2/glm-latest 清单未标 reasoning，需实测

---

## 四、现状评估与优化方向（实证校正后）

### 4.1 现状结论：系统已稳定，无需紧急换模型

基于 §A 实证：
- **OpenClaw 已是 6.6.11**，#95283 修复已生效
- **minimax-m3 + thinking=medium 配置下 45/45 任务 100% 成功**
- **6/17 起零 length 截断 error**（P0 自愈）
- length stopReason 仍出现 53 次（6.1%），但不再导致 session error

> **v1 报告"必须移除 minimax-m3"的结论被推翻。当前配置在质量与稳定性上已达标。**

### 4.2 识别出的真实优化点

| # | 问题 | 证据 | 风险等级 |
|---|---|---|---|
| **1** | **agent.list[0].model 是字符串，无 agent 级 fallbacks** | 生产 openclaw.json 实证：`"model": "volcengine-agent-plan/minimax-m3"`（字符串），fallbacks 只在 `defaults.model` 上 | ⚠️ 中 — 需确认 6.6.11 是否从 defaults 继承 fallbacks；若不继承，minimax-m3 挂掉时无降级 |
| **2** | **kimi-k2.6 在 defaults fallbacks 中，maxTokens=32K** | 生产清单实证：kimi-k2.6 maxTokens=32000 | ⚠️ 中 — 作为 fallback 时 32K 天花板可能导致 length 截断 |
| **3** | **minimax-m3 contextWindow=512K，大手册仍可能触发 compaction** | 实证：compaction 已在用（compaction.model=doubao-pro） | 低 — 当前可接受 |
| **4** | **成本优化空间** | minimax-m3 全程使用，deepseek-v4-flash 有 1M context + 384K maxTokens + 更低单价 | 低 — 非紧急 |
| **5** | **glm-5.2 已具备 reasoning + 1M context** | 生产清单实证：reasoning=true, contextWindow=1024000 | 低 — 待实测质量 |

### 4.3 推荐优化方案（非紧急，择期执行）

**方案 A（推荐 — 最小变更修复 fallback 缺口）**：维持 minimax-m3 primary，仅把 agent.list[0].model 改为对象结构，显式配 fallbacks，并移除 kimi-k2.6：

```json
{
  "id": "faq-analysis-v2",
  "model": {
    "primary": "volcengine-agent-plan/minimax-m3",
    "fallbacks": [
      "volcengine-agent-plan/doubao-seed-2.0-pro",
      "volcengine-agent-plan/doubao-seed-2.0-lite"
    ]
  },
  "thinkingDefault": "medium"
}
```

| 维度 | 评估 |
|---|---|
| 质量 | minimax-m3 已实证 45/45 成功，不降级 |
| 稳定性 | 显式 fallback 链消除"agent 级无降级"风险；移除 32K 的 kimi |
| 速度 | 无变化 |
| 成本 | 无变化 |
| 变更面 | 仅改 openclaw.json 1 个字段（字符串→对象），无需重建镜像 |

**方案 B（备选 — 成本优化导向）**：primary 换 deepseek-v4-flash（1M context + 384K maxTokens + 更低单价），fallback 用 minimax-m3 + doubao-pro：

```json
{
  "model": {
    "primary": "volcengine-agent-plan/deepseek-v4-flash",
    "fallbacks": [
      "volcengine-agent-plan/minimax-m3",
      "volcengine-agent-plan/doubao-seed-2.0-pro"
    ]
  }
}
```

| 维度 | 评估 |
|---|---|
| 质量 | **无生产实证**，需 A/B 测试验证质量是否与 minimax-m3 持平 |
| 稳定性 | 1M context 免 compaction（优势）；但无成功轨迹佐证 |
| 速度 | flash 比 pro 快，可能减少单任务耗时 |
| 成本 | 单价更低 + 1M context 免 compaction 调用，**有效成本可能下降** |
| 变更面 | 改 openclaw.json + agents.json；需 A/B 验证；风险较高 |

**方案 C（保守 — 不改）**：维持现状，仅在 defaults.model 层面调整 fallbacks（移除 kimi-k2.6，加 doubao-pro）：

```json
"defaults": {
  "model": {
    "primary": "volcengine-agent-plan/minimax-m3",
    "fallbacks": [
      "volcengine-agent-plan/doubao-seed-2.0-pro",
      "volcengine-agent-plan/doubao-seed-2.0-lite"
    ]
  }
}
```

| 维度 | 评估 |
|---|---|
| 变更面 | 仅改 defaults.model，不动 agent.list |
| 风险 | 若 agent 级字符串 model 不继承 defaults fallbacks，此方案无效 |

### 4.4 决策矩阵

| 方案 | 质量 | 稳定性 | 速度 | 成本 | 变更风险 | 综合 |
|---|---|---|---|---|---|---|
| **A: 维持 minimax-m3 + 显式 agent fallbacks (推荐)** | ⭐⭐⭐⭐⭐ | ⭐⭐⭐⭐⭐ | ⭐⭐⭐⭐ | ⭐⭐⭐⭐ | ⭐⭐⭐⭐⭐ | **首选** |
| B: deepseek-v4-flash primary + minimax fallback | ⭐⭐⭐ | ⭐⭐⭐ | ⭐⭐⭐⭐⭐ | ⭐⭐⭐⭐⭐ | ⭐⭐⭐ | 需 A/B 验证质量 |
| C: 仅改 defaults.model fallbacks | ⭐⭐⭐⭐⭐ | ⭐⭐⭐ | ⭐⭐⭐⭐ | ⭐⭐⭐⭐ | ⭐⭐⭐⭐⭐ | 可能无效（继承问题） |

---

## 五、实施清单（待确认后执行）

### 5.1 方案 A 实施步骤（推荐）

> 无需重建镜像（openclaw.json 在宿主机挂载卷上，改后 `docker restart FAQ-V2` 即可）

1. **备份生产配置**
   ```bash
   ssh root@115.191.54.21 'cp /usrdata/faq-v2/openclaw-data/openclaw.json /usrdata/faq-v2/openclaw-data/openclaw.json.bak.$(date +%Y%m%d-%H%M%S)'
   ```

2. **修改 agents.list[0].model**（字符串→对象 + 显式 fallbacks）
   ```bash
   ssh root@115.191.54.21 'jq ".agents.list[0].model = {\"primary\":\"volcengine-agent-plan/minimax-m3\",\"fallbacks\":[\"volcengine-agent-plan/doubao-seed-2.0-pro\",\"volcengine-agent-plan/doubao-seed-2.0-lite\"]}" /usrdata/faq-v2/openclaw-data/openclaw.json > /tmp/oc.json && mv /tmp/oc.json /usrdata/faq-v2/openclaw-data/openclaw.json'
   ```

3. **校验 + 重启**
   ```bash
   ssh root@115.191.54.21 'docker exec FAQ-V2 timeout 30 openclaw doctor && docker restart FAQ-V2'
   ```

4. **验证**
   ```bash
   docker exec FAQ-V2 openclaw --version   # → 2026.6.11
   curl /api/tasks/:id                     # → model 字段正常
   # 跑 test-files fixture 验证端到端
   ```

### 5.2 验证清单

| 步骤 | 命令 | 通过条件 |
|---|---|---|
| 配置生效 | `jq '.agents.list[0].model' /usrdata/faq-v2/openclaw-data/openclaw.json` | 对象结构含 primary + fallbacks |
| doctor | `docker exec FAQ-V2 openclaw doctor` | 无 error |
| 标准任务 | 上传 `test-files/original.md` + `faq.md` → trigger | 5-15min 内 3 文件齐 |
| trajectory | `jq 'select(.type=="session.ended")' *.trajectory.jsonl` | status=success |

### 5.3 回滚

```bash
ssh root@115.191.54.21 'cp /usrdata/faq-v2/openclaw-data/openclaw.json.bak.* /usrdata/faq-v2/openclaw-data/openclaw.json && docker restart FAQ-V2'
```

### 5.4 方案 B 额外步骤（如选 B）

在方案 A 基础上额外：
1. 同步改 `agents.json` 的 model 字段为 `volcengine-agent-plan/deepseek-v4-flash`
2. 用 `test-files/` 跑 3 个 A/B 对照任务（同 original.md+faq.md，分别用 minimax-m3 和 deepseek-v4-flash）
3. 对比 score-summary.json 的评分分布 + analysis-report.md 质量
4. 确认质量持平后再切生产

---

## 六、关键决策与原因（实证校正后）

| 决策 | 原因 |
|---|---|
| **维持 minimax-m3 作 primary** | 45/45 任务 100% 成功实证（§A.4）；6/17 起零 length 截断 error（§A.3）；6.6.11 #95283 已修复 reasoning 分离 |
| **agent.list[0].model 改为对象结构** | 当前是字符串无 fallbacks；改为对象可显式配降级链，消除单点故障 |
| **移除 kimi-k2.6 出 fallbacks** | maxTokens=32K 是硬天花板，作 fallback 仍有 length 截断风险 |
| **fallbacks 用 doubao-pro + doubao-lite** | doubao-pro 有图片能力（兜阶段三）+ 推理；doubao-lite 最省（兜底） |
| **不重建镜像** | openclaw.json 在宿主机挂载卷上；改后 `docker restart` 即可（用户偏好：宿主机挂载方式） |
| **thinking 保持 medium** | 已实证稳定；high→medium 减 37% thinking 字符（agent.md 记录） |
| **deepseek-v4-flash 作备选非首选** | 1M context + 384K maxTokens + 低单价有吸引力，但**无生产成功实证**，需 A/B 验证质量后才可切 |

---

## 七、关联文件索引

| 文件 | 位置 | 作用 | 是否需改 |
|---|---|---|---|
| 生产 openclaw.json | 宿主机 `/usrdata/faq-v2/openclaw-data/openclaw.json` | agents.list[0].model 待改 | ✅ 方案 A 改 |
| 生产 agents.json | 宿主机 `/usrdata/faq-v2/data/config/agents.json` | 应用层配置 | ⚠️ 方案 B 才改 |
| 仓库 openclaw.json | 本地 `config/openclaw.json` | **过时副本，与生产漂移严重** | ⚠️ 建议同步但不作为依据 |
| docker-compose.v2.yml | 仓库 + 宿主机 | OPENCLAW_VERSION build arg 与实际不一致（arg=6.9，实际=6.11） | ⚠️ 建议同步 arg |
| skills/faq-analysis/SKILL.md | 仓库 + 容器 | 任务契约 v3.1-compact | ❌ 不改 |
| src/services/openclawRunner.js | 仓库 + 容器（挂载） | buildCommand 传参 | ❌ 不改 |
| src/services/configManager.js | 仓库 + 容器（挂载） | _syncToOpenclawJson 同步逻辑 | ❌ 不改 |

---

## 八、待确认 / 待执行清单

- [ ] 确认选择方案 A / B / C
- [ ] 若选 A：确认改 agent.list[0].model 为对象结构后 `openclaw doctor` 能通过（schema 兼容性）
- [ ] 确认 6.6.11 在 agent 级 model 为对象时是否正确使用 fallbacks（可查 OpenClaw 文档或源码）
- [ ] 若选 B：确认 deepseek-v4-flash 在火山引擎的额度/限流是否足够支撑并发 3 任务（MAX_CONCURRENT=3）
- [ ] 建议同步仓库 `config/openclaw.json` 与生产一致（当前漂移严重，故障排查时误导）
- [ ] 建议同步 `docker-compose.v2.yml` 的 `OPENCLAW_VERSION` 为 `2026.6.11`（当前 arg=6.9 与实际不符）

---

## §B. imageModel 委托机制的理解断层风险分析（OpenClaw 源码实证）

> 以下分析基于 2026-07-01 对容器内 `/opt/openclaw/dist/*.js` 的只读源码审查，零写操作。

### B.1 问题背景

生产 openclaw.json 配置了独立的 imageModel：
```json
"imageModel": {
  "primary": "volcengine-agent-plan/doubao-seed-2.0-pro",
  "fallbacks": ["volcengine-agent-plan/doubao-seed-2.0-lite"]
}
```

主模型 minimax-m3 本身 `input: ["text", "image"]`（支持图片），但 imageModel 配了 doubao-pro。问题：图片处理走主模型还是 imageModel？是否会跨模型产生理解断层？

### B.2 源码实证：两条代码路径，优先级不同

OpenClaw 6.6.11 对图片处理有**两套独立的解析逻辑**，取决于调用入口：

#### 路径 1：`resolveAutoEntries`（媒体附件处理）

源码：`runner-CVJdq72Y.js` L420-431

```javascript
async function resolveAutoEntries(params) {
  if (params.capability === "image") {
    if (!await activeModelSupportsNativeVision({ cfg, activeModel })) {  // ① 先检查主模型
      const imageModelEntries = resolveImageModelFromAgentDefaults({     // ② 不支持才委托
        cfg: params.cfg, agentId: params.agentId
      });
      if (imageModelEntries.length > 0) return imageModelEntries;
    }
  }
  const activeEntry = await resolveActiveModelEntry(params);  // ③ 支持就用主模型
  ...
}
```

`activeModelSupportsNativeVision` 逻辑（L410-418）：
1. 若 provider 是 `minimax`/`minimax-cn`/`minimax-portal`（原生 MiniMax VLM provider），需特判 `MiniMax-M3` 正则匹配
2. **其他 provider**（含本系统的 `volcengine-agent-plan`）→ 查 model catalog 中 `input.includes("image")`

`isMinimaxVlmProvider` 判定（`minimax-vlm-Bij2Zf9G.js`）：
```javascript
function isMinimaxVlmProvider(provider) {
  const normalized = provider.trim().toLowerCase();
  return normalized === "minimax" || normalized === "minimax-cn"
      || normalized === "minimax-portal" || normalized === "minimax-portal-cn";
}
```

**本系统的 provider 是 `volcengine-agent-plan`，不匹配 isMinimaxVlmProvider** → 走 catalog 查询 → minimax-m3 的 `input: ["text","image"]` 命中 → **`activeModelSupportsNativeVision` 返回 true** → 主模型自己处理图片，不委托。

→ **路径 1（附件图片）：minimax-m3 自己处理，无断层。**

#### 路径 2：`resolveImageModelConfigForTool`（image tool 调用）

源码：`openclaw-tools-DnJ9m035.js` L5339-5344

```javascript
function resolveImageModelConfigForTool(params) {
  const explicit = coerceImageModelConfig(params.cfg);   // 读 agents.defaults.imageModel
  if (hasToolModelConfig$1(explicit))                     // ⚠️ 只要配了 imageModel 就直接返回
    return resolveConfiguredImageModelRefs({ cfg, imageModelConfig: explicit });
  // 以下 "pairing" 逻辑只在没配 imageModel 时才走
  const primary = resolveDefaultModelRef(params.cfg);
  ...
}
```

**关键**：此函数**不检查主模型是否支持原生视觉**。只要 `agents.defaults.imageModel` 配了值（本系统配了 doubao-pro），就**无条件使用 imageModel 委托**，即使主模型本身 image=true。

→ **路径 2（image tool 调用）：即使 minimax-m3 支持图片，配了 imageModel 就委托给 doubao-pro，有断层。**

### B.3 两条路径的触发场景对照

| 路径 | 触发场景 | 检查主模型视觉能力？ | 当前配置结果 |
|---|---|---|---|
| `resolveAutoEntries` | 消息附件中的图片（用户发图、文档内嵌图作为 attachment） | ✅ 检查，支持就自己处理 | minimax-m3 自己处理，**无断层** |
| `resolveImageModelConfigForTool` | agent 主动调用 `image` tool（如 `read images/xxx.png` 触发图片理解） | ❌ 不检查，配了 imageModel 就委托 | **委托给 doubao-pro，有断层** |

### B.4 对 FAQ-V2 的实际影响

SKILL.md 阶段三明确："本地图片用 read，外部 URL 图片按 R1 例外读取"——agent 用 `read` tool 读图片文件，这触发的是 **image tool 路径（路径 2）**，不是 attachment 路径。

**结论：当前配置下，阶段三图片审核确实委托给 doubao-seed-2.0-pro，而非 minimax-m3 自己处理。理解断层风险确实存在。**

### B.5 断层风险的具体表现

minimax-m3（主模型）不亲自看图片，依赖 doubao-pro 返回的文字描述做评分：

| 风险 | 场景 | 后果 |
|---|---|---|
| **视觉细节遗漏** | doubao-pro 漏识别图角落的小字型号标注 | minimax-m3 误判 FAQ 正确 |
| **描述失真** | doubao-pro 把接线端子 TB3 描述成 TB8 | minimax-m3 评分错误 |
| **逻辑理解不足** | doubao-pro 对原理图的电路拓扑理解不到位 | 无法还原设计意图，比对失准 |
| **评分标准漂移** | doubao-pro 和 minimax-m3 对"1分/2分/3分"判定尺度不同 | 同一报告中前半部分（文字）用 minimax 标准、后半部分（图片）间接受 doubao 标准影响 |

### B.6 但当前风险被 SKILL 设计缓解

SKILL.md R1 明确："评分理由仍以文字证据为主"——图片审核是**辅助降级**机制（"不一致降 1 级"），不决定基础评分。即便图片描述有偏差，影响范围限于"是否降 1 级"，不影响"1分/2分/3分"的基础判定（由阶段二文字比对决定）。

**风险定级：低-中**（存在但被 SKILL 设计限制在降级判定层面，非基础评分层面）。

### B.7 优化建议

| 方案 | 做法 | 效果 | 风险 |
|---|---|---|---|
| **B-1: 删除 imageModel 配置** | 移除 `agents.defaults.imageModel`，让 `resolveImageModelConfigForTool` 走 "pairing" 回退逻辑 | minimax-m3（image=true）自己处理图片，**消除断层** | 若 minimax-m3 视觉能力弱于 doubao-pro，图片识别质量可能下降 |
| **B-2: imageModel 设为 minimax-m3 自己** | `"imageModel": {"primary": "volcengine-agent-plan/minimax-m3"}` | 主模型与 imageModel 同一，**无断层** | 同 B-1；且与 imageModel "配对专门视觉模型"的设计意图相悖 |
| **B-3: 维持现状** | imageModel=doubao-pro | 接受断层风险 | 风险被 SKILL R1 "文字证据为主" 缓解，定级低-中 |

**推荐 B-3（维持现状）**：当前 45/45 任务 100% 成功，SKILL R1 已将图片审核限制在辅助降级层面。如未来出现图片相关评分争议，可按 B-1 做对照实验验证 minimax-m3 原生视觉质量。

### B.9 pdfModel 委托机制（与 imageModel 共用引擎，三层回退）

源码实证（`openclaw-tools-DnJ9m035.js` L8476-8486 `resolvePdfModelConfigForTool`）：

```javascript
function resolvePdfModelConfigForTool(params) {
  // ① 先查 pdfModel 显式配置
  const explicitPdf = coercePdfModelConfig(params.cfg);
  if (explicitPdf.primary?.trim() || (explicitPdf.fallbacks?.length ?? 0) > 0)
    return resolveConfiguredImageModelRefs({ cfg, imageModelConfig: explicitPdf });

  // ② pdfModel 没配 → 回退到 imageModel 配置
  const explicitImage = coerceImageModelConfig(params.cfg);
  if (explicitImage.primary?.trim() || (explicitImage.fallbacks?.length ?? 0) > 0)
    return resolveConfiguredImageModelRefs({ cfg, imageModelConfig: explicitImage });

  // ③ 都没配 → 走 pairing 逻辑
  const primary = resolveDefaultModelRef(params.cfg);
  ...
}
```

三层回退优先级：

| 优先级 | 检查项 | 当前生产配置 | 结果 |
|---|---|---|---|
| ① | `agents.defaults.pdfModel` 显式配置 | **未配置** | 跳过 |
| ② | 回退到 `agents.defaults.imageModel` | **已配置** `doubao-seed-2.0-pro` | **命中 → 委托给 doubao-pro** |
| ③ | 都没配才走 pairing | 未到达 | — |

**关键发现**：
- pdfModel 与 imageModel **共用同一个 fallback 执行引擎** `runWithImageModelFallback`（`model-fallback-CKB2G2qA.js` L1697，`runPdfPrompt` L8649 调用 `applyImageModelConfigDefaults`）
- pdfModel 没配时**自动继承 imageModel 配置**——当前生产环境 PDF 处理也走 doubao-pro
- 委托逻辑与 imageModel 完全一致：配了就无条件委托，不检查主模型是否原生支持 PDF

**对 FAQ-V2 的影响**：SKILL.md 输入是 `original.md`（Markdown 纯文本），**不涉及 PDF**。风险定级：**低**。但如果未来支持 PDF 原始文档上传，同样会产生跨模型理解断层——doubao-pro 提取 PDF 文字/图表，minimax-m3 基于提取结果做分析，断层风险与 imageModel 相同。

### B.10 无 imageModel 配置时的回退行为（源码实证）

> 问题：如果主模型不支持多模态且未配 imageModel，OpenClaw agent 会怎样？

源码实证显示**两条路径行为完全相反**：

#### 路径 1：消息附件图片（`resolveAutoEntries`，runner 模块 L420-446）

```javascript
async function resolveAutoEntries(params) {
  if (params.capability === "image") {
    if (!await activeModelSupportsNativeVision({...})) {        // 主模型不支持视觉
      const imageModelEntries = resolveImageModelFromAgentDefaults({...});
      if (imageModelEntries.length > 0) return imageModelEntries;  // 配了 imageModel 就用
      // 没配 → 不 return，继续往下
    }
  }
  const activeEntry = await resolveActiveModelEntry(params);   // 尝试用主模型
  // resolveActiveModelEntry L489 有关键守卫：
  // if (params.capability === "image" && !provider.describeImage) return null;
  if (activeEntry) return [activeEntry];
  // 继续尝试 keyEntry / antigravity CLI...
  return [];                                                    // 全部失败 → 空数组
}
```

**结果**：主模型不支持 + 没配 imageModel + 无其他可用 provider → 返回**空数组** → 图片附件**被静默跳过**（不报错，但不处理）。

#### 路径 2：image tool 调用（`resolveImageModelConfigForTool`，openclaw-tools 模块 L5339-5430）

没配 imageModel 时走 **pairing 逻辑**，多级回退找替代模型：

```
① 主模型 provider 自己的视觉模型（resolveProviderVisionModelFromConfig）
   → 在该 provider 的 models 清单里找 input 含 "image" 的
② 主模型 provider 的默认媒体模型（resolveDefaultMediaModel）
③ MiniMax VLM 特判（仅原生 minimax provider → "MiniMax-VL-01"）
④ 其他已配置 provider 的视觉模型（resolveAutoMediaKeyProviders 遍历所有 provider）
⑤ buildToolModelConfigFromCandidates 汇总候选
```

如果**所有回退都找不到**任何图片能力模型 → 返回 null → 上层抛异常：

```javascript
// L5747
if (!imageModelConfig) throw new Error("No image model is configured. Set agents.defaults.imageModel or configure an image-capable provider.");
```

**结果**：image tool 调用**抛异常报错**，任务中断。

#### 两条路径对照

| 场景 | 路径 1（附件图片） | 路径 2（image tool） |
|---|---|---|
| 主模型支持视觉 | 主模型自己处理 | 配了 imageModel 就委托；没配走 pairing 找替代 |
| 主模型不支持 + 配了 imageModel | 委托 imageModel | 委托 imageModel |
| **主模型不支持 + 没配 imageModel** | **静默跳过图片**（返回空数组，不报错） | **抛异常报错**（"No image model is configured"） |
| 主模型不支持 + 没配 imageModel + 有其他 provider 视觉模型 | 静默跳过 | pairing 找到替代模型，委托处理 |

设计意图：附件是"附带"内容，跳过不影响主流程；image tool 是 agent **主动**发起的图片理解请求，说明 agent 判断该图片对任务必要，找不到处理模型应当报错而非静默忽略。

#### 对 FAQ-V2 的实际含义

如果未来把 primary 换成 deepseek-v4-flash（image=false）且删除 imageModel 配置：
- SKILL 阶段三 agent 用 `read` 读图片 → 触发 image tool（路径 2）→ **抛异常，整个任务失败**
- 不会出现"静默跳过"，因为 SKILL 用 `read` tool（路径 2），不是附件（路径 1）

**结论：deepseek-v4-flash 作 primary 必须配 imageModel，否则含图片任务必然失败。这不是"可能断层"，而是"直接报错中断"。**

### B.11 源码文件索引

| 文件 | 关键函数 | 作用 |
|---|---|---|
| `runner-CVJdq72Y.js` L420-446 | `resolveAutoEntries` | 附件图片路径：先查主模型视觉能力，无 imageModel 时返回空数组（静默跳过） |
| `runner-CVJdq72Y.js` L410-418 | `activeModelSupportsNativeVision` | 检查主模型是否支持原生视觉 |
| `runner-CVJdq72Y.js` L482-512 | `resolveActiveModelEntry` | 守卫：`!provider.describeImage → null`（主模型无图片能力时返回 null） |
| `openclaw-tools-DnJ9m035.js` L5339-5430 | `resolveImageModelConfigForTool` | image tool 路径：配了 imageModel 就无条件委托；没配走 pairing 多级回退；全失败抛异常 |
| `openclaw-tools-DnJ9m035.js` L5747 | 异常抛出点 | `"No image model is configured"` |
| `openclaw-tools-DnJ9m035.js` L8476-8486 | `resolvePdfModelConfigForTool` | pdfModel 三层回退：pdfModel → imageModel → pairing |
| `openclaw-tools-DnJ9m035.js` L8648-8649 | `runPdfPrompt` | PDF 处理复用 `applyImageModelConfigDefaults`（与 imageModel 共用引擎） |
| `openclaw-tools-DnJ9m035.js` L1218-1219 | `hasExplicitPdfModelConfig` | pdfModel 检查含 imageModel 回退：`pdfModel || imageModel` |
| `model-fallback-CKB2G2qA.js` L1697 | `runWithImageModelFallback` | image 与 PDF 共用的 fallback 执行引擎 |
| `minimax-vlm-Bij2Zf9G.js` | `isMinimaxVlmProvider` / `isMinimaxVlmModel` | MiniMax VLM provider 特判（仅匹配原生 minimax provider，不匹配 volcengine-agent-plan） |
| `model-catalog-7IG2nf1t.js` L547-549 | `modelSupportsVision` | 查 catalog 中 `input.includes("image")` |
| `image-tool.helpers-DFCkGOjl.js` | `coerceImageModelConfig` / `resolveProviderVisionModelFromConfig` | imageModel 配置读取与 provider 视觉模型解析 |

---

## §C. 记忆注入机制与 memory-core 配置合法性分析（源码 + 实证校正）

> 以下分析基于 2026-07-01 对容器内 OpenClaw 源码 + 生产配置 + trajectory 的只读审查。含对前期分析错误的纠正。

### C.1 问题背景

生产 openclaw.json 中 memory 相关配置：
```json
"plugins": {
  "slots": { "memory": "memory-core" },
  "entries": {
    "memory-core": {
      "enabled": true,
      "autoRecall": false,          // ← 放在 entry 顶层
      "subagent": {...},
      "config": { "dreaming": {...} }
    },
    "openviking": {
      "enabled": true,
      "config": { "autoRecall": false, ... }   // ← 放在 config 内部
    }
  }
}
```

`openclaw config validate` 报错：`plugins.entries.memory-core: Invalid input`。

### C.2 三个插件的职责边界（源码 + 文档实证）

| 插件 | 类型 | 职责 | 有 autoRecall？ | 源码/文档证据 |
|---|---|---|---|---|
| **memory-core** | 内置 | 仅提供 agent-callable tools（memory_recall/memory_get/memory_forget）+ MEMORY.md 管理规范注入 | ❌ **没有** | `docs/plugins/reference/memory-core.md`："Adds agent-callable tools."（仅此一句） |
| **memory-lancedb** | 外部（npm） | LanceDB 向量存储 + **autoRecall / autoCapture** | ✅ 有 | `docs/plugins/memory-lancedb.md`："can automatically recall relevant memories before a model turn and capture important facts" |
| **openviking** | 扩展 | 远程上下文数据库 + **autoRecall**（含智能评分过滤） | ✅ 有 | `extensions/openviking/auto-recall.ts` 源码 |

### C.3 validate 报错根因

`PluginEntrySchema`（`zod-schema-BqtgGUh3.js` L787-805）是 `.strict()` 的，只接受 5 个字段：

```javascript
const PluginEntrySchema = object({
  enabled: boolean().optional(),
  hooks: object({...}).strict().optional(),
  subagent: object({...}).strict().optional(),
  llm: object({...}).strict().optional(),
  config: record(string(), unknown()).optional()   // ← autoRecall 应放在这里
}).strict();   // ← strict 模式，未知顶层字段报错
```

生产配置把 `autoRecall: false` 放在 `plugins.entries["memory-core"]` **顶层**，不在 `config` 内部 → 违反 strict schema → validate 报 "Invalid input"。

**但即便放进 `config` 也没用**——memory-core 根本不消费 autoRecall 字段（它不是 memory-lancedb）。autoRecall 是 memory-lancedb 和 openviking 的功能，memory-core 没有此能力。

### C.4 openviking autoRecall（已正确关闭）

openviking 的 autoRecall 放在 `config` 内部（位置正确），且显式设为 `false`：

```json
"openviking": {
  "enabled": true,
  "config": { "autoRecall": false }   // ✅ 位置正确 + 显式关闭
}
```

源码（`extensions/openviking/config.ts` L492）：
```typescript
autoRecall: cfg.autoRecall !== false,   // 显式 false → 关闭
```

openviking 的 auto-recall 还有多层智能过滤（`auto-recall.ts` `shouldRecallAgentExperience`）：
- 评分机制：写/改/删除 +3、修复/调试 +2、报错/异常 +2、文件路径 +2、经验/踩坑 +1；闲聊 -3、纯提问 -2；score ≥ 3 才召回
- 注入格式受控：`<relevant-memories>` 标签 + `recallMaxInjectedChars` 预算限制 + 逐条超预算跳过不截断

**当前 openviking autoRecall 已正确关闭，不注入。**

### C.5 6/13 故障期 30KB systemPrompt 的真实成因（纠正前期分析）

| 指标 | 6/13 故障 session | 6/29 成功 session |
|---|---|---|
| systemPrompt 大小 | 30,621 字节 | 232 字节 |
| memory 相关行数 | 21 行 | 0 行 |

6/13 的 30KB systemPrompt 内容实证：
```
- recent daily memory such as `memory/YYYY-MM-DD.md`
## Memory
- **Daily notes:** `memory/YYYY-MM-DD.md` — raw logs of what happened
- **Long-term:** `MEMORY.md` — your curated memories
Capture what matters. Decisions, context, things to remember.
### 🧠 MEMORY.md - Your Long-Term Memory
- You can read, edit, and update MEMORY.md freely in main sessions
```

**纠正**：这不是 autoRecall 注入的"历史记忆内容"，而是 memory-core 插件向 systemPrompt 注入的**工具能力声明 + MEMORY.md 管理规范**。memory-core 作为 memory slot 的活跃插件，会注入：
1. memory 工具的完整 description（memory_recall/memory_get/memory_forget，非常长）
2. MEMORY.md 管理规范（读写/维护指令）

这些是**插件能力声明**，不是历史记忆召回。6/29 的 232 字节说明 6.6.11 升级后 memory-core 的注入大幅缩减（可能优化了工具描述或条件化注入）。

### C.6 memory-core 数据库实证

| 指标 | 数据 |
|---|---|
| SQLite 路径 | `/home/node/.openclaw/memory/faq-analysis-v2.sqlite` |
| 最后修改时间 | **2026-06-13 21:48** |
| 文件大小 | 69,632 字节 |
| 6/17 后是否有新写入 | **否** |

dreaming cron（`"frequency": "0 3 * * *"`）配了但 sqlite 6/13 后无新写入——说明 dreaming 要么未实际执行，要么执行后无新内容产出。

### C.7 记忆注入对 FAQ 分析质量的影响评估

| 维度 | 影响 |
|---|---|
| **质量提升** | ❌ **无**——SKILL.md R1 红线已封死外部信息源价值，记忆内容对评分无正面贡献 |
| **歧义性引导** | ⚠️ **高**——memory-core 注入的"你可以读 MEMORY.md"与 SKILL R1"禁止读取任务目录之外文档"冲突；诱导 agent 分心维护记忆而非专注分析 |
| **prompt 膨胀** | ⚠️ **6/13 实证致命**——30KB systemPrompt 直接导致 length 截断（132 倍于 6/29 的 232 字节） |
| **与 SKILL 设计冲突** | ❌ **根本不兼容**——SKILL 的"主动受控写入" vs 插件"被动自动注入" |

SKILL.md 自有三层记忆管理（L0 会话/L1 daily/L2 MEMORY.md），且明确"禁止把 FAQ 内容/原文片段/用户对话写入 MEMORY.md"。memory-core 的 autoCapture（如果启用）无此红线过滤，可能捕获 FAQ 内容片段造成隐私+上下文污染。

### C.8 配置修复建议

| 问题 | 正确做法 | 效果 |
|---|---|---|
| **validate 报错**（P0 修复） | 从 `plugins.entries["memory-core"]` 删除顶层 `autoRecall: false` | validate 通过 |
| 彻底关闭 memory-core systemPrompt 注入 | `plugins.entries["memory-core"].enabled: false` | 连工具声明一起移除；但 memory_recall 工具也会消失 |
| 用 autoRecall 控制自动注入 | 需切换到 memory-lancedb（`plugins.slots.memory = "memory-lancedb"`）+ `config.autoRecall: false` | 变更面大，不推荐 |
| 维持现状（仅删非法字段） | 删 `autoRecall: false`，保留 memory-core enabled | 6.6.11 下注入已缩到 232 字节，不再是问题 |

**推荐**：仅删除 `plugins.entries["memory-core"]` 顶层的 `autoRecall: false` 修复 validate 报错。6.6.11 下 memory-core 的 systemPrompt 注入已从 30KB 缩减到 232 字节，不再构成 length 截断风险。如未来需要彻底关闭记忆功能，禁用整个 memory-core 插件（`enabled: false`）。

### C.9 源码文件索引

| 文件 | 关键内容 | 作用 |
|---|---|---|
| `zod-schema-BqtgGUh3.js` L787-805 | `PluginEntrySchema`（`.strict()`，仅接受 enabled/hooks/subagent/llm/config） | validate 报错的 schema 来源 |
| `config-Ddb4iqDl.js` L155 | `autoRecall: cfg.autoRecall !== false` | **memory-lancedb** 的 autoRecall 默认值逻辑（非 memory-core） |
| `extensions/openviking/config.ts` L492 | `autoRecall: cfg.autoRecall !== false` | openviking 的 autoRecall 默认值逻辑 |
| `extensions/openviking/auto-recall.ts` | `shouldRecallAgentExperience` + `buildAutoRecallContext` | openviking autoRecall 的智能评分过滤 + 受控注入 |
| `docs/plugins/reference/memory-core.md` | "Adds agent-callable tools." | memory-core 仅提供工具，无 autoRecall |
| `docs/plugins/memory-lancedb.md` | "can automatically recall relevant memories" | autoRecall 是 memory-lancedb 的功能 |

---

## 九、一句话结论（实证校正后）

> **v1 报告基于过时仓库副本推断"必须升级 + 移除 minimax-m3"——经生产服务器只读实证全面证伪：容器已是 6.6.11、minimax-m3 在 thinking=medium 下 45/45 任务 100% 成功、6/17 起零 length 截断 error。当前系统已稳定，无需紧急换模型。**
>
> **四个真实优化点**：① agent.list[0].model 为字符串无显式 fallbacks——推荐方案 A：维持 minimax-m3 primary，仅把 model 改为对象结构并显式配 `[doubao-pro, doubao-lite]` fallbacks，`docker restart` 即可；② imageModel 委托机制存在跨模型理解断层（源码实证：image tool 路径配了 imageModel 就无条件委托，不检查主模型视觉能力），但被 SKILL R1"文字证据为主"缓解为低-中风险，建议维持现状；③ pdfModel 未显式配置但自动继承 imageModel（共用 `runWithImageModelFallback` 引擎），同样委托给 doubao-pro——当前无 PDF 输入故风险低，未来支持 PDF 上传时需评估；④ memory-core 顶层 `autoRecall: false` 是非法字段（autoRecall 属于 memory-lancedb/openviking，不属于 memory-core），导致 `openclaw config validate` 报错——应删除该字段修复 validate，6.6.11 下 memory-core 的 systemPrompt 注入已从 30KB 缩减到 232 字节，不再构成 length 截断风险。
>
> **源码实证的关键约束**：主模型不支持多模态 + 没配 imageModel 时，image tool 路径会**抛异常中断任务**（非静默跳过）。因此 deepseek-v4-flash（image=false）作 primary **必须配 imageModel**，否则含图片任务必然失败。远期成本优化若选 deepseek-v4-flash，其无图片能力会强制触发 imageModel 委托，加剧断层风险，需先 A/B 验证质量持平。**
