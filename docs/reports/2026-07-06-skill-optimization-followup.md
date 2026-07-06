# FAQ-V2 SKILL 优化后续事项

> 对应优化：`skills/faq-analysis/SKILL.md` 从 `3.2.1-map-reduce-mini` 精简为 `3.3-single-session`。
> 本文记录 **未在 3.3 中解决、需 runner/config 层配合** 的遗留项。

---

## 1. 上下文预算由 runner/config 注入（对应 review finding M1）

**现状**：3.3 在 SKILL 内硬编码默认预算 `300000` 字符、安全线 `0.6`，并通过 `meta.json.contextBudgetChars` 允许覆盖。但 SKILL 本身无法可靠获知当前 `--model` 的真实 context window。

**问题**：
- 若以后切换为 256K 模型，默认值可能过于乐观。
- 若切换为 1M 模型，默认值又可能过于保守，导致本可完成的任务被中止。

**建议方案**：
- `src/services/openclawRunner.js#buildCommand()` 在 `--message` 中注入 `--context-budget <chars>`；SKILL 解析后使用。
- 或 `fileManager.js` 在创建 `meta.json` 时写入 `contextBudgetChars`，从 `agents.json` 的模型配置或 `config/openclaw.json` 的 context window 推导。

**优先级**：中。当前生产使用 minimax-m3（512K），300000 字符默认值在典型 50-150 题任务下足够安全。

---

## 2. 小模型路径的 runner 级分块（对应 review finding M4）

**现状**：3.3 要求单会话完成全部分析。删除 SKILL 内 map-reduce 后，若任务落到小上下文模型（如 doubao-seed-2.0-mini），runner 没有任何分块能力，会退回 3.1-compact 的溢出风险。

**问题**：
- 历史 P0 事故正是 149 题任务 + mini 模型导致的 `context-overflow-midturn-precheck`。
- 仅依赖 minimax-m3 作为默认模型不能 100% 排除未来配置回退或降级测试。

**建议方案（二选一）**：
1. **保守**：`config/agents.json` / `configManager.js` 增加模型白名单校验，拒绝 context window < 256K 的模型用于 `faq-analysis` skill。
2. **完整**：在 `openclawRunner.js` 实现 `runChunkedAnalysis`：
   - 按题数将任务拆为多个 chunk；
   - 每个 chunk 使用 **新的 sessionKey** 启动一次 `openclaw agent`；
   - 每个 session 只处理该 chunk 的题目；
   - 最后由 runner 合并所有 chunk 的 `score-summary.json` 与 `revised-faq.md`。

**优先级**：中。建议先实施方案 1（模型白名单），方案 2 作为后续 enhancement。

---

## 3. 429 fallback 链需 staging 实证（对应历史坑 #12）

**现状**：`configManager.js` 已修复对象式 `model.primary` 覆盖 bug（`fc090a9`），`config/openclaw.json` 中 minimax-m3 配置了 `fallbacks`。

**问题**：OpenClaw 网关是否真的在 429/过载时对 string-model agent 走 fallbacks，目前只有配置层面的信心，缺乏注入测试的实证。

**建议**：
- 在 staging 环境通过网关日志或流量注入模拟 429，验证 `minimax-m3` → fallback 链路是否生效。
- 若 fallback 不生效，单 session 大任务在遇到限流时会直接 `length-truncated` 或 timeout。

**优先级**：低-中。日常任务量下不易触发，但一旦触发即 30 分钟超时。

---

## 4. `update_goal` / compaction 依赖声明（对应历史坑 #8）

**现状**：3.3 不再使用 `update_goal`，因此不再触发该问题。

**问题**：该问题本质是 OpenClaw 内部 compaction 导致 goal 句柄丢失，3.3 只是绕过了它，并没有修复。

**建议**：在运维文档中声明 FAQ-V2 依赖 OpenClaw ≥ 6.6.11（或对应修复版本）的 reasoning/final-answer 分离能力；升级网关前需在 staging 跑一遍端到端任务。

**优先级**：低。

---

## 结论

3.3-single-session 在 SKILL 层已解决：
- map-reduce 带来的文件排序、reduce 聚合、progress.json 复杂度；
- 题数翻倍、Q vs 问题格式、高压全给 3 分、证据链缺失等反幻觉漏洞；
- 上下文溢出时的明确中止出口（写齐 3 件套 + `abort_reason`）。

仍需要 runner/config 层配合的遗留项：
1. 上下文预算注入（避免硬编码）。
2. 小模型路径的显式限制或 runner 级分块。
3. 429 fallback 链的 staging 验证。
4. OpenClaw compaction/goal 版本依赖声明。

建议按 1 → 2 → 3 → 4 的顺序推进。
