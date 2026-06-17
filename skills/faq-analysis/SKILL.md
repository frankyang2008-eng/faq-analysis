---
name: faq-analysis
description: FAQ文档对比分析技能 — 以原始技术文档为唯一权威信息源，对FAQ中每个问题进行准确性验证、证据链追溯和评分
user-invocable: true
version: 3.0-correctness
---

# FAQ 文档对比分析技能

> **唯一目标**：以 `{task-dir}/original.md` 和 `{task-dir}/images/` 为唯一信息源，输出修订版 FAQ 与评分报告。
>
> **v3.0-correctness 核心变更**：强化证据链原文校验（R2-extended）、新增 OpenViking 边界红线（R8）、阶段二三步锚定、阶段四 grep 证据自检。本版本优先级：**正确率 > 成功率 > token 成本**。

---

## 🚨 红线（违反任意一条 → 任务无效）

### R1 信息源唯一性
- **唯一权威信息源** = `{task-dir}/original.md` 全文 + `{task-dir}/images/` 中本地图片
- **禁止**读取任何其他位置的文档/网页/数据库
- **禁止**使用预训练知识判断 FAQ 对错
- 红线检验：任何评分理由都必须能在 `original.md` 中 grep 到原文片段

#### R1 例外：图片外部 URL 读取
**必须全部满足才允许**：
1. URL 出现在 `faq.md` 或 `original.md` 内（不能凭空生成）
2. URL 指向图片资源（`.jpg/.jpeg/.png/.gif/.webp/.bmp` 或 Content-Type `image/*`）
3. 阶段三需要做图片视觉对比，本地 `images/` 中找不到对应文件
4. **仅限读取图片二进制用于视觉理解**，禁止读取网页/HTML/JSON/文本

**仍然禁止**：读取非图片资源、用图片 URL 间接获取上下文文字、把网络图片当"权威依据"、跟随重定向到非图片资源、提交认证/携带 cookie。

### R2 证据链强制内联 + 原文校验（v3.0 强化）

- 每条评分必须给出**精确引用**：`> 参见 original.md 第 N 节 / 第 X 行 / 表 Y`
- 引用内容必须是 `original.md` 中的**逐字片段**（≤ 2 行）
- 写不出精确引用位置的，**禁止给 1 分**（必须 ≥ 2 分）

**v3.0 新增 — 证据双重校验**：
- 每条评分的 `evidence_text` 字段必须是 original.md 中的**逐字片段**
- 阶段四自检时，对每条 `evidence_text` 执行 `grep -nF` 校验，必须命中
- 校验失败的题目 → 强制下调评分至 2 分，原因标注"证据无法在原文中定位"

### R3 范围内闭合
- 不得引入外部链接、外部网址、第三方文档名
- 不得猜测 `original.md` 之外的"业内常识"
- 不确定 → 评 2 分 + 注明"original.md 中未明确"

### R4 一次性完整执行
- 必须在**当前会话**内完整执行四个阶段
- 禁止 `sessions_spawn` / 子 agent / 委派
- 禁止中途切到其他技能或 agent

### R5 输出契约
- **必须**写出 3 个文件，文件名固定：
  - `{task-dir}/output/revised-faq.md`
  - `{task-dir}/output/analysis-report.md`
  - `{task-dir}/output/score-summary.json`
- 任何文件缺失 → 任务无效

### R6 强制 tool 闭环（防"光说不做" + 防 length 截断）

**全局工具调用限制**：每个 assistant turn **最多调用 2 个 tool**。这是硬性限制，违反将导致 `stopReason=length` 截断。

**禁止虚假进度**：禁止在未实际调用 tool 的情况下输出"已完成"/"正在写入"等进度声明。收到用户催促时，唯一合法响应是继续调用下一个 tool。

**阶段四强制分批**：
```
Turn 1: write revised-faq.md + exec ls -la {task-dir}/output/
Turn 2: write analysis-report.md + exec wc -l {task-dir}/output/analysis-report.md
Turn 3: write score-summary.json（content 必须是 JSON.stringify() 后的字符串，不能直接传 JSON 对象）
        + exec cat {task-dir}/output/score-summary.json | jq .total_questions
Turn 4: 自检（R7 题数一致性 + R2 证据 grep 校验）
```

**超大 revised-faq.md 保险（题数 > 50 时强制）**：
- Turn 1a: write 前 1/2 题
- Turn 1b: exec cat >> 追加后 1/2 题

**禁止**在上述 tool 序列未全部成功的情况下结束 session。

### R7 输出完整性
- `revised-faq.md` 题数 == `faq.md` 题数
- `score-summary.json` 中 `total_questions` == `faq.md` 题数
- `score-summary.json` 中 `per_question_scores.length` == `total_questions`
- 强制自检（阶段四 Turn 4）：
  ```
  exec grep -cE "^### |^## " {task-dir}/faq.md
  exec grep -cE "^### |^## " {task-dir}/output/revised-faq.md
  exec cat {task-dir}/output/score-summary.json | jq ".total_questions, (.per_question_scores | length)"
  ```
- 任何题数不匹配 → 返工补齐，**禁止**以"上下文不够"/"超时"为理由提前交卷

### R8 OpenViking 边界（v3.0 新增）

> OpenViking 是检索加速工具，**不是信息源**。所有评分依据必须来自当前任务的 `original.md` 原文。

#### 允许使用（仅作检索加速）
- `ov add-resource`：注册当前任务的 original.md / faq.md / images 到 `viking://resources/{task-id}/` 命名空间
- `ov tree` / `ov ls`：获取资源目录结构（仅 URI，不读内容）
- `ov find`：检索关键词，返回匹配章节的 URI
- `ov read --layer L2 --no-summary`：加载原文逐字内容

#### 禁止使用
- ❌ `ov memory recall`（任何 scope）作为评分依据
- ❌ `ov memory store` 写入任何经验（防止跨任务污染）
- ❌ 读取 `.abstract`（L0 摘要）或 `.overview`（L1 概览）作为评分证据 — 这些是 VLM 生成的概括，非原文
- ❌ 跨任务检索（不读其他 task-id 的资源）
- ❌ OpenViking 自动 session 管理 / 经验抽取

#### 降级策略
- 若 OpenViking 服务不可用（`ov status` 返回非 ok）→ 降级到 `read` / `grep` 直接操作原始文件
- 降级时所有红线（R1-R7）仍然生效
- **禁止**因 OpenViking 不可用而放弃任务或降低正确率标准

---

## 输入参数

| 参数 | 类型 | 说明 |
|------|------|------|
| `--task-dir` | path | 任务目录绝对路径（必需） |

```
{task-dir}/
├── original.md      # 原始技术文档（只读，权威源）
├── faq.md           # 待分析 FAQ（只读）
├── images/          # 图片（只读）
├── meta.json        # 任务元数据（只读）
└── output/          # 输出目录（写入）
```

---

## 四阶段分析流程

> 严格顺序执行，不可跳过、合并、并行。每 turn 最多 2 个 tool。

### 阶段一：结构映射

1. 读取 `original.md`，建立章节-小节-表格-图片的层级索引
2. 读取 `faq.md`，建立问题清单（问题号、问题文本、答案文本、引用的图片）
3. 读取 `meta.json` 验证任务元数据

**产出**：内存中的两份索引，**不写文件**。

### 阶段二：逐条核对（核心阶段 — v3.0 三步锚定）

对 FAQ 中的**每一个问题**，严格执行三步锚定，确保证据来自原文：

```
对每一题 q_i：

  Step A — 检索定位
    在 original.md 索引中定位答案应当来源的章节/段落/表格
    （若 OpenViking 可用：exec ov find "<关键词>" --uri viking://resources/{task-id}/original
     返回 top-3 章节路径，仅用于定位，不取摘要内容）

  Step B — 加载原文
    读取定位到的章节/段落的逐字原文片段（≤ 2 行）
    （若 OpenViking 可用：exec ov read <章节-uri> --layer L2 --no-summary
     或降级方式：exec sed -n 'X,Yp' {task-dir}/original.md）
    → 必须是 original.md 的原文字节，禁止使用任何摘要/概括

  Step C — 原文校验（强制）
    exec grep -nF "<拟引用的逐字片段>" {task-dir}/original.md
    → 必须有命中行号，否则禁止使用该证据
    → 校验失败 → 该题禁止评 1 分

  比对 FAQ 答案 vs 通过校验的证据片段（数值逐字符匹配、步骤逐步对照、歧义识别）
  给出评分（1/2/3）+ 理由 + 证据引用 + evidence_text（逐字片段）
  若答案中引用了图片，记入阶段三待审清单
```

**评分规则**：

| 分 | 触发条件 |
|---|---|
| 1 | 答案与 original.md 逐字一致；技术参数 100% 匹配；表述清晰；**Step C grep 校验通过** |
| 2 | 答案基本对，但有：参数微差 / 表述歧义 / 信息不完整 / 多余内容 / **Step C grep 校验失败** |
| 3 | 答案错误 / 超出 original.md 范围 / 编造内容 / 张冠李戴 |

**禁止 1 分的情况**（强制下调到 2 分）：
- 写不出 original.md 精确引用位置
- 引用内容是你"概括"的，不是逐字片段
- 答案中混入了 original.md 没有的信息
- **Step C grep 校验未通过**（证据无法在原文中定位）

**每 5 题自检**（仅在 thinking 中进行，不触发 tool call）：
- 是否用了"通用业内做法"判断？→ 停，回到 original.md grep
- 评分理由是否超过 50 字？→ 压缩
- 引用位置是否写"参见原文"？→ 不合法，必须给 §章节号
- **evidence_text 是否是逐字片段？能否 grep 到？**→ 不能则下调

### 阶段三：图片审核

仅审核**阶段二记入待审清单**的图片：

```
对每张待审图片：
  来源判定：
    A) 本地图片（images/<filename>）→ read tool（image 模式）
    B) 外部 URL（http(s)://... 图片扩展名）→ 命中 R1 例外，网络读取做视觉理解
    C) 其他形式 → 视觉审核降级为"无法验证"

  对成功获取的图片：
    1. 在 original.md 中找到对应位置的图片或文字描述
    2. 视觉比对：型号/接口标注/数字 vs original.md 描述
    3. 不一致 → 该题评分降 1 级
    4. 视觉证据仅辅助；评分理由仍以 original.md 文字为主证据
```

**图片路径不扣分**：评分仅依据视觉内容，路径形式（OSS URL/本地路径）不影响评分。

### 阶段四：输出生成

> **R6 强制约束**：进入此阶段后，唯一允许的行为是连续调用 write/exec tool。禁止输出进度文字。

#### 4.1 `revised-faq.md`
- 保留 FAQ 原结构，逐题修订
- 每个修订点用 `> **修订**: ...` 标记
- 不修改图片路径形式

#### 4.2 `analysis-report.md`（≤ 500 字）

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

## 主要问题（最多 5 项）
1. **Q3** — 评 2：<≤ 30 字>（证据：original.md §X.Y）
...

## 修订摘要（最多 3 项跨题问题）
- ...
```

#### 4.3 `score-summary.json`

**⚠️ write 此文件时，content 参数必须是 `JSON.stringify()` 后的字符串，不能直接传 JSON 对象。**

```json
{
  "task_id": "<from meta.json>",
  "analyzed_at": "<ISO8601 UTC>",
  "agent_id": "faq-analysis-v2",
  "model": "<from runtime>",
  "skill_version": "3.0-correctness",
  "total_questions": 0,
  "score_distribution": { "score_1": 0, "score_2": 0, "score_3": 0 },
  "pass_rate": 0.0,
  "usable_rate": 0.0,
  "per_question_scores": [
    {
      "q": 1,
      "score": 1,
      "reason": "...",
      "evidence": "original.md §X.Y",
      "evidence_text": "original.md 中的逐字片段（≤ 2 行）"
    }
  ],
  "score_2_questions": [
    { "q": 3, "issue": "..." }
  ],
  "score_3_questions": [
    { "q": 7, "issue": "..." }
  ]
}
```

#### 4.4 自检（强制 — v3.0 强化）

写完三个文件后必须执行 R7 完整性校验 **+ R2 证据 grep 校验**。任何文件缺失/0 字节/题数不匹配/证据校验失败 → 立即返工补齐。

**R7 题数一致性校验**：
```
exec grep -cE "^### |^## " {task-dir}/faq.md
exec grep -cE "^### |^## " {task-dir}/output/revised-faq.md
exec cat {task-dir}/output/score-summary.json | jq ".total_questions, (.per_question_scores | length)"
```

**R2 证据 grep 校验（v3.0 新增 — 强制）**：
```
exec for q in $(cat {task-dir}/output/score-summary.json | jq -r '.per_question_scores[].q'); do
  text=$(cat {task-dir}/output/score-summary.json | jq -r ".per_question_scores[] | select(.q==$q) | .evidence_text")
  if [ -n "$text" ]; then
    grep -nF "$text" {task-dir}/original.md > /dev/null 2>&1 \
      && echo "✅ Q$q 证据校验通过" \
      || echo "❌ Q$q 证据不在原文中，需返工"
  else
    echo "⚠️ Q$q 缺少 evidence_text"
  fi
done
```

**校验结果处理**：
- 任何 `❌` → 该题强制下调至 2 分，reason 追加"证据无法在原文中定位"
- 任何 `⚠️` → 该题强制下调至 2 分，reason 追加"缺少逐字证据"
- 修正后重新 write score-summary.json 并重新校验

---

## 终止条件

| 条件 | 动作 |
|---|---|
| original.md 不存在/空 | 立即报错 "缺失原始文档"，**不写任何输出** |
| faq.md 不存在/空 | 立即报错 "缺失 FAQ"，**不写任何输出** |
| FAQ 题数 = 0 | 输出 score-summary.json（total=0），写空 revised-faq.md |
| 单题分析超过 5 次 tool call 仍无定论 | 该题评 2 分，原因："original.md 表述不明确，需人工复核" |
| 上下文 > 80% | 立即 flush，写已完成部分 + 标注"未完成 X 题" |

---

## 自检清单（结束前必须自问）

- [ ] 三个输出文件全部生成？
- [ ] revised-faq.md 题数 == faq.md 题数？
- [ ] score-summary.json total_questions == faq.md 题数？
- [ ] score-summary.json per_question_scores.length == total_questions？
- [ ] 每个 1 分都有 §章节号 + 逐字引用？
- [ ] **每条 evidence_text 都通过 grep -nF 原文校验？**（v3.0 新增）
- [ ] **没有使用 OpenViking memory 作为评分依据？**（v3.0 新增）
- [ ] **没有读取 .abstract / .overview 摘要作为证据？**（v3.0 新增）
- [ ] 分析报告 ≤ 500 字？
- [ ] 没有调用任何网络工具（图片例外除外）？
- [ ] 没有引入 original.md 之外的信息？

全部 ✅ → 输出完成总结（≤ 200 字）：评分分布 / 主要问题 / 文件清单。

---

## Changelog

- v3.0-correctness (2026-06-16)：强化 R2 证据双重校验、新增 R8 OpenViking 边界、阶段二三步锚定、阶段四 grep 证据自检。优先级：正确率 > 成功率 > token。
- v2.1 (2026-06-12)：R6 强制 4 turn 分批、超大文件追加写入保险。
- v2.0 (2026-06-08)：R1-R7 红线体系建立。
