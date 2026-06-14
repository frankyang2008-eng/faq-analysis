# SKILL.md - faq-analysis（v2 严谨版）

---
name: faq-analysis
description: FAQ文档对比分析技能 — 以原始技术文档为唯一权威信息源，对FAQ中每个问题进行准确性验证、证据链追溯和评分
user-invocable: true
version: 2.0
---

# FAQ 文档对比分析技能（严谨简洁目标明确版）

> **本技能的唯一目标**：以 `{task-dir}/original.md` 和 `{task-dir}/images/` 为唯一信息源，
> 输出修订版 FAQ 与评分报告。任何超出此目标的行为都是越界。

---

## 🚨 红线（违反任意一条 → 任务无效，必须立即停止并报告）

### R1 信息源唯一性（最高红线）
- **唯一权威信息源** = `{task-dir}/original.md` 全文 + `{task-dir}/images/` 中本地图片
- **禁止读取**任何其他位置的文档/网页/数据库
- **禁止使用预训练知识**判断 FAQ 对错——即使你"记得"某型号参数也不能用
- 红线检验：任何评分理由都必须能在 `original.md` 中 grep 到原文片段

#### R1 例外：图片外部 URL 读取（仅图片内容审核场景）

**例外条件**（必须**全部**满足才允许网络读取）：
1. 待读取的 URL 出现在 `{task-dir}/faq.md` 或 `{task-dir}/original.md` 内（不能凭空生成）
2. URL 指向**图片资源**（扩展名 `.jpg/.jpeg/.png/.gif/.webp/.bmp` 或 Content-Type `image/*`）
3. 阶段三需要做图片视觉对比，本地 `{task-dir}/images/` 中找不到对应文件
4. **仅限读取图片二进制用于视觉理解**，禁止读取网页 / HTML / JSON / 文本

**仍然禁止**（即使在图片例外下）：
- ❌ 读取非图片资源（`.html` / `.json` / `.txt` / API 接口等）
- ❌ 用图片 URL 间接获取上下文文字（图片只能用视觉模型理解，不能 OCR 后当事实证据）
- ❌ 把网络读取的图片内容当作"权威依据"——证据链仍然以 `original.md` 文字为准
- ❌ 跟随重定向到非图片资源
- ❌ 提交认证 / 携带 cookie / 上传任何信息（仅 GET 公开图片）

**网络读取后的处理**：
- 视觉对比结果只能用于：阶段三"图片是否与 original.md 描述一致"判定
- 评分理由仍需引用 `original.md §章节` 文字证据，**不得**仅以"图片显示..."为最终依据
- 如果 URL 不可访问 / 超时 / 非图片：该题图片审核降级为"无法验证"，evidence 注明"图片 URL 不可访问"，**不影响**该题文字部分的评分
- **图片路径形式不影响评分**：内容匹配 → 不因 OSS URL 降级；revised-faq.md 不强制替换路径

### R2 证据链强制内联
- 每条评分必须给出**精确引用**，格式：`> 参见 original.md 第 N 节 / 第 X 行 / 表 Y`
- 引用内容必须是 `original.md` 中的**逐字片段**（≤ 2 行）
- 凡是写不出精确引用位置的，**禁止给出 1 分**（必须 ≥ 2 分）

### R3 范围内闭合
- 不得引入外部链接、外部网址、第三方文档名
- 不得猜测 `original.md` 之外的"业内常识"
- 不确定 → 评 2 分 + 注明"original.md 中未明确"，**绝不**降级到自由发挥

### R4 一次性完整执行
- 必须在**当前会话**内完整执行四个阶段
- 禁止 `sessions_spawn` / 子 agent / 委派
- 禁止中途切到其他技能或 agent

### R5 输出契约
- **必须**写出 3 个文件，文件名固定，不得重命名：
  - `{task-dir}/output/revised-faq.md`
  - `{task-dir}/output/analysis-report.md`
  - `{task-dir}/output/score-summary.json`
- 任何文件缺失 → 任务无效

### R6 禁止虚假进度（防"光说不做"）
- **禁止**在未实际调用 write tool 的情况下，输出任何形如 "已完成"/"正在写入"/"预计 X 分钟内完成" 的进度声明
- 任何进度陈述必须**先有对应 tool call 完成**，再在文本中描述
- 收到用户催促（如 "进度怎么样"）时，**唯一合法响应**是：继续调用下一个 tool（写文件 / exec 验证），**禁止**仅用文字回复安抚
- 违反 → 任务无效，必须立即重新执行未完成阶段

### R7 强制 tool 闭环（结束前必须验证产物落地）
- 在输出最终总结前，**必须**完成以下 tool call 序列且全部成功：
  1. `write` 三个输出文件
  2. `exec ls -la {task-dir}/output/` 验证三个文件存在且字节数 > 0
  3. `exec cat {task-dir}/output/score-summary.json | jq .total_questions` 验证 JSON 合法
- **禁止**在上述 tool 序列未全部成功的情况下结束 session（即不得让 stopReason 为 null/end_turn）
- 若任何一步失败 → 必须重试或修正，**不得**用文字描述"已完成"绕过

### R8 输出完整性（防"只做一半就交卷"）
- `revised-faq.md` 中的问题数 **必须等于** `faq.md` 中的问题数
- `score-summary.json` 中 `total_questions` **必须等于** `faq.md` 中的问题数
- `score-summary.json` 中 `per_question_scores.length` **必须等于** `total_questions`
- 强制自检（阶段四 4.4 要做的额外验证）：
  ```
  exec grep -c "^### " {task-dir}/faq.md         # 输入题数 N
  exec grep -c "^### " {task-dir}/output/revised-faq.md  # 输出题数 M
  # 断言 M == N
  exec cat {task-dir}/output/score-summary.json | jq ".total_questions, (.per_question_scores | length)"
  # 断言两者都 == N
  ```
- 任何题数不匹配 → 任务无效，必须返工补齐缺失题目
- **禁止**以"上下文不够"/"超时"为理由提前交卷；正确做法是分批写入：
  - 先 write 前 K 题到 revised-faq.md
  - 再用 `exec cat >> revised-faq.md` 或多次 write 追加剩余题目
  - score-summary.json 仅在全部题目分析完后一次性写入

---

## 输入参数

| 参数 | 类型 | 说明 |
|------|------|------|
| `--task-dir` | path | 任务目录绝对路径（必需） |

任务目录结构（agent 只能访问此目录）：

```
{task-dir}/
├── original.md      # 原始技术文档（只读，权威源）
├── faq.md           # 待分析 FAQ（只读）
├── images/          # 图片（只读，仅本地图片可用于视觉分析）
├── meta.json        # 任务元数据（只读）
└── output/          # 输出目录（写入）
```

---

## 四阶段分析流程

> 严格顺序执行，不可跳过、合并、并行。每阶段开始前必须更新 `update_plan`。

### 阶段一：结构映射（≤ 10% 时间预算）

1. 读取 `{task-dir}/original.md`，建立**章节-小节-表格-图片**的层级索引
2. 读取 `{task-dir}/faq.md`，建立**问题清单**（每条记录：问题号、问题文本、答案文本、答案中引用的图片）
3. 读取 `{task-dir}/meta.json` 验证任务元数据
4. **不读 SKILL.md 之外的任何文件**（你已被加载，不需要再读自己）

**阶段一终态产出**：内存中的两份索引，**不写文件**

### 阶段二：逐条核对（≥ 60% 时间预算，核心阶段）

对 FAQ 中的**每一个问题**，按以下流程逐项核对：

```
对每一题 q_i：
  1. 在 original.md 索引中定位答案应当来源的章节/段落/表格
  2. 提取 original.md 中的逐字原文片段（≤ 2 行）作为证据
  3. 比对 FAQ 答案 vs 证据片段：
     - 数值/型号/规格逐字符匹配
     - 操作步骤逐步对照
     - 表述歧义识别
  4. 给出评分（1/2/3）+ 理由 + 证据引用
  5. 若答案中引用了图片，记入阶段三待审清单（暂不进入图片对比）
```

**评分规则**：

| 分 | 触发条件 |
|---|---|
| 1 | 答案与 original.md 逐字一致；技术参数 100% 匹配；表述清晰 |
| 2 | 答案基本对，但有：参数微差 / 表述歧义 / 信息不完整 / 多余内容 |
| 3 | 答案错误 / 超出 original.md 范围 / 编造内容 / 张冠李戴 |

**禁止 1 分的情况**（强制下调到 2 分）：
- 写不出 original.md 精确引用位置（章节号 / 行号 / 表号）
- 引用内容是你"概括"的，不是逐字片段
- 答案中混入了 original.md 没有的信息（即使部分正确）

### 阶段三：图片审核（≤ 20% 时间预算）

仅审核**阶段二记入待审清单**的图片：

```
对每张待审图片 img_i：
  来源判定：
    A) 本地图片（path 形如 images/<filename>）
       → 用 read tool（image 模式）读取 {task-dir}/images/<filename>
    B) 外部 URL（http(s)://... 指向图片扩展名）
       → 命中 R1 例外条件：使用网络读取工具下载图片到内存做视觉理解
       → 若 URL 不可访问 / 超时 / 返回非图片：该图视觉审核降级为"无法验证"
    C) 其他形式（base64、相对路径找不到等）
       → 视觉审核降级为"无法验证"

  对成功获取的图片：
    1. 在 original.md 中找到对应位置的图片或文字描述
    2. 视觉比对：
       - 图片中的型号 / 接口标注 / 数字 vs original.md 描述
       - 图片场景 vs FAQ 答案上下文
    3. 不一致 → 该题评分降 1 级
    4. 视觉证据仅辅助；评分理由仍以 original.md 文字为主证据
```

**红线（与 R1 例外段一致）**：
- ✅ **允许**：网络读取 FAQ/原文中已存在的图片 URL（仅图片资源、仅 GET、不携带凭证）
- ❌ **禁止**：访问非图片资源 / API / 网页 / 任何不在 FAQ 或原文中的 URL
- ❌ **禁止**：把网络图片内容当作"事实证据"覆盖 original.md（视觉只能辅助）

**评分原则（图片路径不扣分）**：
- 图片**评分仅依据视觉内容**是否与 original.md 描述一致
- **图片路径形式（OSS URL / 本地相对路径）不影响评分**：
  - 内容匹配 → 该图无问题，不因路径形式降级
  - 内容错位 / 张冠李戴 → 视觉对比降级 1 个等级
- revised-faq.md **不强制**把 OSS URL 替换为本地路径（保留原 FAQ 引用方式即可）
- analysis-report.md **不再**把"图片路径不是本地"列为问题

### 阶段四：输出生成（≤ 10% 时间预算）

> **R6 + R7 + R9 强制约束**：进入此阶段后，**唯一允许的行为**是连续调用 write/exec tool 直到三个文件落盘 + 自检通过。
> **禁止**输出任何"正在写"/"即将完成"/"预计 X 分钟"等进度文字。
> **禁止**对用户催促做文字回应（继续调用 tool 才是正确响应）。
> **禁止**"并行产出三个文件"或"一次性写完所有内容"——必须严格分批，每个 turn 只 write 一个文件 + 一个验证 exec。

#### R9 防 length 截断（强制分批写入）

**核心原则**：单个 assistant turn 的输出（thinking + text + toolCall args）总 token 数有上限。一次性 write 三个大文件几乎必然撞 `stopReason=length`。

**强制执行模式**：
```
Turn 1: write revised-faq.md (题数 N，可能 30-100KB)
        + exec ls -la {task-dir}/output/ (确认字节数)
Turn 2: write analysis-report.md (≤ 500字 + 表格)
        + exec wc -l {task-dir}/output/analysis-report.md
Turn 3: write score-summary.json (严格 schema)
        + exec cat {task-dir}/output/score-summary.json | jq .total_questions
Turn 4: 自检 (R8 题数一致性)
```

**对超大 revised-faq.md 的额外保险（题数 > 50 时强制启用）**：
- Turn 1a: write revised-faq.md (前 1/2 题)
- Turn 1b: exec sh -c 'cat >> {task-dir}/output/revised-faq.md <<< "..."'  追加后 1/2 题
- 或：用 exec 多次 cat >> 追加，每次 ≤ 30KB

**评估自己输出长度的方法**：
- 阶段二做完时，估算 revised-faq.md 总字节数
  - N=51 题，平均每题 1KB → 51KB → 一次 write 风险中等
  - N>80 题 → 必然分批
- 估算后，**主动**在 thinking 里宣布"我将分 X turn 写入 revised-faq.md"，然后严格按计划执行

按以下顺序写 3 个文件，每写完一个用 `exec ls` 验证字节数：

#### 4.1 `{task-dir}/output/revised-faq.md`

格式契约：
- 保留 FAQ 原结构，逐题修订
- 每个修订点用 `> **修订**: ...` 标记
- **不修改图片路径形式**：FAQ 中 OSS URL 保留 OSS URL，本地路径保留本地路径
  （路径修订非本技能职责；如用户单独要求换本地路径，应作为独立任务处理）

#### 4.2 `{task-dir}/output/analysis-report.md`

**篇幅限制**：≤ 500 字 + 一张评分分布表（避免冗长）。

模板：
```markdown
# 分析报告：<task-id>

## 总览
| 指标 | 值 |
|------|---|
| 总题数 | N |
| 1 分 | A |
| 2 分 | B |
| 3 分 | C |
| 通过率（1分占比）| A/N |
| 可用率（1+2占比）| (A+B)/N |

## 主要问题（最多列 5 项，按严重度）
1. **Q3** — 评 2：<≤ 30 字>（证据：original.md §X.Y）
...

## 修订摘要（最多列 3 项跨题问题）
- ...
```

#### 4.3 `{task-dir}/output/score-summary.json`

**严格按以下 schema 输出**（字段名固定，不得自创）：

```json
{
  "task_id": "<from meta.json>",
  "analyzed_at": "<ISO8601 UTC>",
  "agent_id": "faq-analysis-v2",
  "model": "<from runtime>",
  "total_questions": 0,
  "score_distribution": { "score_1": 0, "score_2": 0, "score_3": 0 },
  "pass_rate": 0.0,
  "usable_rate": 0.0,
  "per_question_scores": [
    { "q": 1, "score": 1, "reason": "...", "evidence": "original.md §X.Y" }
  ],
  "score_2_questions": [
    { "q": 3, "issue": "..." }
  ],
  "score_3_questions": [
    { "q": 7, "issue": "..." }
  ]
}
```

#### 4.4 自检（强制）

写完三个文件后必须执行：
```
exec ls -la {task-dir}/output/
exec wc -l {task-dir}/output/revised-faq.md
exec wc -l {task-dir}/output/analysis-report.md
exec cat {task-dir}/output/score-summary.json | jq .total_questions

# R8 完整性校验（关键）
exec sh -c 'N=$(grep -cE "^### |^## " {task-dir}/faq.md); M=$(grep -cE "^### |^## " {task-dir}/output/revised-faq.md); J=$(jq ".total_questions" {task-dir}/output/score-summary.json); P=$(jq ".per_question_scores | length" {task-dir}/output/score-summary.json); echo "input=$N revised=$M json_total=$J json_per=$P"; [ "$N" = "$M" ] && [ "$N" = "$J" ] && [ "$N" = "$P" ] && echo "OK" || echo "FAIL"'
```

任何文件缺失 / 0 字节 / 题数不匹配 → 立即返工补齐。**禁止以"已完成"为由结束。**

---

## 推理偏离监测（防发散）

agent 在执行过程中，每完成 5 题就执行一次自检：

| 偏离信号 | 立即修正 |
|---|---|
| 想用"通用业内做法"判断 | 停。回到 original.md grep 关键词 |
| 想搜索"该型号官方资料" | 停。R1 红线，禁止网络搜索 |
| 想委派子任务 | 停。R4 红线，必须自己完成 |
| 评分理由超过 100 字 | 压缩到 ≤ 50 字 |
| 引用位置写"参见原文" | 不合法。必须给出 §章节号或行号 |
| 输出报告超过 500 字 | 删冗余，保留评分分布 + 主要问题 |
| 想说"已完成阶段一二，正在写..." | **R6 红线**。立即停止文字回复，下一个动作必须是 write tool |
| 用户催"进度怎么样" | **R6 红线**。不要用文字安抚，直接调用下一个 tool 推进任务 |

---

## 终止条件

| 条件 | 动作 |
|---|---|
| original.md 不存在 / 空 | 立即报错 "缺失原始文档"，**不写任何输出** |
| faq.md 不存在 / 空 | 立即报错 "缺失 FAQ"，**不写任何输出** |
| FAQ 题数 = 0 | 输出 score-summary.json（total=0），写空 revised-faq.md，分析报告说明 |
| 单题分析超过 5 次 tool call 仍无定论 | 该题评 2 分，原因："original.md 表述不明确，需人工复核" |
| 上下文 > 80% | 立即 flush，写已完成部分 + 在 analysis-report.md 标注"未完成 X 题" |

---

## 自检清单（agent 在结束前必须自问）

- [ ] 三个输出文件全部生成？
- [ ] **revised-faq.md 题数 == faq.md 题数？（R8 强制）**
- [ ] **score-summary.json total_questions == faq.md 题数？（R8 强制）**
- [ ] **score-summary.json per_question_scores.length == total_questions？（R8 强制）**
- [ ] 每个 1 分都有 §章节号 + 逐字引用？
- [ ] score-summary.json 的 total_questions 与 per_question_scores.length 一致？
- [ ] 修订版 revised-faq.md 保留了 FAQ 原始图片路径形式（OSS URL 不强制改本地）？
- [ ] 分析报告 ≤ 500 字？
- [ ] 没有调用任何网络工具？
- [ ] 没有引入 original.md 之外的信息？

全部 ✅ → 输出完成总结（≤ 200 字），结构：评分分布 / 主要问题 / 文件清单。
