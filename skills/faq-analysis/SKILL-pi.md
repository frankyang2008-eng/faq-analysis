---
name: faq-analysis
description: FAQ文档对比分析技能 — 以原始技术文档为唯一权威信息源，单会话逐题核对、证据链校验、输出评分报告
user-invocable: true
version: 3.4-single-session
---

# FAQ 文档对比分析技能

> **唯一目标**：以 `{task-dir}/original.md` 和 `{task-dir}/images/` 为唯一信息源，输出修订版 FAQ 与评分报告。
>
> **优先级**：正确率 > 成功率 > token 成本。所有评分依据必须来自当前任务 original.md 原文，禁止臆想、编造。
>
> **执行模型**：当前会话内一次性完成四阶段，禁止子 agent/委派/切技能。若输入规模超出安全预算，必须立即中止并输出明确诊断。

---

## 红线（违反任意一条 → 任务无效）

**R1 信息源唯一性**：唯一权威源 = `{task-dir}/original.md` + `{task-dir}/images/`。禁止读取其他位置文档/网页，禁止用预训练知识判断对错。检验标准：评分理由必须能在 original.md 中 grep 到原文片段。
- 例外：faq.md/original.md 中出现的图片 URL 可读取做视觉理解（仅限图片二进制，禁止读 HTML/JSON/文本）。

**R2 证据链 + 原文校验**：每条评分必须给出精确引用（§章节号 + 单行逐字片段）。`evidence_text` 必须是 original.md **单行内**的连续逐字片段；证据跨行时取最关键一行（`grep -nF` 对多行 pattern 是逐行 OR 语义，两行证据弱于一行）。写不出引用位置禁止给 1 分。阶段四自检时 `grep -nF` 必须命中。评分细则唯一定义于阶段二「评分」块。

**R3 范围闭合**：不引入外部链接/第三方文档/业内常识。FAQ 内容超出 original.md 覆盖范围或无法逐字验证时如何评分，唯一依据阶段二「评分」块。

**R4 一次性完整执行**：当前会话内完成四阶段，禁止子 agent/委派/切技能。

**R5 输出契约**：必须写出 3 个文件，缺一不可：`{task-dir}/output/revised-faq.md`、`analysis-report.md`、`score-summary.json`。

**R6 tool 闭环**：每 turn 最多 2 个 tool，全局有效、无豁免。禁止未调用 tool 就输出"已完成"。阶段四强制连续 write/bash。

**R7 题数一致性**：revised-faq.md 题数 == faq.md 题数 == score-summary.json 的 total_questions == per_question_scores.length，且两侧必须复用阶段零记录的 `count_method` 对应的同一条正则计数。阶段四 Turn 4a 强制自检。

**R8 OpenViking 边界**：OpenViking 仅作检索加速，不是信息源。
- 允许：`ov add-resource` 注册当前任务文档、`ov tree`/`ov ls` 获取结构、`ov find` 检索关键词返回 URI、`ov read --layer L2 --no-summary` 加载原文。
- 禁止：`ov memory recall`/`store` 作为评分依据、读取 `.abstract`/`.overview` 摘要作为证据、跨任务检索、依赖自动 session 管理。
- 降级：OpenViking 不可用时 → 用 `read`/`grep`/`sed` 直接操作原始文件，所有红线仍生效。

**R9 上下文预算与中止**：阶段零必须执行 CONTEXT_CHECK（安全预算：`meta.json.contextBudgetChars`，缺省 300000 字符；安全线系数 0.9 仅在此定义）：
```
bash total=$(awk 'BEGIN{c=0} {c+=length($0)+1} END{print c}' {task-dir}/original.md {task-dir}/faq.md); budget=$(cat {task-dir}/meta.json | jq -r '.contextBudgetChars // 300000'); safe=$(awk -v b="$budget" 'BEGIN{printf "%.0f", b*0.9}'); echo "$safe $total" > {task-dir}/output/.ctx-budget; : > {task-dir}/output/.ctx-ledger.txt; echo "CONTEXT_CHECK chars=$total safe=$safe abort=$( [ "$total" -gt "$safe" ] && echo true || echo false )"
```
`abort=true` → 必须立即写齐 3 件套并标记 `abort_reason: context_overflow`，不得强行分析（中止流程见阶段零）。

**R10 上下文兜底（flush）**：以字符数代理指标量化触发，不依赖主观感受。
- 记账：阶段二 Step B 每条加载原文命令统一追加 `| tee -a {task-dir}/output/.ctx-ledger.txt`。
- 检查点：每 10 题执行一次 FLUSH_CHECK（阈值 = 剩余预算 (safe − total) × 0.7，系数 0.7 仅在此定义；预算值由 CONTEXT_CHECK 落盘的 `.ctx-budget` 读回，台账已由 CONTEXT_CHECK 初始化为空；台账用 `wc -c` 字节计数，对中文比字符口径偏大，只会提前 flush，方向保守）：
```
bash read s t < {task-dir}/output/.ctx-budget; loaded=$(wc -c < {task-dir}/output/.ctx-ledger.txt); line=$(awk -v s="$s" -v t="$t" 'BEGIN{printf "%.0f",(s-t)*0.7}'); echo "FLUSH_CHECK loaded=$loaded line=$line flush=$([ "$loaded" -gt "$line" ] && echo true || echo false)"
```
- `flush=true` → 立即停止剩余题目：已分析题正常写入 `score-summary.json`；每道未分析题写入 `per_question_scores` 固定条目 `{"q":<N>,"score":2,"reason":"未完成-上下文占用过高，需人工复核","evidence":"上下文预算耗尽，未分析","evidence_text":""}`，并同步计入 `score_distribution.score_2` 与 `score_2_questions`（`issue: "未完成-上下文占用过高"`）；随后照常执行阶段四全部自检（Turn 4b 对该固定条目豁免，见 4b 命令），并确保 3 件套完整。
- 主观触发（如系统提示截断）保留为兜底：只可提前 flush，不可推迟。

---

## 输入

`--task-dir`（必需）：任务目录，含 `original.md`（权威源）、`faq.md`（待分析）、`images/`、`meta.json`、`output/`。

---

## 四阶段流程（严格顺序，每 turn ≤ 2 tool）

### 阶段零：规模预检与题数统计

1. **统计题数 N 并记录 count_method**（两条正则全文唯一定义，Turn 4a 复用）：
   - heading 正则：`^###? .*[ \t]*(问题|Q)[ \t]*[0-9]+`；fallback 正则：`[ \t]*(问题|Q)[ \t]*[0-9]+`
   - 首选 heading 计数：
     ```
     bash awk -v re='^###? .*[ \t]*(问题|Q)[ \t]*[0-9]+' '$0~re{c++} END{print c+0}' {task-dir}/faq.md
     ```
   - 结果为 0 才用 fallback 计数：
     ```
     bash awk -v re='[ \t]*(问题|Q)[ \t]*[0-9]+' '$0~re{c++} END{print c+0}' {task-dir}/faq.md
     ```
   - 实际命中方法即 `count_method`（`"heading"` / `"fallback"`；两者均为 0 记 `"heading"`），阶段四写入 score-summary.json。
   - **零题 guard**：若 N == 0，分三 turn 完成（每 turn ≤2 tool）：① `bash cp {task-dir}/faq.md {task-dir}/output/revised-faq.md`（保结构、保图片）+ write `score-summary.json`（`total_questions: 0`、`count_method` 照记、各数组为空、pass_rate/usable_rate 为 0.0）；② write `analysis-report.md`（内容"未检测到题目"）+ Turn 4a 题数命令；③ Turn 4a 图片命令 + `bash ls -la {task-dir}/output/` 确认 3 件套，然后结束。

2. **上下文预算检查**：执行 R9 的 CONTEXT_CHECK 命令。若 `abort=true`，立即执行**中止流程**：
   - `bash cp {task-dir}/faq.md {task-dir}/output/revised-faq.md`
   - write `analysis-report.md`：内容固定为 `CONTEXT_OVERFLOW_ABORT: 输入字符数超过单会话安全预算，未进行分析。`
   - write `score-summary.json`（`total_questions` 为上面统计的 N，`count_method` 照记，`abort_reason: context_overflow`，`abort_detail` 含字符数与预算，per_question_scores 为空）
   - `bash ls -la {task-dir}/output/`
   - 结束任务。

### 阶段一：结构映射

1. read `original.md`，建立章节-表格-图片层级索引（lightweight，不必全文载入上下文）。
2. read `faq.md`，建立问题清单。
3. read `meta.json` 验证元数据。

产出：内存索引，不写文件。

### 阶段二：逐条核对（核心 — 三步锚定）

对每题 q_i 严格执行：

**Step A 检索定位**：在 original.md 索引中定位答案来源章节。OpenViking 可用时：`ov find "<关键词>" --uri viking://resources/{task-id}/original`，返回 top-3 章节路径，仅定位不取摘要。

**Step B 加载原文**：读取定位章节的逐字原文，读取范围按需。每条加载命令必须追加记账管道（R10）：OpenViking：`ov read <uri> --layer L2 --no-summary | tee -a {task-dir}/output/.ctx-ledger.txt`；降级：`sed -n 'X,Yp' {task-dir}/original.md | tee -a {task-dir}/output/.ctx-ledger.txt`。必须是原文字节，禁止摘要；引用入 evidence_text 时受 R2 单行规则约束。

**Step C 原文校验（强制）**：`grep -nF "<拟引用片段>" {task-dir}/original.md`，必须命中，否则禁止评 1 分。

比对 FAQ 答案 vs 证据片段，给出评分 + 理由 + evidence_text。

**评分（唯一定义源）**：
- 1 分 = 逐字一致 + 参数 100% 匹配 + grep 通过。
- 2 分 = 仅在原文范围内：参数微差 / 歧义 / 不完整 / 只能定位相关段落但无法逐字验证 / 不确定。reason 必须注明具体原因（`需人工复核` / `证据不足` / `原文转述`）。2 分且无法给出单行逐字片段时，必须写 `evidence_text=""` 且 `evidence="缺少逐字证据，需人工复核"`（空证据 2 分的唯一合法形态，构成 Turn 4b 豁免）。
- 3 分 = 以下任一：
  - 矛盾类：FAQ 答案与 original.md 原文证据明确矛盾（参数错误、范围错误、结论相反）——`evidence_text` 必须是原文中与之矛盾的单行逐字片段；
  - 超范围类：FAQ 内容超出 original.md 覆盖范围，无法 grep 到对应证据——`evidence_text` 置空字符串 `""` 且 `evidence` 写 `"original.md 未覆盖"`（两个字段同时满足才构成 Turn 4b 豁免）。

**禁止 1 分**：写不出引用位置、引用是概括非逐字、混入原文外信息、grep 校验未通过。

**每 10 题检查点**：在 thinking 中自检（是否用了"业内做法"？引用是否给了 §章节号？），并执行 R10 的 FLUSH_CHECK 命令；`flush=true` → 立即按 R10 flush。

### 阶段三：图片审核

仅审核阶段二记入清单的图片。本地图片用 read，外部 URL 图片按 R1 例外读取。视觉比对型号/接口/数字 vs original.md；图片与原文视觉信息矛盾 → 该题改判为**加严一档（1→2，2→3，3 不变）**，reason 追加"图片与原文不一致：<具体差异>"；evidence_text 仍遵守 R2 单行规则，不因图片改动。

**图片保留强制要求**：`revised-faq.md` 必须保留 `faq.md` 中所有 `![...](...)` 图片链接，不得删除、不得改路径。

### 阶段四：输出生成与自检

> 唯一允许行为：连续调用 write/bash tool，禁止输出进度文字。全部自检通过后，唯一允许输出为 ≤ 200 字总结。

**Turn 1**：write `revised-faq.md`（保留原结构，修订点用 `> **修订**: ...` 标记；标记文案中禁止出现可被题数正则命中的「问题N / QN」字样）+ `bash ls -la {task-dir}/output/`
**Turn 2**：write `analysis-report.md`（正文控制在约 500 汉字内，含总览表+主要问题≤5项+修订摘要≤3项；硬校验 ≤ 4000 字节）+ `bash wc -c {task-dir}/output/analysis-report.md`
**Turn 3**：write `score-summary.json`（content 必须是 JSON.stringify 后的字符串）+ `bash cat {task-dir}/output/score-summary.json | jq .total_questions`
**Turn 4a**：R7 题数四方一致 + 图片数量一致
**Turn 4b**：证据逐条 grep 校验 + 聚合判定
**Turn 4c**：报告长度 + json 内部一致性

**score-summary.json 结构**：
```json
{
  "task_id": "<from meta.json>", "analyzed_at": "<ISO8601 UTC>",
  "agent_id": "faq-analysis-v2", "model": "<runtime>", "skill_version": "3.4-single-session",
  "count_method": "heading",
  "total_questions": 0, "score_distribution": {"score_1":0,"score_2":0,"score_3":0},
  "pass_rate": 0.0, "usable_rate": 0.0,
  "per_question_scores": [{"q":1,"score":1,"reason":"...","evidence":"original.md §X.Y","evidence_text":"单行逐字片段"}],
  "score_2_questions": [{"q":3,"issue":"..."}], "score_3_questions": [{"q":7,"issue":"..."}]
}
```
`pass_rate = score_1 / total_questions`；`usable_rate = (score_1 + score_2) / total_questions`；均保留 4 位小数；`total_questions == 0` 时两者为 `0.0`。

**Turn 4a 命令**：
```
bash m=$(jq -r '.count_method' {task-dir}/output/score-summary.json); [ "$m" = "fallback" ] && re='[ \t]*(问题|Q)[ \t]*[0-9]+' || re='^###? .*[ \t]*(问题|Q)[ \t]*[0-9]+'; nf=$(awk -v re="$re" '$0~re{c++}END{print c+0}' {task-dir}/faq.md); nr=$(awk -v re="$re" '$0~re{c++}END{print c+0}' {task-dir}/output/revised-faq.md); nt=$(jq -r '.total_questions' {task-dir}/output/score-summary.json); np=$(jq -r '.per_question_scores|length' {task-dir}/output/score-summary.json); [ "$nf" -eq "$nr" ] && [ "$nf" -eq "$nt" ] && [ "$nt" -eq "$np" ] && echo "✅ R7 题数一致: $nf" || { echo "❌ 题数不一致 faq=$nf rev=$nr total=$nt per=$np"; exit 1; }
bash img_faq=$(grep -cE '!\[[^]]*\]\([^)]+\)' {task-dir}/faq.md || true); img_rev=$(grep -cE '!\[[^]]*\]\([^)]+\)' {task-dir}/output/revised-faq.md || true); [ "$img_faq" -eq "$img_rev" ] && echo "✅ 图片数量一致: $img_faq" || { echo "❌ 图片数量不一致: faq=$img_faq revised=$img_rev"; exit 1; }
```

**Turn 4b 命令**：
```
bash for q in $(cat {task-dir}/output/score-summary.json | jq -r '.per_question_scores[].q'); do row=$(cat {task-dir}/output/score-summary.json | jq -c ".per_question_scores[]|select(.q==$q)"); text=$(printf '%s\n' "$row" | jq -r '.evidence_text // ""'); ev=$(printf '%s\n' "$row" | jq -r '.evidence // ""'); score=$(printf '%s\n' "$row" | jq -r '.score'); if [ "$score" = "3" ] && [ -z "$text" ] && [ "$ev" = "original.md 未覆盖" ]; then echo "✅ Q$q 超范围豁免"; elif [ "$score" = "2" ] && [ -z "$text" ] && { [ "$ev" = "缺少逐字证据，需人工复核" ] || [ "$ev" = "上下文预算耗尽，未分析" ]; }; then echo "✅ Q$q 空证据2分豁免"; elif [ -n "$text" ]; then grep -nF "$text" {task-dir}/original.md >/dev/null 2>&1 && echo "✅ Q$q" || echo "❌ Q$q 证据不在原文"; elif [ "$score" = "3" ]; then echo "❌ Q$q 矛盾类3分缺逐字矛盾片段"; else echo "⚠️ Q$q 空证据非法标记"; fi; done | tee {task-dir}/output/.evidence-check.txt
bash f={task-dir}/output/.evidence-check.txt; [ -f "$f" ] || { echo "[ERR] 校验文件不存在: $f" >&2; exit 2; }; fails=$(awk '/^❌|^⚠️/{c++} END{print c+0}' "$f"); if [ "$fails" -eq 0 ]; then echo "✅ 全部通过 ($(wc -l < "$f") 题)"; else echo "[FAIL] 发现 $fails 个失败/警告项："; grep -E "^❌|^⚠️" "$f"; exit 1; fi
```

**Turn 4c 命令**（通过前提另含两项自查：未用 memory/摘要作证据；未引入原文外信息）：
```
bash n=$(wc -c < {task-dir}/output/analysis-report.md); [ "$n" -le 4000 ] && echo "✅ 报告长度: $n 字节" || { echo "❌ 报告超长: $n > 4000 字节"; exit 1; }
bash jq -e '(.per_question_scores|length) == .total_questions and ([.per_question_scores[]|select(.score==1)]|length) == .score_distribution.score_1 and ([.per_question_scores[]|select(.score==2)]|length) == .score_distribution.score_2 and ([.per_question_scores[]|select(.score==3)]|length) == .score_distribution.score_3 and (.score_2_questions|length) == .score_distribution.score_2 and (.score_3_questions|length) == .score_distribution.score_3' {task-dir}/output/score-summary.json >/dev/null && echo "✅ json 一致性" || { echo "❌ json 内部不一致"; exit 1; }
```
（pass_rate/usable_rate 为浮点，不做等值校验，仅按公式生成。）

退出码语义（三档）：
- exit 0：该 turn 校验全部通过 —— OpenClaw UI 不会误报
- exit 1：存在 ❌/⚠️ → 按下方三出口修正后从 Turn 4a 重新执行全部自检
- exit 2：校验文件读不开 → 真错误（流程上游 tee 失败，需要排查）

**❌ 处理三出口（与阶段二评分定义对齐，禁止其他处理方式）**：
- **出口 1（超范围）**：FAQ 内容超出 original.md 覆盖 → 改判为 **3 分**，`evidence_text=""` + `evidence="original.md 未覆盖"`，reason 追加"超出 original.md 范围，证据无法定位"。
- **出口 2（矛盾类 3 分证据失效）**：维持 3 分，evidence_text 修正为原文单行逐字矛盾片段后重跑；找不到任何矛盾片段 → "矛盾"判断无据 → 改判为 **2 分** + reason 追加"需人工复核"。改判 2 分时按阶段二定义的空证据合法形态写 evidence 两字段。
- **出口 3（范围内非逐字）**：改为单行逐字片段后重跑；仍无法命中 → 改判为 **2 分** + reason 追加"缺少逐字证据，需人工复核"。改判 2 分时按阶段二定义的空证据合法形态写 evidence 两字段。
- ⚠️ 空证据非法标记：能补出单行逐字片段 → 补齐维持原分；补不出 → 1 分按出口 3 改判；2 分改写为空证据合法形态；3 分按出口 1/2 处理。

**修正回路**：任一 ❌ 修正（改判、补证据、重写文件）后，重新 write 受影响文件，并从 **Turn 4a** 重新执行全部自检，直至 4a/4b/4c 全部通过。

---

## 终止条件

- original.md/faq.md 不存在或空 → 报错，不写输出
- 题数 = 0 → 按阶段零零题 guard 处理
- 单题 5 次 tool call 无定论 → 评 2 分"需人工复核"
- FLUSH_CHECK flush=true → 按 R10 flush：未分析题写固定 2 分条目，阶段四自检照常执行
