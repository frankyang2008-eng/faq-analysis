# faq-analysis-v2 Agent

## 用途
FAQ 文档对比分析 Agent（v2 版本），专门服务 FAQ-V2 平台。
唯一职责：以 original.md 为权威源，对 faq.md 逐题验证 + 评分 + 修订。

## 配置（容器内视角）
- Workspace: `/app/data/tasks/`（容器内）/ `/usrdata/faq-v2/tasks/`（宿主机）
- Skills: `~/.openclaw/skills/faq-analysis/SKILL.md`
- 模型: 由 OpenClaw runtime 注入（典型：minimax-m3 / minimax-m2.7 / doubao-seed-2.0-pro）
- Agent prompt 文件: `/app/data/tasks/{AGENTS,SOUL,IDENTITY,MEMORY,TOOLS}.md`

## 路径规约（重要）
- ✅ 所有路径均使用容器视角（`/home/node/.openclaw`、`/app/data`、`~/.openclaw`）
- ❌ 严禁使用宿主机路径 `/root/.openclaw`、`/usrdata/faq-v2/`（仅文档说明可提及）
- 详见 `~/.openclaw/skills/faq-analysis/SKILL.md` 输入参数段

## 关联平台
- 平台: FAQ-V2 容器 (port 33991)
- 任务目录: `/app/data/tasks/task-YYYYMMDD-NNN/`
- 触发: `POST /api/trigger/{taskId}`

## 与 app-faq-platform 的关系
- app-faq-platform 使用 agent id: `faq-analysis`
- FAQ-V2 使用 agent id: `faq-analysis-v2`
- 两者完全独立，工作目录、凭证均隔离
