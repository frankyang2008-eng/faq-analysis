---
name: faq-analysis
description: FAQ文档对比分析技能（map-reduce 分块版）— 以原始技术文档为唯一权威信息源，对FAQ中每个问题进行准确性验证、证据链追溯和评分。本版本针对上下文受限模型做分块处理，中间结果全部落盘。
user-invocable: true
version: 3.2.1-map-reduce-mini
---

# FAQ 文档对比分析技能

> **唯一目标**：以 `{task-dir}/original.md` 和 `{task-dir}/images/` 为唯一信息源，输出修订版 FAQ 与评分报告。
>
> **优先级**：正确率 > 成功率 > token 成本。所有评分依据必须来自当前任务 original.md 原文，禁止臆想、编造。
>
> **分块原则**：上下文受限时，禁止一次性载入全部题目。必须按块处理，每块只携带该块题目与对应原文片段，中间结果写入 `{task-dir}/output/`。

---

## 红线（违反任意一条 → 任务无效）

**R1 信息源唯一性**：唯一权威源 = `{task-dir}/original.md` + `{task-dir}/images/`。禁止读取其他位置文档/网页，禁止用预训练知识判断对错。检验标准：评分理由必须能在 original.md 中 grep 到原文片段。
- 例外：faq.md/original.md 中出现的图片 URL 可读取做视觉理解（仅限图片二进制，禁止读 HTML/JSON/文本）。

**R2 证据链 + 原文校验**：每条评分必须给出精确引用（§章节号 + 逐字片段 ≤ 2 行）。写不出引用位置禁止给 1 分。`evidence_text` 字段必须是 original.md 逐字片段，阶段四自检时 `grep -nF` 必须命中，校验失败强制下调至 2 分。

**R3 范围闭合**：不引入外部链接/第三方文档/业内常识。不确定 → 评 2 分 + 注明"original.md 中未明确"。

**R4 当前会话内分块执行**：允许分多 turn、多块执行，但禁止子 agent/委派/切技能；禁止未调用 tool 就输出"已完成"。

**R5 输出契约**：最终必须写出 3 个文件，缺一不可：`{task-dir}/output/revised-faq.md`、`analysis-report.md`、`score-summary.json`。

**R6 tool 闭环**：每 turn 最多 2 个 tool。禁止未调用 tool 就输出"已完成"。每处理完一块必须 write `progress.json`；reduce 阶段连续 write/exec。

**R7 题数一致性**：revised-faq.md 题数 == faq.md 题数 == score-summary.json 的 total_questions == 所有 batch 文件题数之和。阶段四强制自检。

**R8 OpenViking 边界**：OpenViking 仅作检索加速，不是信息源。
- 允许：`ov add-resource` 注册当前任务文档、`ov tree`/`ov ls` 获取结构、`ov find` 检索关键词返回 URI、`ov read --layer L2 --no-summary` 加载原文。
- 禁止：`ov memory recall`/`store` 作为评分依据、读取 `.abstract`/`.overview` 摘要作为证据、跨任务检索、依赖自动 session 管理。
- 降级：OpenViking 不可用时 → 用 `read`/`grep`/`sed` 直接操作原始文件，所有红线仍生效。

**R9 状态落盘**：进度与每块评分必须写入 `output/progress.json` 和 `output/batch-<i>-scores.json`（序号零补齐，如 `batch-001-scores.json`）。严禁把已完成块的详细结果只保留在上下文中。

---

## 输入

`--task-dir`（必需）：任务目录，含 `original.md`（权威源）、`faq.md`（待分析）、`images/`、`meta.json`、`output/`。

---

## 四阶段流程（严格顺序，每 turn ≤ 2 tool）

### 阶段零：分块规划

1. 统计 `faq.md` 题数：
   - `exec awk '/^## .*[ \t]*(问题|Q)[ \t]*[0-9]+/ || /^### .*[ \t]*(问题|Q)[ \t]*[0-9]+/ {c++} END{print c+0}' {task-dir}/faq.md` 得到 N1。
   - 若 N1 为 0，用 `exec awk '/问题[ \t]*[0-9]+/{c++} END{print c+0}' {task-dir}/faq.md` 复核，取 N = max(N1, N2)。
   - **零题 guard**：若 N == 0，直接 write 空 `revised-faq.md`、write `score-summary.json`（`total_questions: 0`，数组为空），write `analysis-report.md`（内容“未检测到题目”），然后进入阶段四做文件存在性检查即可结束。
2. 确定 chunkSize：默认 15 题/块。若单题较长（块内 FAQ 原文 + 本块需加载的 original 原文超过 4 万字符），主动降到 10 题/块；若总题数 ≤ 15，则 chunkSize = N。
3. 计算 totalChunks = ceil(N / chunkSize)。
4. write `{task-dir}/output/progress.json`：
   ```json
   {
     "task_id": "<from meta.json>",
     "totalQuestions": N,
     "chunkSize": 15,
     "totalChunks": 10,
     "nextChunk": 0,
     "completedChunks": []
   }
   ```

### 阶段一：逐块核对（Map）

循环处理 chunk = nextChunk；每块严格遵循以下子步骤，允许跨多 turn：

1. read `{task-dir}/output/progress.json`，确认 `nextChunk` 与 `totalChunks`。
2. 计算 start = nextChunk * chunkSize + 1，end_q = min(start + chunkSize - 1, totalQuestions)。
3. 提取本块 FAQ 原文（不要把全部 faq.md 载入上下文）。为了避免 awk 保留字冲突，分块边界变量名用 `END_Q`（不要写成 `END`）；文件名统一使用零补齐序号，避免 `batch-10.json` 排在 `batch-2.json` 前面：
   - 如果 faq.md 使用 `##`/`###` 标题分隔：
     ```
     exec awk '/^## .*[ \t]*(问题|Q)[ \t]*[0-9]+/ || /^### .*[ \t]*(问题|Q)[ \t]*[0-9]+/ {q++} q>=START && q<=END_Q {print}' {task-dir}/faq.md
     ```
   - 如果 faq.md 使用 `问题N` 文本分隔（无 heading）：
     ```
     exec awk '/^问题[ \t]*[0-9]+/{q++} q>=START && q<=END_Q {print}' {task-dir}/faq.md
     ```
   其中 `START = nextChunk * chunkSize + 1`，`END_Q = min(START + chunkSize - 1, totalQuestions)`。
4. 对本块每题执行三步锚定：
   - **Step A 检索定位**：在 original.md 中定位答案来源。OpenViking 可用时：`ov find "<关键词>" --uri viking://resources/{task-id}/original`，返回 top-3 章节路径，仅定位不取摘要。
   - **Step B 加载原文**：读取定位章节的逐字原文（≤ 2 行）。OpenViking：`ov read <uri> --layer L2 --no-summary`；降级：`sed -n 'X,Yp' {task-dir}/original.md`。必须是原文字节，禁止摘要。
   - **Step C 原文校验（强制）**：`grep -nF "<拟引用片段>" {task-dir}/original.md`，必须命中，否则禁止评 1 分。
5. 比对 FAQ 答案 vs 证据片段，给出评分 + 理由 + evidence_text。
   - 评分：1 分=逐字一致+参数 100% 匹配+grep 通过；2 分=参数微差/歧义/不完整/grep 失败；3 分=错误/编造/超出范围。
   - 禁止 1 分的情况：写不出引用位置、引用是概括非逐字、混入原文外信息、grep 校验未通过。
6. 将本块所有题的评分结果写入 `{task-dir}/output/batch-<chunk>-scores.json`（序号零补齐为 `batch-%03d-scores.json`），结构与 `score-summary.json.per_question_scores` 相同（数组）。
7. 将本块修订后的 FAQ 文本写入 `{task-dir}/output/revised-faq-chunk-<chunk>.md`（零补齐为 `revised-faq-chunk-%03d.md`；保留原结构，修订点用 `> **修订**: ...` 标记）。
8. update `progress.json`：`completedChunks` 加入当前 chunk，`nextChunk` 加 1。
9. 上下文占用超过 70% 时，必须立即 write `progress.json`，然后重新 read `progress.json` 继续下一块；禁止在同 turn 内连续开启多个块。
10. 如果 `nextChunk < totalChunks`，回到步骤 1；否则进入阶段二。

### 阶段二：汇总（Reduce）

1. 读取所有 batch 文件并合并为完整 per_question_scores 数组（使用零补齐文件名避免排序错乱）：
   ```
   exec jq -s '[.[][]]' {task-dir}/output/batch-*-scores.json
   ```
2. 生成 `score-summary.json`（完整结构见下），write。
3. 生成 `analysis-report.md`（≤ 500 字，含总览表+主要问题≤5项+修订摘要≤3项），write。
4. 合并所有 chunk 文件为最终 revised-faq.md（零补齐文件名按字典序即题序）：
   ```
   exec cat {task-dir}/output/revised-faq-chunk-*.md > {task-dir}/output/revised-faq.md
   ```
5. exec `ls -la {task-dir}/output/` 确认三件套存在。

### 阶段三：图片审核

仅审核阶段一记入清单的图片。本地图片用 read，外部 URL 图片按 R1 例外读取。视觉比对型号/接口/数字 vs original.md，不一致降 1 级。评分理由仍以文字证据为主。

### 阶段四：输出生成与自检

> 唯一允许行为：连续调用 write/exec tool，禁止输出进度文字。

**Turn 1**：如果阶段二尚未生成三件套，先补写 `score-summary.json` + `analysis-report.md`。
**Turn 2**：自检题数、块进度、证据 grep。

**score-summary.json 结构**：
```json
{
  "task_id": "<from meta.json>", "analyzed_at": "<ISO8601 UTC>",
  "agent_id": "faq-analysis-v2", "model": "<runtime>", "skill_version": "3.2.1-map-reduce-mini",
  "total_questions": 0, "score_distribution": {"score_1":0,"score_2":0,"score_3":0},
  "pass_rate": 0.0, "usable_rate": 0.0,
  "per_question_scores": [{"q":1,"score":1,"reason":"...","evidence":"original.md §X.Y","evidence_text":"逐字片段"}],
  "score_2_questions": [{"q":3,"issue":"..."}], "score_3_questions": [{"q":7,"issue":"..."}]
}
```

**自检命令**（所有 grep 必须避开"无匹配=exit 1"陷阱，全部用 awk 计数 + 显式 exit 码）：
```
exec awk '/^## .*[ \t]*(问题|Q)[ \t]*[0-9]+/ || /^### .*[ \t]*(问题|Q)[ \t]*[0-9]+/ {c++} END{print c+0}' {task-dir}/faq.md
exec awk '/^## .*[ \t]*(问题|Q)[ \t]*[0-9]+/ || /^### .*[ \t]*(问题|Q)[ \t]*[0-9]+/ {c++} END{print c+0}' {task-dir}/output/revised-faq.md
exec cat {task-dir}/output/progress.json | jq '[.totalQuestions, .totalChunks, .nextChunk] | @tsv'
exec cat {task-dir}/output/score-summary.json | jq ".total_questions, (.per_question_scores | length)"
exec expected=$(cat {task-dir}/output/progress.json | jq -r '.totalChunks'); found=$(ls {task-dir}/output/batch-*-scores.json 2>/dev/null | wc -l | tr -d ' '); [ "$found" -eq "$expected" ] && echo "✅ batch 文件齐全: $found/$expected" || { echo "❌ batch 文件缺失: $found/$expected"; exit 1; }
exec faq_n=$(awk '/^## .*[ \t]*(问题|Q)[ \t]*[0-9]+/ || /^### .*[ \t]*(问题|Q)[ \t]*[0-9]+/ {c++} END{print c+0}' {task-dir}/faq.md); score_n=$(cat {task-dir}/output/score-summary.json | jq '.per_question_scores | length'); [ "$faq_n" -eq "$score_n" ] && echo "✅ 题数一致: $faq_n" || { echo "❌ 题数不一致: faq=$faq_n score=$score_n"; exit 1; }
exec for q in $(cat {task-dir}/output/score-summary.json | jq -r '.per_question_scores[].q'); do text=$(cat {task-dir}/output/score-summary.json | jq -r ".per_question_scores[]|select(.q==$q)|.evidence_text"); [ -n "$text" ] && { grep -nF "$text" {task-dir}/original.md >/dev/null 2>&1 && echo "✅ 问题$q" || echo "❌ 问题$q 证据不在原文"; } || echo "⚠️ 问题$q 缺 evidence_text"; done | tee {task-dir}/output/.evidence-check.txt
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
- 上下文 > 70% → 立即 write 当前块结果 + progress.json，然后继续下一块

---

## 结束前自检

三个文件齐全？progress.nextChunk == totalChunks？题数一致？每条 evidence_text 通过 grep？未用 memory/摘要作证据？报告 ≤ 500 字？未引入原文外信息？全部通过 → 输出总结（≤ 200 字）。
