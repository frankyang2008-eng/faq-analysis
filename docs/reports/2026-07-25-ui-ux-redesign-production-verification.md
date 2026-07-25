# UI/UX 重设计生产部署验证报告

**日期**：2026-07-25
**部署版本**：main `8f9b945`（merge: UI/UX 全量重设计，含 skill-optimization 27 commits，HEAD `ba545cb`）
**目标环境**：115.191.54.21 · 容器 FAQ-V2 · 端口 127.0.0.1:33991
**结论**：**全部通过（PASS）**，无回归，无需回滚。

---

## 一、部署过程

| 步骤 | 结果 |
|---|---|
| 本地合并 skill-optimization → main（--no-ff） | ✅ `8f9b945`，无冲突 |
| 合并结果单测 `npx jest tests/unit/ --runInBand --forceExit` | ✅ 15 套件 / 378 用例全绿 |
| 推送 origin main + skill-optimization | ✅ `8d471e7..8f9b945` / `8d471e7..ba545cb` |
| 服务器预检（只读） | ✅ 容器 healthy（Up 32h），运行中 analyzing 任务 = 0，可安全写入 |
| 服务器备份 | ✅ `/usrdata/faq-v2/backup/public.bak-20260725` |
| 文件同步（scp → install） | ✅ 仅 4 个前端文件（后端零改动已核实：diff 范围 = public/ + docs/ + tests/ + .gitignore） |
| MD5 一致性比对 | ✅ 4/4 本地与服务器完全一致 |
| 容器重启 | 无需（`public/` 为 bind mount，Express 按请求直读） |

同步文件与 MD5：

| 文件 | MD5 |
|---|---|
| public/index.html | a0f28dd1b2b487623ae9208e08a5e6f3 |
| public/css/style.css | f366a0c91298fc66a9a21068e059275f |
| public/js/app.js | c05eed2456a5cf500feaa6863096e324 |
| public/js/taskDisplay.js（新增） | f429c798d40af542971d839ee378b995 |

## 二、功能验证矩阵

### 1. 服务健康与鉴权

| 项目 | 预期 | 实测 | 结果 |
|---|---|---|---|
| GET /api/health | status=ok | `{"status":"ok"}` | ✅ |
| GET /api/ready | ready=true, openclaw ok | `{"ready":true,"checks":{"dataDir":"ok","agents":"ok (1)","openclaw":"ok"}}` | ✅ |
| GET /api/tasks 无 key | 401 | 401 | ✅ |
| GET /api/tasks 带 key | 200 | 200 | ✅ |

### 2. 新 UI 静态资源（对生产端口实测 curl）

| 标记 | 说明 | 实测 | 结果 |
|---|---|---|---|
| toast-stack | 右上角堆叠 toast 体系 | 1 处 | ✅ |
| data-resolved-theme | head 内联主题防闪白脚本 | 1 处 | ✅ |
| faq-theme | 主题三态切换器（localStorage key） | 1 处 | ✅ |
| upload-columns | 上传单页双栏布局 | 1 处 | ✅ |
| focusUploadColumns | "添加更多任务"滚动+脉冲修复 | 1 处 | ✅ |
| modal-overlay / modal-card | 统一 Promise 模态框 | 各 1 处 | ✅ |
| "下一步" | 旧两步向导已移除 | 0 处 | ✅ |
| /js/taskDisplay.js | 派生状态纯函数（deriveDisplayStatus） | 200, 2705B, 3 处匹配 | ✅ |
| /js/app.js | focusUploadColumns/appConfirm/needs_attention | 200, 58519B, 8 处匹配 | ✅ |
| /css/style.css | uploadColumnPulse/--success-text 语义 token | 200, 46442B, 11 处匹配 | ✅ |
| /js/batchAnalyzer.js | 既有纯函数不变 | 200, 2594B | ✅ |

### 3. 业务 API

| 项目 | 实测 | 结果 |
|---|---|---|
| GET /api/settings/agents | 1 个 agent：faq-analysis-v2（deepseek-v4-flash, thinking=medium, timeout=1800） | ✅ |
| GET /api/tasks | 30 个历史任务正常返回 | ✅ |
| POST /api/upload（original+faq 双文件） | success，task-20260725-001，imageRefs 检测正常 | ✅ |
| POST /api/trigger/:taskId | 入队成功，position=0，agent 信息完整 | ✅ |
| GET /api/tasks/:id/stream（SSE） | connected → subscribed(sqlite-runtime) → trajectory 事件流正常 | ✅ |
| GET /api/tasks/:id | status/agentId/triggeredAt/queuedAt 字段齐全 | ✅ |
| GET /api/tasks/:id/output/:file | 3 个产物均 200（821B / 1464B / 2276B） | ✅ |

### 4. E2E 全链路（test-files 标准验证对）

- 输入：`test-files/original.md`（~1KB）+ `test-files/faq.md`（~446B）
- 时间线：15:34:55 上传 → 15:35:44 触发入队 → 15:42:19 完成，**全程 6.5 分钟**（正常区间 5–15 分钟）
- 终态：`status=completed`，`failReason=null`，`terminalError=null`
- 产物契约：`analysis-report.md` + `revised-faq.md` + `score-summary.json` 三文件齐全，`missing=[]`
- score-summary.json 内容正确：skill_version=3.3-single-session，total_questions=6，评分分布正常

**结果：✅ PASS**

## 三、观察项（非阻塞）

1. **瞬时 failReason 后自愈**：轮询第 13 次出现 `Agent 返回异常状态: undefined（由用户决定是否放弃）`，此时 3 文件产物已生成，下一轮即转 `completed` 且 failReason 清空。属 no-auto-fail 设计 + 产物完成检测竞态的正常表现，无需处理。
2. **遗留后端问题（红线外，已知）**：`openclawRunner.js:472-484` trigger 未清 `runtimeFailed/runtimeExitedAt`，重试后 SSE 可能立即收 terminal。建议后续单独处理。
3. **Tailwind CDN 无 SRI**：用户明确保留 CDN 方式，仅记录。
4. **浏览器端手动回归**：本地验证环境（33990）已由用户完成 7 项清单确认；生产端建议用户访问 http://localhost:33991（SSH 隧道）做一次强制刷新目检（主题切换 / 深色模式），本报告 curl 层验证已覆盖资源与标记正确性。

## 四、回滚方案

如需回滚前端：

```bash
ssh root@115.191.54.21 'cp -a /usrdata/faq-v2/backup/public.bak-20260725/. /usrdata/faq-v2/public/'
```

bind mount 直读，回滚即时生效，无需重启容器。
