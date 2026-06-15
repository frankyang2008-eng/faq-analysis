# FAQ 分析分批处理 + 断点续传 设计方案

> 版本: v1.0 | 日期: 2026-06-15 | 状态: 待 Review

---

## 一、背景与动机

### 1.1 当前问题

| 问题 | 现象 | 根因 |
|---|---|---|
| `stopReason=length` 截断 | Agent 一次性发出 8-9 个 tool call，达到模型 max_output_tokens 上限后被截断，`payloads=0`，任务失败 | 阶段二要求 Agent 一次性处理全部 51 题，上下文过大，模型倾向批量 tool call |
| 指令遵循不稳定 | SKILL.md 写了"每 turn 最多 2 个 tool"，但 minimax-m3 不遵守 | prompt 级约束不是框架级硬限制 |
| 失败后无恢复 | 截断后任务进入 `analyzing` 状态并最终超时，用户需手动放弃重试 | 无中间状态持久化，已分析的结果全部丢失 |

### 1.2 方案选择

| 方案 | 复杂度 | 风险 | 结论 |
|---|---|---|---|
| Sub-agent 并行（4 个子 agent 各分析 1/4） | 高 | 5 个 agent 协调、合并算法、错误恢复 | ❌ 过度设计 |
| 换模型（minimax-m3 → doubao-seed-2.0-lite） | 低 | 模型稳定性不确定 | ⚠️ 治标不治本 |
| **单 Agent 分批 + 断点续传** | 低 | Agent 不遵守分批指令时退化为当前行为 | ✅ 采纳 |

### 1.3 核心思路

让 Agent 自己管理分批逻辑：每批处理 15 题 → 写中间结果文件 → 更新 checkpoint → 继续下一批。通过**缩小每轮的上下文窗口**，自然控制 tool call 数量，避免 `stopReason=length`。

---

## 二、架构设计

### 2.1 整体流程

```
┌──────────────────────────────────────────────────────────────┐
│                      runAnalysis()                            │
│  不变：配置获取 → session 生成 → CLI 执行 → 输出轮询          │
│  微调：初始消息加 --batch-size 15；nudge 消息读 checkpoint    │
└──────────────────────────────────────────────────────────────┘
                              │
                              ▼
┌──────────────────────────────────────────────────────────────┐
│                    Agent (faq-analysis-v2)                    │
│                                                              │
│  阶段一：结构映射（不变）                                      │
│    read original.md + faq.md + meta.json                     │
│                                                              │
│  阶段二：分批逐条核对（🆕 核心改动）                           │
│    ┌─────────────────────────────────────────┐               │
│    │ 1. 读 output/.checkpoint → 起始题号      │               │
│    │ 2. 取下一批（≤15 题）                    │               │
│    │ 3. grep original.md 定位章节             │               │
│    │ 4. 逐题对比分析（评分 + 理由 + 证据）     │               │
│    │ 5. 写 output/batch-{NN}.json             │               │
│    │ 6. 更新 output/.checkpoint               │               │
│    │ 7. 重复 2-6 直到全部完成                  │               │
│    └─────────────────────────────────────────┘               │
│                                                              │
│  阶段三：图片审核（不变）                                      │
│                                                              │
│  阶段四：输出（微调）                                          │
│    合并 batch-*.json → 生成最终 3 个文件                       │
│    Turn 1: write revised-faq.md                              │
│    Turn 2: write analysis-report.md                          │
│    Turn 3: write score-summary.json                          │
│    Turn 4: 自检（R7 题数一致性）                              │
└──────────────────────────────────────────────────────────────┘
```

### 2.2 上下文窗口对比

```
当前方式（一次性 51 题）:
┌────────────────────────────────────────────────────────────┐
│ system prompt │ SKILL.md │ original.md(全文) │ faq.md(全文) │
│ 51 题分析上下文（评分 + 理由 + 证据 × 51）                  │
└────────────────────────────────────────────────────────────┘
→ 上下文巨大 → 模型倾向一次性发 9 个 tool call → length 截断

分批方式（每批 15 题）:
┌────────────────────────────────────────────────────────────┐
│ system prompt │ SKILL.md │ 当前批 15 题 │ 上批结果摘要      │
└────────────────────────────────────────────────────────────┘
→ 上下文极小 → 模型只需 2-3 个 tool call → 几乎不可能截断
```

---

## 三、数据结构设计

### 3.1 checkpoint 文件

**路径**: `{task-dir}/output/.checkpoint`

**格式**: 纯文本，一个整数

```
12
```

**语义**: 最后**已完成并写入 batch 文件**的题号。0 或文件不存在表示尚未开始。

**读写规则**:
- 仅在成功写入 `batch-{NN}.json` 后更新
- 原子写入：先写临时文件，再 rename
- 读取失败（文件不存在/格式错误）→ 视为 0

### 3.2 batch-NN.json

**路径**: `{task-dir}/output/batch-{NN}.json`

**NN**: 两位数批次号，从 01 开始递增（01, 02, 03, 04）

**Schema**:

```json
{
  "protocol_version": 1,
  "batch": 1,
  "question_range": [1, 15],
  "status": "completed",
  "started_at": "2026-06-15T10:00:00Z",
  "completed_at": "2026-06-15T10:02:30Z",
  "results": [
    {
      "q_number": 1,
      "score": 1,
      "reason": "答案与original.md §3.2 完全一致",
      "evidence": "original.md §3.2 第2段：'部件号为 ABC-123'",
      "revised_answer": null,
      "image_issues": []
    },
    {
      "q_number": 2,
      "score": 2,
      "reason": "参数微差：FAQ 写 5.0mm，原文 §4.1 为 5.2mm",
      "evidence": "original.md §4.1 表格第3行",
      "revised_answer": "修正为 5.2mm",
      "image_issues": []
    }
  ]
}
```

**字段说明**:

| 字段 | 类型 | 必填 | 说明 |
|---|---|---|---|
| `protocol_version` | int | ✅ | 固定为 1 |
| `batch` | int | ✅ | 批次号，从 1 开始 |
| `question_range` | [int, int] | ✅ | 本批处理的题号范围（闭区间） |
| `status` | string | ✅ | `completed` / `partial`（异常中断时） |
| `started_at` | ISO8601 | ✅ | 批次开始时间 |
| `completed_at` | ISO8601 | ✅ | 批次完成时间 |
| `results` | array | ✅ | 分析结果数组 |
| `results[].q_number` | int | ✅ | 题号 |
| `results[].score` | 1/2/3 | ✅ | 评分 |
| `results[].reason` | string | ✅ | 评分理由（≤50 字） |
| `results[].evidence` | string | ✅ | 原文证据（含 §章节号） |
| `results[].revised_answer` | string/null | ✅ | 修订后的答案（score=1 时为 null） |
| `results[].image_issues` | array | ✅ | 图片相关问题列表 |

### 3.3 最终产物（不变）

| 文件 | 格式 | 生成方式 |
|---|---|---|
| `revised-faq.md` | Markdown | 合并所有 batch 的 `revised_answer` |
| `analysis-report.md` | Markdown | 汇总所有 batch 的统计 + 逐题详情 |
| `score-summary.json` | JSON | 汇总所有 batch 的评分分布 |

---

## 四、通信协议

### 4.1 初始消息（后端 → Agent）

```
/skill faq-analysis --task-dir {task-dir} --batch-size 15

重要提醒：
- 请严格基于 original.md 内容进行分析
- 禁止使用外部知识
- 采用分批处理模式，每批最多 15 题
- 每完成一批必须写入 batch-{NN}.json 并更新 .checkpoint
- 所有三个输出文件（revised-faq.md、analysis-report.md、score-summary.json）都必须生成
```

### 4.2 Nudge 消息（后端 → Agent）

```
请读取 output/.checkpoint 确认当前进度。
如果 .checkpoint 显示未全部完成，请继续分析下一批题目。
如果分析已完成，请确保所有输出文件已写入。
```

### 4.3 API 响应（后端 → 前端）

```json
{
  "success": true,
  "task": { "...": "..." },
  "output": {
    "hasOutput": true,
    "complete": false,
    "files": ["batch-01.json", "batch-02.json"],
    "missing": ["revised-faq.md", "analysis-report.md", "score-summary.json"],
    "coverage": null
  },
  "scoreSummary": null,
  "checkpoint": {
    "completedQuestions": 30,
    "totalQuestions": 51,
    "currentBatch": 2,
    "totalBatches": 4,
    "progressPercent": 58.8
  }
}
```

---

## 五、改动清单

### 5.1 SKILL.md（核心改动）

**文件**: `skills/faq-analysis/SKILL.md`

**改动**: 阶段二从"一次性全量"改为"分批循环 + checkpoint"

**改动前**（~30 行）:
```markdown
### 阶段二：逐条核对（核心阶段）
对 FAQ 中的每一个问题：
  对每一题 q_i：
    1. 定位 → 2. 提取证据 → 3. 比对 → 4. 评分
```

**改动后**（~70 行）:
```markdown
### 阶段二：分批逐条核对（核心阶段）

**批次大小**：从 --batch-size 参数读取，默认 15 题/批。

**流程**：

1. 读取 `output/.checkpoint`：
   - 文件不存在或内容为 0 → 从 Q1 开始
   - 内容为 N → 从 Q(N+1) 开始（前 N 题已完成）
   - 内容 ≥ 总题数 → 跳过阶段二，直接进入阶段三

2. 取下一批（最多 batch-size 题，从当前起始题号开始）：
   a. 对批内每道题，grep original.md 定位答案来源章节
   b. 逐题对比分析（评分 1/2/3 + 理由 ≤50 字 + 证据含 §章节号）
   c. 将本批结果写入 `output/batch-{NN}.json`（严格按 batch schema）
   d. 更新 `output/.checkpoint` = 本批最后完成的题号
   e. 如果本批是最后一批（剩余题数 ≤ batch-size），标记为最终批

3. 重复步骤 2 直到全部题目完成

4. 合并所有 `output/batch-*.json` → 内存中的完整结果集

**batch-NN.json 写入规则**：
- NN 为两位数（01, 02, 03, 04）
- 必须包含 protocol_version、batch、question_range、status、results
- 每道题的 evidence 必须包含 §章节号
- 写入后立即 exec cat 验证 JSON 有效性

**断点续传规则**：
- 每次启动（包括 nudge 后重新开始）必须先读 .checkpoint
- 如果 .checkpoint 显示已完成全部题目，跳过阶段二
- 如果某批写入失败（JSON 无效），删除该 batch 文件，回退 .checkpoint，重试该批

**评分规则**（不变）：
| 分 | 触发条件 |
|---|---|
| 1 | 答案与 original.md 逐字一致；技术参数 100% 匹配 |
| 2 | 答案基本对，但有参数微差/表述歧义/信息不完整 |
| 3 | 答案错误/超出 original.md 范围/编造内容 |

**每 5 题自检**（仅在 thinking 中进行，不触发 tool call）
```

### 5.2 openclawRunner.js

**文件**: `src/services/openclawRunner.js`

**改动点**:

| 位置 | 改动 | 行数 |
|---|---|---|
| `buildCommand()` L384 | 初始消息加 `--batch-size 15` | 1 |
| `buildNudgeMessage()` L89-97 | nudge 消息改为读 checkpoint | ~5 |

### 5.3 fileManager.js

**文件**: `src/services/fileManager.js`

**新增函数**:

```javascript
/**
 * 读取 checkpoint 文件
 * @returns {number} 最后完成的题号，0 表示未开始
 */
async readCheckpoint(taskId) {
  const checkpointPath = path.join(this.dataDir, taskId, 'output', '.checkpoint');
  try {
    const content = await fsPromises.readFile(checkpointPath, 'utf-8');
    const num = parseInt(content.trim(), 10);
    return Number.isFinite(num) && num >= 0 ? num : 0;
  } catch (e) {
    if (e.code === 'ENOENT') return 0;
    throw e;
  }
}

/**
 * 计算分批进度信息
 */
async getBatchProgress(taskId) {
  const outputDir = path.join(this.dataDir, taskId, 'output');
  let completedQuestions = 0;
  let totalQuestions = 0;
  let currentBatch = 0;
  let totalBatches = 0;

  try {
    completedQuestions = await this.readCheckpoint(taskId);
  } catch (_) { /* ignore */ }

  try {
    const faqPath = path.join(this.dataDir, taskId, 'faq.md');
    const faqContent = await fsPromises.readFile(faqPath, 'utf-8');
    const matches = faqContent.match(/^(?:###|##)\s/gm);
    totalQuestions = matches ? matches.length : 0;
  } catch (_) { /* ignore */ }

  if (totalQuestions > 0) {
    const BATCH_SIZE = 15;
    totalBatches = Math.ceil(totalQuestions / BATCH_SIZE);
    currentBatch = Math.min(Math.floor(completedQuestions / BATCH_SIZE) + 1, totalBatches);
  }

  return {
    completedQuestions,
    totalQuestions,
    currentBatch,
    totalBatches,
    progressPercent: totalQuestions > 0
      ? Math.round((completedQuestions / totalQuestions) * 1000) / 10
      : 0
  };
}
```

**checkOutput 兼容**: 无需改动。`checkOutput` 仍以 3 个最终文件为准判断 `complete`，batch 文件不影响完成判定。

### 5.4 crud.js

**文件**: `src/routes/tasks/crud.js`

**改动**: GET /:taskId 响应中新增 `checkpoint` 字段

```javascript
// 在 res.json 之前新增
const checkpoint = await fileManager.getBatchProgress(req.params.taskId);
res.json({ success: true, task: meta, output, scoreSummary, checkpoint });
```

### 5.5 app.js + index.html

**文件**: `public/js/app.js` + `public/index.html`

**改动**:

| 位置 | 改动 | 行数 |
|---|---|---|
| `app.js` data | 新增 `taskProgress` 字段 | 1 |
| `app.js` startPolling | 解析 `checkpoint` 更新 `taskProgress` | ~5 |
| `app.js` selectTask | 重置 `taskProgress` | 1 |
| `index.html` | analyzing 状态下展示进度条 | ~8 |

---

## 六、错误处理

### 6.1 错误场景与处理

| 场景 | 检测方式 | 处理 |
|---|---|---|
| batch-NN.json 写入失败（0 字节） | exec cat 验证 | 删除该文件，回退 .checkpoint，重试该批 |
| batch-NN.json JSON 无效 | exec python3 -m json.tool 验证 | 同上 |
| .checkpoint 损坏（非数字） | parseInt 返回 NaN | 视为 0，从 Q1 重新开始 |
| 某批中途 stopReason=length | Agent 返回 error | .checkpoint 未更新，下次 nudge 时从断点继续 |
| 合并时题号跳跃 | R7 自检：题数不一致 | 报告差异，标记需人工复核 |
| 合并时题号重复 | R7 自检：题数不一致 | 取 score 最低的（最保守） |

### 6.2 重试机制

```
Agent 启动 → 读 .checkpoint → 从断点继续
     │
     ▼
处理下一批（15 题）
     │
     ├─ 成功 → 写 batch-NN.json → 更新 .checkpoint → 继续
     │
     └─ 失败 → .checkpoint 未更新
                  │
                  ▼
            下次 nudge/重试 → 读 .checkpoint → 从同一断点重新开始
```

**关键设计**: checkpoint 只在成功写入 batch 文件后才更新，确保失败时不会跳过题目。

---

## 七、测试计划

### 7.1 单元测试

| 测试 | 文件 | 覆盖 |
|---|---|---|
| `readCheckpoint` 正常读取 | fileManager.test.js | 文件存在且内容有效 |
| `readCheckpoint` 文件不存在 | fileManager.test.js | 返回 0 |
| `readCheckpoint` 内容非法 | fileManager.test.js | 返回 0 |
| `getBatchProgress` 正常计算 | fileManager.test.js | 验证百分比、批次号 |
| `getBatchProgress` FAQ 文件不存在 | fileManager.test.js | 返回 0/0 |
| `checkOutput` 兼容 batch 文件 | fileManager.test.js | batch 文件不影响 complete 判定 |

### 7.2 集成测试

| 测试 | 覆盖 |
|---|---|
| 小文件（<15 题）单批完成 | 验证 1 个 batch 文件 + 3 个最终产物 |
| 中文件（30 题）两批完成 | 验证 2 个 batch 文件 + checkpoint 更新 |
| 大文件（51 题）四批完成 | 验证 4 个 batch 文件 + 合并正确性 |
| 断点续传：模拟中途失败后 nudge | 验证从 checkpoint 继续，不重复分析 |
| 合并正确性：题数一致性 | 验证 R7 自检通过 |

### 7.3 回归测试

| 测试 | 确保 |
|---|---|
| 全量 282 测试通过 | 现有功能不受影响 |
| 手动触发一次完整分析 | 端到端验证 |

---

## 八、风险与缓解

| 风险 | 概率 | 影响 | 缓解措施 |
|---|---|---|---|
| Agent 不遵守分批指令，仍一次性处理 | 🟡 中 | 退化为当前行为，无破坏性 | SKILL.md 中强调"每批必须写 batch 文件后才能继续"；nudge 消息引导读 checkpoint |
| checkpoint 与实际进度不一致 | 🟢 低 | 漏题或重复分析 | 只在成功写入 batch 文件后更新 checkpoint；R7 自检捕获不一致 |
| batch 文件格式不符合 schema | 🟡 中 | 合并时解析失败 | 写入后立即 exec 验证 JSON；合并时容错处理 |
| 合并算法遗漏题目 | 🟢 低 | 最终报告不完整 | R7 自检：题数一致性校验 |
| 前端进度条与实际不同步 | 🟢 低 | 用户看到过期进度 | 10 秒轮询自动刷新 |

---

## 九、实施步骤

| 步骤 | 内容 | 预估改动 | 验证方式 |
|---|---|---|---|
| 1 | 修改 SKILL.md 阶段二 | ~40 行 | 语法检查 |
| 2 | 修改 openclawRunner.js 消息 | ~5 行 | 单元测试 |
| 3 | 新增 fileManager checkpoint 函数 | ~30 行 | 单元测试 |
| 4 | 修改 crud.js 返回 checkpoint | ~10 行 | 集成测试 |
| 5 | 修改前端进度条 | ~20 行 | 手动验证 |
| 6 | 全量回归测试 | - | 282/282 |
| 7 | 部署 + 端到端验证 | - | 触发一次完整分析 |

---

## 十、回滚方案

如需回滚，只需：

1. 恢复 SKILL.md 阶段二为原始版本
2. 移除 `buildCommand` 中的 `--batch-size 15`
3. 移除 `buildNudgeMessage` 中的 checkpoint 引用
4. 移除 `crud.js` 中的 `checkpoint` 字段
5. 移除前端进度条 UI

**回滚成本**: ~5 分钟，无数据迁移，无数据库变更。

---

## 十一、附录

### A. 与 Sub-agent 方案对比

| 维度 | Sub-agent 并行 | 单 Agent 分批 |
|---|---|---|
| 代码改动量 | ~300 行 + 新增 agent 定义 | ~105 行 |
| 新增文件 | 3-4 个 | 0 个 |
| 失败概率 | 任一子 agent 失败 → 整体受影响 | 单批失败 → 重试该批 |
| 上下文控制 | 子 agent 仍需加载完整 original.md | 每批仅 15 题上下文 |
| 调试难度 | 5 个 trajectory 交叉排查 | 1 个 trajectory 线性可读 |
| 速度 | 并行 4x（理论） | 串行 1x |
| 模型要求 | 需要稳定模型（当前不满足） | 当前模型即可验证 |

### B. 未来扩展

当 FAQ 规模增长到 100+ 题时，可在本方案基础上叠加 Sub-agent 并行：

```
主 Agent 分片（4 份）
  ├─ Worker 1: 分批处理 Q1-25（每批 15 题）
  ├─ Worker 2: 分批处理 Q26-50
  ├─ Worker 3: 分批处理 Q51-75
  └─ Worker 4: 分批处理 Q76-100
```

每个 Worker 内部仍使用分批 + checkpoint 机制，主 Agent 合并 4 份最终结果。这是"分批"和"并行"的正交组合，互不冲突。
