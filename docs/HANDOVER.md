# FAQ-V2 工作交接文档

> 最后更新: 2026-06-16 | 下一个会话请先阅读本文

---

## 一、项目概览

| 项目 | 说明 |
|---|---|
| 名称 | FAQ Analysis Platform (FAQ-V2) |
| 定位 | 用 AI Agent 自动对比 FAQ 文档与原始技术文档，逐题评分并生成修订版 |
| 技术栈 | Node.js + Express + OpenClaw Agent + Docker |
| 服务器 | `115.191.54.21`，容器 `FAQ-V2`，端口 `33991`（SSH 隧道访问） |
| 当前镜像 | `faq-v2-openclaw:2026.06.15-r10`（OpenClaw 2026.6.5） |
| 当前模型 | `doubao-seed-2.0-lite`（已从 minimax-m3 切换） |

---

## 二、已完成的工作

| 类别 | 内容 | 状态 |
|---|---|---|
| **P0 修复** | catch-all 加 cleanupWatcher 防资源泄漏 + 统一错误路径 status | ✅ 已部署 |
| **测试** | openclawRunner 22/40 → 67/67，覆盖率 35%→71%，全量 282/282 | ✅ |
| **预存失败修复** | trigger/tasks 集成测试 + scoreSummary API 实现 | ✅ 已部署 |
| **SKILL.md v2.1** | 全局工具限制 + write 字符串提醒 + 自检优化 + 354→255 行 | ✅ 已部署 |
| **前端** | scoreSummary 评分仪表盘（SVG 环形图 + 进度条 + 毛玻璃） | ✅ 已部署 |
| **架构优化** | tasks.js 拆分为 6 文件 + pino 结构化日志 | ✅ 已部署 |
| **升级脚本修复** | Dockerfile.v2 加 `ARG OPENCLAW_VERSION` + phase3 重写（npm 自动下载 + tgz 验证 + 构建上下文复制） | ✅ 已部署 |
| **验证脚本优化** | 9 维度 → 11 维度，修复 7 个 bug，新增 SKILL.md/AGENTS.md/磁盘空间检查 | ✅ 已部署 |
| **设计文档** | 分批+断点续传方案（batch-checkpoint-design.md） | ✅ 待 Review |
| **技术调研** | Pi vs OpenClaw 深度对比 + OpenClaw 依赖分析 | ✅ |

---

## 三、当前核心问题：`stopReason=length` 截断

### 现象

```
incomplete turn detected:
  stopReason=length    ← 模型因达到 maxTokens 上限被截断
  payloads=0           ← 没有生成任何文本内容
  tools=8-10           ← 发出了 8-10 个工具调用
  replaySafe=no        ← 有副作用，禁止自动重试
```

### 根因分析

| 根因 | 详情 |
|---|---|
| **主因** | 模型的 reasoning tokens 吃光 65K 预算，正文还没开始写就被截断 |
| **次因** | 8-10 次 tool call 导致上下文膨胀，compaction 未触发（阈值 99% 太高） |
| **第三因** | `replaySafe=no` 卡死恢复链路，失败即终点，不会自动重试 |

### 已尝试的缓解措施

| 措施 | 效果 |
|---|---|
| `thinkingDefault: "medium"` | 不够，仍可能截断 |
| SKILL.md 全局工具限制（每 turn ≤ 2 个 tool） | prompt 级约束，模型不遵守 |
| 切换到 `doubao-seed-2.0-lite` | 仍可能出现 |

### 待决策的解决方案

| 优先级 | 方案 | 改动量 | 说明 |
|---|---|---|---|
| **P0** | 模型级 `thinking: { primary: "low" }` | 1 行 | 在 `openclaw.json` 的 model 定义中加 thinking 限制 |
| **P0** | 换 `deepseek-v3.2` | 1 行 | maxTokens=32K 天然限制 reasoning |
| **P0** | 实施分批+断点续传 | ~105 行 | 设计文档已就绪：`docs/design/batch-checkpoint-design.md` |

---

## 四、关键文件索引

| 文件 | 用途 |
|---|---|
| `skills/faq-analysis/SKILL.md` | Agent 行为规范（v2.1, 255 行） |
| `src/services/openclawRunner.js` | Agent 调用封装（~750 行） |
| `src/services/fileManager.js` | 文件管理 |
| `src/routes/tasks/crud.js` | 任务 CRUD API |
| `public/js/app.js` | 前端逻辑（含 scoreSummary 仪表盘） |
| `Dockerfile.v2` | 容器构建（支持 `ARG OPENCLAW_VERSION`） |
| `scripts/faq-v2-upgrade.sh` | 一键升级脚本（6 阶段） |
| `scripts/faq-v2-verify.sh` | 完整性验证（11 维度，41 检查项） |
| `scripts/faq-v2-rollback.sh` | 回滚脚本 |
| `docs/design/batch-checkpoint-design.md` | 分批+断点续传设计文档 |
| `docs/agent-prompts/SKILL.md` | SKILL.md 副本（与 skills/ 同步） |

---

## 五、服务器运维速查

```bash
# 容器管理
docker ps --filter name=FAQ-V2
docker logs --tail 100 FAQ-V2

# 升级 OpenClaw
cd /usrdata/faq-v2/scripts
./faq-v2-upgrade.sh 2026.6.6 --dry-run   # 预检
./faq-v2-upgrade.sh 2026.6.6 --yes       # 执行

# 验证
./faq-v2-verify.sh --yes

# 回滚
./faq-v2-rollback.sh rollback-r10 --yes

# 配置文件位置
/usrdata/faq-v2/openclaw-data/openclaw.json   # OpenClaw 配置
/usrdata/faq-v2/openclaw-data/agents.json      # Agent 定义
/usrdata/faq-v2/.env.v2                        # 环境变量
```

---

## 六、下一步建议

1. **Review 分批+断点续传设计文档** → 决定是否实施
2. **如果暂不实施分批方案** → 先试模型级 `thinking: { primary: "low" }` 或换 `deepseek-v3.2`
3. **升级 OpenClaw 到 2026.6.6** → 用修复后的 `faq-v2-upgrade.sh` 一键升级
4. **触发一次完整分析** → 验证 stopReason=length 是否解决

---

## 七、测试命令

```bash
# 本地全量测试
cd /Users/frankyang-mp2/Desktop/work/dev_proj/faq-analysis-platform/faq-analysis-platform
npm test

# 仅 openclawRunner 测试
npm test -- tests/unit/openclawRunner.test.js

# 仅集成测试
npm test -- tests/integration/
```
