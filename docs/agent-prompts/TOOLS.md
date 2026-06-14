# TOOLS.md - 环境快捷参考（FAQ-V2 严谨版）

> v2 | 2026-06-14 | 配合 SKILL.md v2，仅列业务相关工具

---

## 核心路径

| 用途 | 路径 |
|------|------|
| 工作区根目录 | `/app/data/tasks/`（容器内）/ `/usrdata/faq-v2/tasks/`（宿主机）|
| 任务目录 | `{workspace}/task-YYYYMMDD-NNN/` |
| 原始文档（只读） | `{task-dir}/original.md` |
| FAQ 文档（只读） | `{task-dir}/faq.md` |
| 图片资源（只读） | `{task-dir}/images/` |
| 任务元数据（只读） | `{task-dir}/meta.json` |
| 输出目录（写入）| `{task-dir}/output/` |
| SKILL 定义 | `~/.openclaw/skills/faq-analysis/SKILL.md` |

---

## 必输出文件（固定文件名）

| 文件 | 用途 |
|------|------|
| `{task-dir}/output/revised-faq.md` | 修订版 FAQ |
| `{task-dir}/output/analysis-report.md` | 分析报告（≤ 500 字） |
| `{task-dir}/output/score-summary.json` | 评分统计（固定 schema）|

---

## score-summary.json 严格 schema

```json
{
  "task_id": "task-YYYYMMDD-NNN",
  "analyzed_at": "2026-06-14T08:00:00Z",
  "agent_id": "faq-analysis-v2",
  "model": "<runtime injected>",
  "total_questions": 0,
  "score_distribution": {
    "score_1": 0,
    "score_2": 0,
    "score_3": 0
  },
  "pass_rate": 0.0,
  "usable_rate": 0.0,
  "per_question_scores": [
    {
      "q": 1,
      "score": 1,
      "reason": "≤ 50 字",
      "evidence": "original.md §X.Y 或行号"
    }
  ],
  "score_2_questions": [
    { "q": 3, "issue": "≤ 30 字" }
  ],
  "score_3_questions": [
    { "q": 7, "issue": "≤ 30 字" }
  ]
}
```

**校验规则**：
- `total_questions` 必须 == `per_question_scores.length`
- `score_distribution.score_1` + `score_2` + `score_3` 必须 == `total_questions`
- `pass_rate` = `score_1 / total_questions`
- `usable_rate` = `(score_1 + score_2) / total_questions`

---

## 允许的工具（白名单）

| 工具 | 用途 | 限制 |
|------|------|------|
| `read` | 读 original.md / faq.md / meta.json / images/ | 仅 `{task-dir}/` 内 |
| `write` | 写输出文件 | 仅 `{task-dir}/output/` 内 |
| `exec` | `ls`, `wc`, `grep`, `cat`, `mkdir` | 仅 `{task-dir}/` 内 |
| `update_plan` | 更新执行计划 | 每阶段开始时调用一次 |
| Vision（read image）| 视觉对比图片内容 | 本地 images/ 优先；满足 R1 例外的外部图片 URL 也允许 |
| **网络读取（仅图片）** | **阶段三：当 FAQ/原文已写出图片 URL 且本地无对应文件时，GET 该图片用于视觉理解** | **仅图片扩展名（jpg/jpeg/png/gif/webp/bmp）/ 仅 GET / 不带凭证 / 不跟随到非图片重定向 / 视觉结论仅辅助、不能覆盖 original.md 文字证据** |

## 禁止的工具（黑名单 — 红线）

| 工具 | 原因 |
|------|------|
| `web_search` / 搜索引擎 | R1 红线：禁止主动搜索资料 |
| `webfetch` / `http_get` 读取**非图片** HTML/JSON/API | R1 红线：禁止把网页当事实证据 |
| `curl` / `wget` 读取**非图片** | R1 红线 |
| `curl -X POST` / 任何 `PUT` / `DELETE` / 带凭证请求 | R1 红线：禁止网络外发 / 禁止改外部状态 |
| `sessions_spawn` | R4 红线：禁止子任务派发 |
| `message` / `sessions_send` | 与本任务无关 |
| 任何写入 `{task-dir}/output/` 之外的操作 | R5 红线：禁止越界 |

---

## 索引规则

| 需求 | 查找方式 |
|------|---------|
| 任务执行流程 | `~/.openclaw/skills/faq-analysis/SKILL.md`（唯一权威）|
| 历史经验 | `MEMORY.md` 经验教训部分 |
| 输出 schema | 本文件 score-summary.json 段 |
| 安全边界 | `SOUL.md` 红线段 |

---

## FAQ-V2 平台（仅环境理解，不参与业务推理）

| 用途 | 地址 |
|------|------|
| 平台健康检查 | `GET http://127.0.0.1:33991/api/health` |
| 触发分析（**由平台调用，不由我调用**）| `POST /api/trigger/{taskId}` |

**禁止**：主动调用平台 API；主动查询其他 task；主动列举其他 agent
