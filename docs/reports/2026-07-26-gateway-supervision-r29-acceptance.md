# 容器内 supervisord 进程监督（r29）生产验收报告

**日期**：2026-07-26
**部署版本**：skill-optimization `ff98f8a`（feat(deploy): 容器内 supervisord 进程监督）
**设计文档**：`docs/superpowers/specs/2026-07-26-gateway-supervision-design.md`（`901daac`）
**目标环境**：115.191.54.21 · 容器 FAQ-V2 · 镜像 `faq-v2-openclaw:2026.06.20-r29`（2026-07-26 12:13 构建）· 内存限额 4GiB · OPENCLAW_VERSION 2026.7.2-beta.3
**结论**：**V1–V10 全部通过（PASS）**，r29 已在生产运行，无需回滚。

---

## 一、方案摘要

替代"gateway 进程死 → 容器 unhealthy → 只能人工 `docker restart`"的现状：

- **进程树**：`tini → entrypoint.sh（初始化 1~2.6 原样保留）→ exec supervisord → [openclaw-gateway priority=10] + [faq-web priority=20] + [eventlistener:fatal-exit]`
- **取消原 90s 串行等待**：已核实 server.js 启动不依赖 gateway（startup-check 无 18789/healthz 探测），两 program 并行启动，仅按 priority 排序。
- **语义**：
  - 崩溃/OOM → `autorestart=unexpected` 自动拉起（≤30s，healthcheck 不抖成 unhealthy）；
  - `svc stop` 人停真停（`exitcodes=0`，优雅退出不拉起）；
  - 连续 5 次起不来 → FATAL → fatal-exit 监听器 SIGQUIT supervisord → 容器退出 → `unless-stopped` 兜底重启。
- **运维入口统一**：`docker exec FAQ-V2 svc status|stop|start|restart|tail <program>`（svc = supervisorctl 包装，unix socket `/home/node/.supervisor/supervisor.sock` 0700）。容器内弃用 `openclaw gateway start/stop/restart`。
- **日志**：gateway → `gateway.log`（supervisord rotation 50MB×3，保留 faq-v2-session-cleanup.sh 依赖）；faq-web → 容器 stdout；supervisord 事件 → stdout（docker logs 可审计）。
- **变更面**：Dockerfile.v2（apt 加 supervisor、COPY 配置、mkdir .supervisor）、docker/supervisord 配置、entrypoint、compose `stop_grace_period: 45s`、镜像 tag r28→r29。零数据变更，回滚 = 换回 r28 镜像 tag。

## 二、V1–V10 验收矩阵（2026-07-26 12:13–12:38）

| # | 场景 | 预期 | 实测 | 结果 |
|---|---|---|---|---|
| V1 | 双进程启动 | 进程树 tini→supervisord→gateway+web+listener | 进程树正确，三进程 RUNNING | ✅ |
| V2 | OOM 模拟自动拉起 | `pkill -9` gateway 后 ≤30s 复活，容器不抖 unhealthy | ~16s 复活，全程 healthy | ✅ |
| V3 | 人停真停 | `svc stop` 后不复活；`svc start` 恢复 | STOPPED 3min 不复活，~150s 转 unhealthy，start 恢复 | ✅ |
| V4 | docker stop 优雅退出 | 逆序关停（web 先、gateway 后） | 1.5s 完成，顺序正确 | ✅ |
| V5 | FATAL 升级 | 5 次失败→FATAL→容器退出→unless-stopped 重启 | 注入 `/nonexistent-binary` 全链路触发，配置已还原（md5 一致） | ✅ |
| V6 | SIGTERM 退出码 | gateway 收 SIGTERM 退出码=0（匹配 exitcodes=0） | 实测 =0，无需修改 | ✅ |
| V7 | 健康态流转 | 自动拉起期间 healthy；人停后转 unhealthy | V2 全程 healthy；V3 约 150s 转 unhealthy | ✅ |
| V8 | E2E 三产物 | 上传→分析→3 产物齐全 | task-20260726-001 300s completed，3 产物齐全，failReason=null | ✅ |
| V9 | 分析中杀 gateway | embedded agent 不受影响，gateway 自愈 | agent pid 250 继续完成，gateway 复活 pid 550 | ✅ |
| V10 | web 崩溃自愈 | faq-web 被杀后自动重生 | `pkill server.js` 后 1s 重生，startup-check 正常 | ✅ |

验收后终态：容器 healthy，三进程 RUNNING，gateway `/healthz` 200，web `/api/health` ok。

## 三、本地↔服务器同步复查（checksum 级）

- `src/`、`docker/`、`public/`、`scripts/`、`Dockerfile.v2`、`docker-compose.v2.yml`、`package.json`、`package-lock.json`、`AGENTS.md` 全部逐字节一致（rsync -rcn + md5 抽验）。
- `package-lock.json` 已同步为本地裁剪版（剔除废弃 lark SDK 残留依赖），双端 md5 `1942819b05d0f19cfd370141729934ce`。
- 服务器 `.bak`/`__pycache__` 残留共 7 项已清理；`/usrdata/faq-v2/backup/` 回滚级备份保留不动。
- 服务器独有一次性迁移脚本 `scripts/cleanup_openclaw_json.py` 已按部署铁律回记本地（`9148e1c`），双端 md5 `c88c18d4aa273060702b7073ad0f4352`。
- `skills/faq-analysis/SKILL.md` 双端内容差异为分支策略预期（feature 分支持有 v3.3 更严规则，生产保留自身版本），不同步。

## 四、备份与回滚

| 项 | 位置 |
|---|---|
| r28 部署前快照 | `/usrdata/faq-v2/backup/r28-pre-supervision-20260726/` |
| compose 2G 限额备份 | `/usrdata/faq-v2/backup/docker-compose.v2.yml.bak-20260726-mem2G` |
| 回滚方式 | compose 镜像 tag 改回 r28 后 `up -d`（零数据变更） |

## 五、遗留事项

- [deferred] openclawRunner.js trigger 未清 `runtimeFailed`/`runtimeExitedAt`，重试后 SSE 立即收 terminal（后端红线外，单独处理）。
- [info] 生产验证清单已固化：docker ps 健康态 + 网关端口/进程存活 + gateway.log 无报错，E2E 前后各一次（`/api/ready` 的 openclaw:ok 为 CLI 级探测，不能证明 gateway 存活）。
- [optional] 生产测试残留：task-20260726-001 与 `/tmp/original.md`、`/tmp/faq.md` 可择机清理。
