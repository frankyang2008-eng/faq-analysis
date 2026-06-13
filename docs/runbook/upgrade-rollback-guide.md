# FAQ-V2 升级与回滚操作手册

> **适用对象**：运维工程师、SRE、值班 oncall
> **最后更新**：2026-06-13
> **脚本位置（远程）**：`/usrdata/faq-v2/scripts/`
> **脚本位置（仓库）**：`scripts/`

---

## 目录

1. [总览](#总览)
2. [前置条件](#前置条件)
3. [脚本职责矩阵](#脚本职责矩阵)
4. [标准升级流程](#标准升级流程)
5. [静默升级流程（CI/CD）](#静默升级流程)
6. [独立验证流程](#独立验证流程)
7. [回滚流程](#回滚流程)
8. [故障排查](#故障排查)
9. [日志与备份位置](#日志与备份位置)
10. [镜像标签策略](#镜像标签策略)

---

## 总览

FAQ-V2 容器采用统一容器化方案（FAQ-V2 + OpenClaw 同容器）。本套脚本提供：

- **升级**：拉取新版 OpenClaw tgz → 构建新镜像 → 切换 → 验证
- **验证**：9 维度 30+ 检查项，包括防回退检查
- **回滚**：镜像标签快速切换 + 可选数据恢复

**核心约束**（脚本绝不违反）：
1. 不修改 `/usrdata/openclaw-docker/`
2. 不影响 v1 容器 `app-faq-platform-1`
3. 不影响宿主机 `openclaw-explorer`
4. 数据卷持续保留

---

## 前置条件

### 1. 工具检测

升级和回滚脚本会自动检测以下工具：

```
docker, jq, curl, tar, sed, flock
```

### 2. tgz 包准备

升级前必须把目标版本的 OpenClaw tgz 放到默认目录：

```
/usrdata/openclaw-docker/openclaw-<version>.tgz
```

例如：
```
/usrdata/openclaw-docker/openclaw-2026.6.6-beta.2.tgz
```

> 📌 **重要**：脚本只读访问该目录，**绝不修改**其内容。

### 3. 磁盘空间

脚本检查 `/usrdata/faq-v2` 可用空间 ≥ 5GB（构建 + 备份所需）。

### 4. 容器健康

升级前 FAQ-V2 容器**必须 healthy**，否则脚本拒绝执行。

---

## 脚本职责矩阵

| 脚本 | 职责 | 何时使用 |
|---|---|---|
| `faq-v2-upgrade.sh` | 升级 OpenClaw 到新版 | 升级 OpenClaw |
| `faq-v2-verify.sh` | 完整性验证（9 维度） | 升级后 / 日常巡检 / CI |
| `faq-v2-rollback.sh` | 回滚到历史镜像 | 升级失败 / 紧急回退 |
| `lib/common.sh` | 共享函数库 | 自动加载，无需直接调用 |
| `lib/docker-helpers.sh` | Docker 操作封装 | 自动加载，无需直接调用 |

---

## 标准升级流程

### 交互模式（推荐用于生产）

```bash
ssh root@115.191.54.21
cd /usrdata/faq-v2
./scripts/faq-v2-upgrade.sh 2026.6.6-beta.2
```

脚本会在每个关键节点询问 yes/N。完整流程示意：

```
Phase 1: 预检   ← 验证 tgz / 容器健康 / 磁盘等
   ↓ 询问"确认开始升级 ... ?"
Phase 2: 备份   ← tar 数据卷 + 镜像打 rollback tag + compose 备份
Phase 3: 构建   ← docker build 新镜像
Phase 4: 切换   ← compose recreate
Phase 5: 验证   ← 自动调用 verify.sh
Phase 6: 收尾   ← 打 latest/stable 标签
```

### 仅预检模式（推荐先跑）

```bash
./scripts/faq-v2-upgrade.sh 2026.6.6-beta.2 --dry-run --yes
```

**只做 Phase 1 预检**，不变更任何内容。可在升级前预跑一次确认环境。

---

## 静默升级流程

CI/CD 场景，无人值守：

```bash
./scripts/faq-v2-upgrade.sh 2026.6.6-beta.2 --yes
```

完整选项：
```bash
./scripts/faq-v2-upgrade.sh <VERSION> [OPTIONS]
  --yes                  非交互
  --dry-run              仅预检
  --no-backup            跳过数据备份（不推荐）
  --skip-verify          跳过升级后 verify
  --no-auto-rollback     验证失败时不自动回退
  --image-tag TAG        自定义新镜像 tag
  --health-timeout SEC   健康检查超时（默认 90s）
  --tgz-dir DIR          tgz 包目录（默认 /usrdata/openclaw-docker）
```

**退出码**：
- `0` 升级成功
- `1` 失败但已自动回退
- `2` 失败且未回退（需人工介入）

---

## 独立验证流程

随时可运行（不影响业务）：

```bash
./scripts/faq-v2-verify.sh
```

**输出示例**：
```
━━━ 1. 容器基础状态 ━━━
  ✅ PASS 容器 FAQ-V2 运行中
  ✅ PASS 健康检查: healthy
  ...

汇总: 36 PASS 0 WARN 0 FAIL
```

**导出 JSON 报告**（用于 CI/监控）：
```bash
./scripts/faq-v2-verify.sh --json /tmp/verify-report.json
```

**静默模式**（仅退出码）：
```bash
./scripts/faq-v2-verify.sh --quiet
echo "退出码: $?"
```

**退出码**：
- `0` 全 PASS
- `1` 有 FAIL
- `2` 有 WARN 无 FAIL

---

## 回滚流程

### 列出可用回滚目标

```bash
./scripts/faq-v2-rollback.sh
```

输出示例：
```
━━━ 可用的回滚标签 ━━━
  TAG               IMAGE_ID        CREATED
  rollback-r3       07dfe33dac62    11 hours ago
  rollback-r2       e9a2f3d805ef    17 hours ago
  rollback-r1       431a78dbfeff    18 hours ago
```

### 仅回滚镜像（不恢复数据）

```bash
./scripts/faq-v2-rollback.sh rollback-r3 --yes
```

适用场景：新版 OpenClaw 行为异常，但数据卷无问题。

### 回滚镜像 + 恢复数据

```bash
./scripts/faq-v2-rollback.sh rollback-r3 \
    --restore-data upgrade-20260613-103000 \
    --yes
```

适用场景：升级期间数据被破坏（罕见）。

> ⚠️ **数据恢复会停止容器期间数据卷被覆盖**，不可逆，请谨慎使用。

---

## 故障排查

### 问题：脚本卡在 "等待 healthy"

**排查步骤**：
1. 看容器日志：`docker logs --tail 100 FAQ-V2`
2. 看 entrypoint 日志：`docker exec FAQ-V2 cat /home/node/.openclaw/logs/init.log`
3. 看 gateway 日志：`docker exec FAQ-V2 cat /home/node/.openclaw/logs/gateway.log`

**常见原因**：
- OpenClaw 启动报错（看 gateway.log 的 `Missing workspace template`、`bind` 参数错误等）
- 端口被占用（看 `lsof -i:33991`）
- 配置文件损坏（`docker exec FAQ-V2 openclaw config validate`）

### 问题：verify 报某项 FAIL

参考 verify 脚本输出对照本手册第 [9 维度](#脚本职责矩阵)，定位具体问题。常见 FAIL 项：

| FAIL 项 | 常见原因 | 修复 |
|---|---|---|
| HEARTBEAT.md 缺失 | Dockerfile 漏拷 src/ | 重建镜像（已修复 r3+）|
| `/api/health` 失败 | FAQ-V2 进程异常 | 看 docker logs |
| `gateway.bind 非法` | openclaw.json 错误 | 改 `loopback`/`lan`/`tailnet` |
| `agent faq-analysis-v2 不存在` | openclaw.json 缺失 | 从备份恢复或手动 add |

### 问题：rollback 后仍异常

**最后手段**：从 `backup/upgrade-<RUN_ID>/` 恢复完整数据：
```bash
./scripts/faq-v2-rollback.sh rollback-r1 \
    --restore-data <BACKUP_DIR_NAME> \
    --yes
```

---

## 日志与备份位置

### 日志

```
/usrdata/faq-v2/logs/
├── script-<RUN_ID>.log         脚本执行日志（每次执行新建）
├── verify-<RUN_ID>.log         升级时调用 verify 的日志
└── ...
```

### 备份

```
/usrdata/faq-v2/backup/
├── upgrade-20260613-103000/    升级备份目录（每次升级一个）
│   ├── openclaw-data.tgz       OpenClaw 配置 + agents + state
│   ├── tasks.tgz                FAQ 任务数据
│   ├── data.tgz                 FAQ-V2 应用配置
│   ├── openclaw.json.bak        单独的 openclaw.json 备份
│   └── docker-compose.v2.yml.bak
└── ...
```

### 历史 openclaw.json 备份

```
/usrdata/faq-v2/openclaw-data/
├── openclaw.json                       当前版本
├── openclaw.json.last-good             OpenClaw 自动备份
├── openclaw.json.before-cleanup-...   人工清理前备份
├── openclaw.json.before-r4-...         r4 升级前备份
└── ...
```

---

## 镜像标签策略

| 标签 | 含义 | 何时打 |
|---|---|---|
| `2026.06.12-r<n>` | 第 n 次构建的实际版本 | 每次构建 |
| `latest` | 当前生产版本 | 升级 Phase 6 |
| `stable` | 当前生产版本（同 latest） | 升级 Phase 6 |
| `rollback-r<n>` | 第 n 次构建的回滚预案 | 升级 Phase 2（升级前现版本打此 tag） |
| `emergency-pre-rollback-<RUN_ID>` | 回滚前的现状镜像（应急） | 回滚执行前 |

**清理策略**：
- 保留最近 3-5 个 `rollback-r<n>` 标签
- `emergency-*` 标签每月清理一次（确认无故障后）

---

## 真实操作示例（端到端）

### 场景：升级到 OpenClaw 2026.6.6-beta.2

```bash
# 1. 准备 tgz
ls /usrdata/openclaw-docker/openclaw-2026.6.6-beta.2.tgz

# 2. 先 dry-run
ssh root@115.191.54.21 \
    '/usrdata/faq-v2/scripts/faq-v2-upgrade.sh 2026.6.6-beta.2 --dry-run --yes'

# 3. 实际升级
ssh root@115.191.54.21 \
    '/usrdata/faq-v2/scripts/faq-v2-upgrade.sh 2026.6.6-beta.2 --yes'

# 4. 完成后再次独立 verify
ssh root@115.191.54.21 \
    '/usrdata/faq-v2/scripts/faq-v2-verify.sh'

# 5. 出问题立即回滚
ssh root@115.191.54.21 \
    '/usrdata/faq-v2/scripts/faq-v2-rollback.sh rollback-r4 --yes'
```

---

## FAQ

**Q1: 升级期间业务会中断多久？**
A: 大约 30-60 秒（容器 recreate + 健康检查）。建议在低峰期执行。

**Q2: 升级失败会自动回滚吗？**
A: 默认会（除非 `--no-auto-rollback`）。脚本会在 cleanup hook 中调用 rollback。

**Q3: 升级会动数据卷吗？**
A: 不会。除非你显式用 `rollback --restore-data`。

**Q4: 能并发执行多个 upgrade/rollback 吗？**
A: 不能。脚本通过 `flock` 文件锁互斥。

**Q5: 怎么完全干净地重新部署？**
A: 不在本套脚本范围内。需要 `docker compose down -v` + 删除 backup/ 等手工操作。

---

## 联系与升级

- 脚本仓库：`<git-url>/scripts/`
- 实施计划：[docs/plans/2026-06-13-faq-v2-upgrade-scripts.md](../plans/2026-06-13-faq-v2-upgrade-scripts.md)
- 风险评估：[docs/risk-assessment/upgrade-scripts-risks.md](../risk-assessment/upgrade-scripts-risks.md)
- 测试报告：[docs/test-reports/faq-v2-scripts-test-2026-06-13.md](../test-reports/faq-v2-scripts-test-2026-06-13.md)
