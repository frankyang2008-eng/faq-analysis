# Project Charter: A→B 升级（CLI + Trajectory Watcher）

> **项目代号**: FAQV2-AB-2026
> **启动日期**: 2026-06-13
> **预计完成**: 2026-06-13（单日交付，分 5 阶段）
> **项目经理**: Trae 助手
> **核心约束**: ⚠️ 不修改宿主机原生 OpenClaw 配置；不破坏当前业务可用性；可一键回滚

---

## 1. 目标与边界

### 1.1 业务目标

把 FAQ-V2 对 OpenClaw 的"黑盒 CLI + 文件存在判定"模式，**升级为"CLI + trajectory.jsonl 事件流消费"**，让应用层真正消费 OpenClaw 的内部决策（`session.ended.status`、`terminalError`、`stopReason`、`assistantTexts`），从而：

1. 立即解决 [agent.md §2.1](file:///Users/frankyang-mp2/Desktop/work/dev_proj/faq-analysis-platform/faq-analysis-platform/agent.md) 描述的 length 截断**误判 completed** 风险（此问题已在 checkOutput 修复中部分缓解，但根因是缺少事件流消费）
2. 给前端提供精确的失败原因（length / non_deliverable / timeout / aborted）
3. 为后续 §4.1 进度条、§4.2 SQLite 改造打通事件源基础

### 1.2 范围 In / Out

| In Scope | Out Scope |
|---|---|
| 新增 `src/services/trajectoryWatcher.js` | 改 OpenClaw 源码 |
| 集成到 `openclawRunner.js`（旁路 + 回退） | 解决 length 截断本身（属于 prompt/config 层任务） |
| 新增单元测试 | 改前端 UI（仅暴露字段，UI 渲染留待后续） |
| 加 `ENABLE_TRAJECTORY_WATCHER` 环境开关支持灰度 | 重建 OpenClaw 镜像 |
| 部署本地已修改未提交代码到远程 | 性能压测（非本期目标） |
| 端到端验证 `task-20260613-001`（验证 watcher 能识别 length 失败） | 端到端业务跑通（依赖 length 截断单独解决） |
| 撰写实施报告 | 多 agent 协作、SDK 内嵌等长期项 |

### 1.3 KPIs

| 指标 | 当前基线 | 目标 | 验证方式 |
|---|---|---|---|
| **K1**：length 截断识别准确率 | 0%（完全感知不到） | 100% | 触发 task，trajectory 已 length，应用层在 5 秒内能拿到 `failReason: "model_length_truncated"` |
| **K2**：失败任务平均响应时间 | ≥ 30 分钟（轮询超时） | ≤ 5 秒 | 从 trajectory 写 `session.ended` 到应用层标 failed 的时延 |
| **K3**：误判 completed 率 | 历史曾出现（test.md 残留） | 0% | 在 output 仅有非三件套文件时，仍正确识别为 incomplete + failed |
| **K4**：业务连续性 | — | 不中断 | 灰度开关默认 false，开启 watcher 时旁路观测，老路径保留 |
| **K5**：单元测试通过率 | 93/95 | ≥ 96/98（新增 ≥ 3 测试） | `npm test` |
| **K6**：代码改动可回滚性 | — | < 5 分钟 | `git revert` + 重启 |

### 1.4 ROI 计算方法

```
收益（年化）:
  ├─ 节省运维介入：每月 4 次 length 误判排查（每次 30 分钟）→ 24 小时/年
  ├─ 用户体验改善：失败任务响应时间从 30 分钟 → 5 秒（缩短 > 99%）
  ├─ 解锁后续能力：实时进度条、SQLite 改造、SDK 化路线图
  └─ 减少误判 completed 导致的"用户拿到空产物"投诉

成本:
  └─ 单次工程投入：1 工日（即本次实施）

ROI = (24 小时 × 时薪 + 用户体验红利 + 战略价值) / 1 工日
显著为正
```

---

## 2. 实施步骤与时间节点

### Phase 1 · 设计（30 min）
- [x] 1.1 阅读 OpenClaw 主仓 trajectory schema（已完成）
- [ ] 1.2 取宿主机一份成功 / 失败 trajectory 真实样本
- [ ] 1.3 制定事件契约（哪些字段稳定、哪些是观察用）

### Phase 2 · 开发（90 min）
- [ ] 2.1 新增 `src/services/trajectoryWatcher.js`
- [ ] 2.2 集成到 `openclawRunner.js`（旁路 + 灰度开关 + 回退）
- [ ] 2.3 在 meta.json 增加 `failReason` / `failCategory` / `terminalError` 字段
- [ ] 2.4 在 `routes/tasks.js` 暴露 watcher 透传字段
- [ ] 2.5 单元测试 ≥ 3 个 case

### Phase 3 · 自测（30 min）
- [ ] 3.1 `npm test` 验证不退步
- [ ] 3.2 lint/typecheck 通过

### Phase 4 · 部署（30 min）
- [ ] 4.1 同步代码到远程
- [ ] 4.2 重建镜像（r6）
- [ ] 4.3 容器重启
- [ ] 4.4 灰度开关设 true
- [ ] 4.5 烟雾测试

### Phase 5 · 报告（30 min）
- [ ] 5.1 撰写实施报告
- [ ] 5.2 更新 [agent.md](file:///Users/frankyang-mp2/Desktop/work/dev_proj/faq-analysis-platform/faq-analysis-platform/agent.md) 与 [架构分析报告](file:///Users/frankyang-mp2/Desktop/work/dev_proj/faq-analysis-platform/faq-analysis-platform/docs/architecture/2026-06-13-architecture-review.md)

---

## 3. 资源与依赖

| 资源 | 用途 | 状态 |
|---|---|---|
| SSH 通道 `ssh root@115.191.54.21` | 远程部署、采样 trajectory | ✅ 可用 |
| 宿主机 trajectory 历史样本 | 验证 schema | ✅ `/usrdata/faq-v2/openclaw-data/agents/faq-analysis-v2/sessions/` |
| 镜像构建机器（远程 docker） | 重建 r6 | ✅ |
| 测试任务 `task-20260613-001` | 端到端 | ✅ |

---

## 4. 风险与应对

| ID | 风险 | 概率 | 影响 | 应对 |
|---|---|---|---|---|
| R1 | trajectory schema 字段不稳定 | 中 | watcher 解析失败 | 只消费稳定字段（`type`, `data.status`, `data.terminalError`），未知字段忽略；解析失败回退到老路径 |
| R2 | 多 session 共用 watcher 时实例泄漏 | 中 | 内存增长 | 任务结束/失败时显式 close watcher；加超时保护（30 分钟自动 close） |
| R3 | trajectory 文件晚于 watcher 启动出现 | 高 | watcher 找不到文件 | watcher 内置 retry：每 1 秒检查一次文件存在，最多等 60 秒 |
| R4 | 灰度开关默认开启造成意外影响 | 低 | 业务波动 | 默认 `ENABLE_TRAJECTORY_WATCHER=false`，先旁路只读观测 |
| R5 | 单元测试 fixture 与生产事件结构不一致 | 中 | 通过测试不能保证生产可用 | 用真实采样的 trajectory.jsonl 作为 fixture |
| R6 | 部署期间业务被打断 | 中 | 用户感知 | docker compose `up -d` 单容器替换，秒级；容器健康检查通过后再切灰度开关 |
| R7 | 误改宿主机原生 openclaw.json | 低 | 对照组失效 | 所有改动都在 `/usrdata/faq-v2/...` 下，脚本断言 `assert path != /root/.openclaw` |

---

## 5. 回滚机制

```bash
# 一键回滚（< 5 分钟）

# 方法 1：环境变量回滚（最快，30 秒）
docker exec FAQ-V2 sh -c 'export ENABLE_TRAJECTORY_WATCHER=false'  # 或在 .env.v2 改后重启

# 方法 2：代码回滚（5 分钟）
git revert <upgrade-commit-sha>
docker compose -f docker-compose.v2.yml up -d --force-recreate

# 方法 3：镜像回滚（5 分钟）
sed -i 's/r6/r5/' docker-compose.v2.yml
docker compose -f docker-compose.v2.yml up -d
```

---

## 6. 质量门

| 门 | 标准 |
|---|---|
| **G1 设计评审** | 事件契约文档化，仅消费稳定字段 |
| **G2 编码完成** | lint 通过、新增 ≥ 3 测试且绿、ESM/CJS 一致 |
| **G3 自测通过** | `npm test` 不退步（≥ 93 通过） |
| **G4 部署通过** | 容器健康检查通过、烟雾测试 OK |
| **G5 灰度通过** | watcher 旁路观测下，对一次真实失败 task 能在 5 秒内识别并打印正确分类 |

---

## 7. 验证机制

| 验证项 | 方法 | 通过条件 |
|---|---|---|
| KPI K1 | 触发 task-20260613-001，等到 trajectory 出现 `model.completed.stopReason=length` 后看应用日志 | 5 秒内出现 `[TrajectoryWatcher] terminal: length-truncated` |
| KPI K2 | 同上，测时延 | < 5 秒 |
| KPI K3 | 在 output/ 只有 test.md 时查询 `/api/tasks/:id` | `outputReady: false`, `outputPartial: false 或 true 但 status: failed` |
| KPI K4 | 灰度开关 false 时跑全量回归 | 行为与升级前一致 |
| KPI K5 | `npm test` | ≥ 96 通过 |

---

**Charter Approved. Phase 1 开始。**
