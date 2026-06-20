---
name: faq-analysis
description: FAQ文档对比分析技能 — 以原始技术文档为唯一权威信息源，对FAQ中每个问题进行准确性验证、证据链追溯和评分
user-invocable: true
version: 3.1-compact
---

# FAQ 文档对比分析技能

> **唯一目标**：以 `{task-dir}/original.md` 和 `{task-dir}/images/` 为唯一信息源，输出修订版 FAQ 与评分报告。
>
> **优先级**：正确率 > 成功率 > token 成本。所有评分依据必须来自当前任务 original.md 原文，禁止臆想、编造。

---

## 🚨 红线（违反任意一条 → 任务无效）

**R1 信息源唯一性**：唯一权威源 = `{task-dir}/original.md` + `{task-dir}/images/`。禁止读取其他位置文档/网页，禁止用预训练知识判断对错。检验标准：评分理由必须能在 original.md 中 grep 到原文片段。
- 例外：faq.md/original.md 中出现的图片 URL 可读取做视觉理解（仅限图片二进制，禁止读 HTML/JSON/文本）。

**R2 证据链 + 原文校验**：每条评分必须给出精确引用（§章节号 + 逐字片段 ≤ 2 行）。写不出引用位置禁止给 1 分。`evidence_text` 字段必须是 original.md 逐字片段，阶段四自检时 `grep -nF` 必须命中，校验失败强制下调至 2 分。

**R3 范围闭合**：不引入外部链接/第三方文档/业内常识。不确定 → 评 2 分 + 注明"original.md 中未明确"。

**R4 一次性完整执行**：当前会话内完成四阶段，禁止子 agent/委派/切技能。

**R5 输出契约**：必须写出 3 个文件，缺一不可：`{task-dir}/output/revised-faq.md`、`analysis-report.md`、`score-summary.json`。

**R6 tool 闭环**：每 turn 最多 2 个 tool。禁止未调用 tool 就输出"已完成"。阶段四强制分批写入（见下文）。题数 > 50 时 revised-faq.md 分两批 write+append。

**R7 题数一致性**：revised-faq.md 题数 == faq.md 题数 == score-summary.json 的 total_questions == per_question_scores.length。阶段四 Turn 4 强制自检。

**R8 OpenViking 边界**：OpenViking 仅作检索加速，不是信息源。
- ✅ 允许：`ov add-resource` 注册当前任务文档、`ov tree`/`ov ls` 获取结构、`ov find` 检索关键词返回 URI、`ov read --layer L2 --no-summary` 加载原文。
- ❌ 禁止：`ov memory recall`/`store` 作为评分依据、读取 `.abstract`/`.overview` 摘要作为证据、跨任务检索、依赖自动 session 管理。
- 降级：OpenViking 不可用时 → 用 `read`/`grep`/`sed` 直接操作原始文件，所有红线仍生效。

---

## 输入

`--task-dir`（必需）：任务目录，含 `original.md`（权威源）、`faq.md`（待分析）、`images/`、`meta.json`、`output/`。

---

## 四阶段流程（严格顺序，每 turn ≤ 2 tool）

### 阶段一：结构映射

1. read `original.md`，建立章节-表格-图片层级索引
2. read `faq.md`，建立问题清单
3. read `meta.json` 验证元数据

产出：内存索引，不写文件。

### 阶段二：逐条核对（核心 — 三步锚定）

对每题 q_i 严格执行：

**Step A 检索定位**：在 original.md 索引中定位答案来源章节。OpenViking 可用时：`ov find "<关键词>" --uri viking://resources/{task-id}/original`，返回 top-3 章节路径，仅定位不取摘要。

**Step B 加载原文**：读取定位章节的逐字原文（≤ 2 行）。OpenViking：`ov read <uri> --layer L2 --no-summary`；降级：`sed -n 'X,Yp' {task-dir}/original.md`。必须是原文字节，禁止摘要。

**Step C 原文校验（强制）**：`grep -nF "<拟引用片段>" {task-dir}/original.md`，必须命中，否则禁止评 1 分。

比对 FAQ 答案 vs 证据片段，给出评分 + 理由 + evidence_text。引用图片记入阶段三清单。

**评分**：1 分=逐字一致+参数 100% 匹配+grep 通过；2 分=参数微差/歧义/不完整/grep 失败；3 分=错误/编造/超出范围。禁止 1 分的情况：写不出引用位置、引用是概括非逐字、混入原文外信息、grep 校验未通过。

每 5 题自检（thinking 中）：是否用了"业内做法"？引用是否给了 §章节号？evidence_text 能否 grep 到？

### 阶段三：图片审核

仅审核阶段二记入清单的图片。本地图片用 read，外部 URL 图片按 R1 例外读取。视觉比对型号/接口/数字 vs original.md，不一致降 1 级。评分理由仍以文字证据为主。

### 阶段四：输出生成

> 唯一允许行为：连续调用 write/exec tool，禁止输出进度文字。

**Turn 1**：write `revised-faq.md`（保留原结构，修订点用 `> **修订**: ...` 标记）+ `exec ls -la output/`
**Turn 2**：write `analysis-report.md`（≤ 500 字，含总览表+主要问题≤5项+修订摘要≤3项）+ `exec wc -l output/analysis-report.md`
**Turn 3**：write `score-summary.json`（content 必须是 JSON.stringify 后的字符串）+ `exec cat score-summary.json | jq .total_questions`
**Turn 4**：自检（R7 题数 + R2 证据 grep 校验）

**score-summary.json 结构**：
```json
{
  "task_id": "<from meta.json>", "analyzed_at": "<ISO8601 UTC>",
  "agent_id": "faq-analysis-v2", "model": "<runtime>", "skill_version": "3.1-compact",
  "total_questions": 0, "score_distribution": {"score_1":0,"score_2":0,"score_3":0},
  "pass_rate": 0.0, "usable_rate": 0.0,
  "per_question_scores": [{"q":1,"score":1,"reason":"...","evidence":"original.md §X.Y","evidence_text":"逐字片段"}],
  "score_2_questions": [{"q":3,"issue":"..."}], "score_3_questions": [{"q":7,"issue":"..."}]
}
```

**Turn 4 自检命令**（注意：所有 grep 必须避开"无匹配=exit 1"陷阱，全部用 awk 计数 + 显式 exit 码）：
```
exec awk '/^### |^## /{c++} END{print c+0}' {task-dir}/faq.md
exec awk '/^### |^## /{c++} END{print c+0}' {task-dir}/output/revised-faq.md
exec cat {task-dir}/output/score-summary.json | jq ".total_questions, (.per_question_scores | length)"
exec for q in $(cat {task-dir}/output/score-summary.json | jq -r '.per_question_scores[].q'); do text=$(cat {task-dir}/output/score-summary.json | jq -r ".per_question_scores[]|select(.q==$q)|.evidence_text"); [ -n "$text" ] && { grep -nF "$text" {task-dir}/original.md >/dev/null 2>&1 && echo "✅ Q$q" || echo "❌ Q$q 证据不在原文"; } || echo "⚠️ Q$q 缺 evidence_text"; done | tee {task-dir}/output/.evidence-check.txt
exec f={task-dir}/output/.evidence-check.txt; [ -f "$f" ] || { echo "[ERR] 校验文件不存在: $f" >&2; exit 2; }; fails=$(awk '/^❌|^⚠️/{c++} END{print c+0}' "$f"); if [ "$fails" -eq 0 ]; then echo "✅ 全部通过 ($(wc -l < "$f") 题)"; else echo "[FAIL] 发现 $fails 个失败/警告项："; grep -E "^❌|^⚠️" "$f"; exit 1; fi
```

退出码语义（精细化三档）：
- exit 0：自检全部通过（无 ❌ 无 ⚠️）—— OpenClaw UI 不会误报
- exit 1：找到 ❌/⚠️ → 真有失败需修正（按下方规则下调分数后重新 write + 重跑自检）
- exit 2：校验文件读不开 → 真错误（流程上游 tee 失败，需要排查）

校验结果：❌ → 下调至 2 分 + reason 追加"证据无法定位"；⚠️ → 下调至 2 分 + reason 追加"缺少逐字证据"。修正后重新 write + 重新校验。

---

## 终止条件

- original.md/faq.md 不存在或空 → 报错，不写输出
- 题数 = 0 → 写空 revised-faq.md + score-summary.json(total=0)
- 单题 5 次 tool call 无定论 → 评 2 分"需人工复核"
- 上下文 > 80% → flush 已完成部分 + 标注"未完成 X 题"

---

## 结束前自检

三个文件齐全？题数一致？每条 evidence_text 通过 grep？未用 memory/摘要作证据？报告 ≤ 500 字？未引入原文外信息？全部 ✅ → 输出总结（≤ 200 字）。
