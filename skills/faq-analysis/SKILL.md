---
name: faq-analysis
description: FAQ文档对比分析技能 — 以原始技术文档为唯一权威信息源，单会话逐题核对、证据链校验、输出评分报告
user-invocable: true
version: 3.3-single-session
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

**R2 证据链 + 原文校验**：每条评分必须给出精确引用（§章节号 + 逐字片段 ≤ 2 行）。写不出引用位置禁止给 1 分。`evidence_text` 字段必须是 original.md 逐字片段，阶段四自检时 `grep -nF` 必须命中。若 FAQ 内容超出 original.md 范围导致无法校验，强制 3 分；若内容在原文范围内但无法逐字验证，下调至 2 分。

**R3 范围闭合**：不引入外部链接/第三方文档/业内常识。FAQ 答案超出 original.md 覆盖范围或无法在其中找到对应证据 → 评 3 分 + 注明"original.md 未覆盖/无法核对"。仅在原文范围内但表述不确定 → 可评 2 分 + 注明具体原因。

**R4 一次性完整执行**：当前会话内完成四阶段，禁止子 agent/委派/切技能。

**R5 输出契约**：必须写出 3 个文件，缺一不可：`{task-dir}/output/revised-faq.md`、`analysis-report.md`、`score-summary.json`。

**R6 tool 闭环**：每 turn 最多 2 个 tool。禁止未调用 tool 就输出"已完成"。阶段四强制连续 write/exec。

**R7 题数一致性**：revised-faq.md 题数 == faq.md 题数 == score-summary.json 的 total_questions == per_question_scores.length。阶段四强制自检。

**R8 OpenViking 边界**：OpenViking 仅作检索加速，不是信息源。
- 允许：`ov add-resource` 注册当前任务文档、`ov tree`/`ov ls` 获取结构、`ov find` 检索关键词返回 URI、`ov read --layer L2 --no-summary` 加载原文。
- 禁止：`ov memory recall`/`store` 作为评分依据、读取 `.abstract`/`.overview` 摘要作为证据、跨任务检索、依赖自动 session 管理。
- 降级：OpenViking 不可用时 → 用 `read`/`grep`/`sed` 直接操作原始文件，所有红线仍生效。

**R9 上下文预算与中止**：阶段零必须估算 `original.md + faq.md` 总字符。若超过安全预算，必须立即写齐 3 件套并标记 `abort_reason: context_overflow`，不得强行分析。
- 安全预算：优先读取 `meta.json.contextBudgetChars`，否则默认 300000 字符。
- 安全线：总字符 > 预算 × 0.9 即中止。

**R10 上下文兜底（flush）**：分析过程中若明显感到上下文即将耗尽（响应变慢、系统提示截断、已读原文累积过大），必须立即停止剩余题目。已分析题写入 `score-summary.json`，未分析题在 `score_2_questions` 中标记 `"issue": "未完成-上下文占用过高"`，并确保 3 件套完整。

---

## 输入

`--task-dir`（必需）：任务目录，含 `original.md`（权威源）、`faq.md`（待分析）、`images/`、`meta.json`、`output/`。

---

## 四阶段流程（严格顺序，每 turn ≤ 2 tool）

### 阶段零：规模预检与题数统计

1. **统计题数 N**：
   - 首选 heading 匹配：
     ```
     exec awk '/^## .*[ \t]*(问题|Q)[ \t]*[0-9]+/ || /^### .*[ \t]*(问题|Q)[ \t]*[0-9]+/ {c++} END{print c+0}' {task-dir}/faq.md
     ```
   - 若结果为 0，加粗/纯文本兜底：
     ```
     exec awk '/[ \t]*(问题|Q)[ \t]*[0-9]+/ {c++} END{print c+0}' {task-dir}/faq.md
     ```
   - **零题 guard**：若 N == 0，write 空 `revised-faq.md`、write `score-summary.json`（`total_questions: 0`，数组为空），write `analysis-report.md`（内容"未检测到题目"），然后进入阶段四做文件存在性检查即可结束。

2. **上下文预算检查**：
   ```
   exec total=$(awk 'BEGIN{c=0} {c+=length($0)+1} END{print c}' {task-dir}/original.md {task-dir}/faq.md); budget=$(cat {task-dir}/meta.json | jq -r '.contextBudgetChars // 300000'); safe=$(awk -v b="$budget" 'BEGIN{printf "%.0f", b*0.9}'); echo "CONTEXT_CHECK chars=$total safe=$safe abort=$( [ "$total" -gt "$safe" ] && echo true || echo false )"
   ```
   - 若 `abort=true`，立即执行**中止流程**：
     - `exec cp {task-dir}/faq.md {task-dir}/output/revised-faq.md`
     - write `analysis-report.md`：内容固定为 `CONTEXT_OVERFLOW_ABORT: 输入字符数超过单会话安全预算，未进行分析。`
     - write `score-summary.json`（`total_questions` 为上面统计的 N，`abort_reason: context_overflow`，`abort_detail` 含字符数与预算，per_question_scores 为空）
     - `exec ls -la {task-dir}/output/`
     - 结束任务。

### 阶段一：结构映射

1. read `original.md`，建立章节-表格-图片层级索引（ lightweight，不必全文载入上下文）。
2. read `faq.md`，建立问题清单。
3. read `meta.json` 验证元数据。

产出：内存索引，不写文件。

### 阶段二：逐条核对（核心 — 三步锚定）

对每题 q_i 严格执行：

**Step A 检索定位**：在 original.md 索引中定位答案来源章节。OpenViking 可用时：`ov find "<关键词>" --uri viking://resources/{task-id}/original`，返回 top-3 章节路径，仅定位不取摘要。

**Step B 加载原文**：读取定位章节的逐字原文（≤ 2 行）。OpenViking：`ov read <uri> --layer L2 --no-summary`；降级：`sed -n 'X,Yp' {task-dir}/original.md`。必须是原文字节，禁止摘要。

**Step C 原文校验（强制）**：`grep -nF "<拟引用片段>" {task-dir}/original.md`，必须命中，否则禁止评 1 分。

比对 FAQ 答案 vs 证据片段，给出评分 + 理由 + evidence_text。

**评分**：
- 1 分 = 逐字一致 + 参数 100% 匹配 + grep 通过。
- 2 分 = 仅在原文范围内：参数微差 / 歧义 / 不完整 / 只能定位相关段落但无法逐字验证 / 不确定。必须在 reason 中注明具体原因（`需人工复核` / `证据不足` / `原文转述`）。
- 3 分 = 以下任一情况：
  - FAQ 答案与 original.md 原文证据存在明确矛盾（参数错误、范围错误、结论相反）——`evidence_text` 必须是原文中与之矛盾的逐字片段；
  - FAQ 内容超出 original.md 覆盖范围，无法 grep 到对应证据——`evidence_text` 必须置空字符串 `""`，`evidence` 写 `"original.md 未覆盖"`（自检时凭此豁免 grep 校验）。

**禁止 1 分的情况**：写不出引用位置、引用是概括非逐字、混入原文外信息、grep 校验未通过。

每 5-10 题在 thinking 中自检：是否用了"业内做法"？引用是否给了 §章节号？evidence_text 能否 grep 到？累计上下文是否过大？若过大，按 R10 flush。

### 阶段三：图片审核

仅审核阶段二记入清单的图片。本地图片用 read，外部 URL 图片按 R1 例外读取。视觉比对型号/接口/数字 vs original.md，不一致降 1 级。评分理由仍以文字证据为主。

**图片保留强制要求**：`revised-faq.md` 必须保留 `faq.md` 中所有 `![...](...)` 图片链接，不得删除、不得改路径。

### 阶段四：输出生成与自检

> 唯一允许行为：连续调用 write/exec tool，禁止输出进度文字。

**Turn 1**：write `revised-faq.md`（保留原结构，修订点用 `> **修订**: ...` 标记）+ `exec ls -la {task-dir}/output/`
**Turn 2**：write `analysis-report.md`（≤ 500 字，含总览表+主要问题≤5项+修订摘要≤3项）+ `exec wc -l {task-dir}/output/analysis-report.md`
**Turn 3**：write `score-summary.json`（content 必须是 JSON.stringify 后的字符串）+ `exec cat {task-dir}/output/score-summary.json | jq .total_questions`
**Turn 4**：自检（R7 题数 + R2 证据 grep 校验 + 图片数量校验）

**score-summary.json 结构**：
```json
{
  "task_id": "<from meta.json>", "analyzed_at": "<ISO8601 UTC>",
  "agent_id": "faq-analysis-v2", "model": "<runtime>", "skill_version": "3.3-single-session",
  "total_questions": 0, "score_distribution": {"score_1":0,"score_2":0,"score_3":0},
  "pass_rate": 0.0, "usable_rate": 0.0,
  "per_question_scores": [{"q":1,"score":1,"reason":"...","evidence":"original.md §X.Y","evidence_text":"逐字片段"}],
  "score_2_questions": [{"q":3,"issue":"..."}], "score_3_questions": [{"q":7,"issue":"..."}]
}
```

**Turn 4 自检命令**（所有 grep 必须避开"无匹配=exit 1"陷阱，全部用 awk 计数 + 显式 exit 码）：
```
exec awk '/^## .*[ \t]*(问题|Q)[ \t]*[0-9]+/ || /^### .*[ \t]*(问题|Q)[ \t]*[0-9]+/ {c++} END{print c+0}' {task-dir}/faq.md
exec awk '/^## .*[ \t]*(问题|Q)[ \t]*[0-9]+/ || /^### .*[ \t]*(问题|Q)[ \t]*[0-9]+/ {c++} END{print c+0}' {task-dir}/output/revised-faq.md
exec cat {task-dir}/output/score-summary.json | jq ".total_questions, (.per_question_scores | length)"
exec img_faq=$(grep -cE '!\[[^]]*\]\([^)]+\)' {task-dir}/faq.md || true); img_rev=$(grep -cE '!\[[^]]*\]\([^)]+\)' {task-dir}/output/revised-faq.md || true); [ "$img_faq" -eq "$img_rev" ] && echo "✅ 图片数量一致: $img_faq" || echo "❌ 图片数量不一致: faq=$img_faq revised=$img_rev"
exec for q in $(cat {task-dir}/output/score-summary.json | jq -r '.per_question_scores[].q'); do row=$(cat {task-dir}/output/score-summary.json | jq -c ".per_question_scores[]|select(.q==$q)"); text=$(echo "$row" | jq -r '.evidence_text'); score=$(echo "$row" | jq -r '.score'); if [ "$score" = "3" ] && [ -z "$text" ]; then echo "✅ Q$q 超范围豁免"; elif [ -n "$text" ]; then grep -nF "$text" {task-dir}/original.md >/dev/null 2>&1 && echo "✅ Q$q" || echo "❌ Q$q 证据不在原文"; else echo "⚠️ Q$q 缺 evidence_text"; fi; done | tee {task-dir}/output/.evidence-check.txt
exec f={task-dir}/output/.evidence-check.txt; [ -f "$f" ] || { echo "[ERR] 校验文件不存在: $f" >&2; exit 2; }; fails=$(awk '/^❌|^⚠️/{c++} END{print c+0}' "$f"); if [ "$fails" -eq 0 ]; then echo "✅ 全部通过 ($(wc -l < "$f") 题)"; else echo "[FAIL] 发现 $fails 个失败/警告项："; grep -E "^❌|^⚠️" "$f"; exit 1; fi
```

退出码语义（精细化三档）：
- exit 0：自检全部通过（无 ❌ 无 ⚠️）—— OpenClaw UI 不会误报
- exit 1：找到 ❌/⚠️ → 真有失败需修正（按下方规则下调分数后重新 write + 重跑自检）
- exit 2：校验文件读不开 → 真错误（流程上游 tee 失败，需要排查）

**校验结果处理（二分规则，与 R2/R3 对齐，禁止其他处理方式）**：
- ❌ 证据 grep 不到，先判定原因，二选一：
  - FAQ 内容超出 original.md 覆盖范围 → 下调至 **3 分** + reason 追加"超出 original.md 范围，证据无法定位"；
  - 内容在原文范围内但 evidence_text 非逐字（转述/概括）→ 改为逐字片段后重跑校验；仍无法逐字命中 → 下调至 **2 分** + reason 追加"缺少逐字证据，需人工复核"。
- ⚠️ 缺 evidence_text：能补出逐字片段 → 补齐后维持原分；补不出 → 按 ❌ 同规则二分处理。

修正后重新 write + 重新校验，直至 exit 0。

---

## 终止条件

- original.md/faq.md 不存在或空 → 报错，不写输出
- 题数 = 0 → 写空 revised-faq.md + score-summary.json(total=0)
- 单题 5 次 tool call 无定论 → 评 2 分"需人工复核"
- 上下文占用接近上限 → 按 R10 flush 已分析部分，剩余题目标"未完成-上下文占用过高"

---

## 结束前自检

三个文件齐全？题数一致？每条 evidence_text 通过 grep？图片数量一致？未用 memory/摘要作证据？报告 ≤ 500 字？未引入原文外信息？全部 ✅ → 输出总结（≤ 200 字）。
