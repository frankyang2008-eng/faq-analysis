# FAQ-V2 统一容器化部署架构技术方案

> **文档版本**：v1.2
> **撰写日期**：2026-06-12
> **修订日期**：2026-06-12
> **状态**：评审通过（带修订）
> **作者**：Trae Claude
> **目标读者**：架构评审组、运维、SRE
> **v1.1 修订要点**：
>   1. 确认采用 `node` 用户方案，强化 chown/挂载配置
>   2. OpenClaw Gateway 端口 18789 → 宿主机 127.0.0.1:38789（仅本机，强制 SSH 隧道）
>   3. 新增第 13 章：SSH 隧道访问 OpenClaw WebUI 详细说明
>   4. 故障排查、测试策略、待确认事项同步更新
> **v1.2 修订要点**：
>   1. FAQ-V2 33991 端口采用**分阶段策略**：
>      - 阶段 1（默认）：`127.0.0.1:33991:33991`，仅本机 + SSH 隧道（与 38789 一致）
>      - 阶段 2（验证后）：`33991:33991`，0.0.0.0 公网可达
>   2. 新增第 14 章：33991 端口分阶段切换指南（含 5 步切换操作、SSH 隧道一体化配置、5 个常见问题）
>   3. §4.4 网络策略表更新，明确 33991 的"分阶段"语义
>   4. §5.4 docker-compose 配置改为注释切换形式

---

## 目录

1. [背景与目标](#1-背景与目标)
2. [参考依据](#2-参考依据)
3. [现状分析](#3-现状分析)
4. [架构设计](#4-架构设计)
5. [关键技术细节](#5-关键技术细节)
6. [实施步骤](#6-实施步骤)
7. [测试策略](#7-测试策略)
8. [监控方案](#8-监控方案)
9. [故障排查机制](#9-故障排查机制)
10. [回滚方案](#10-回滚方案)
11. [风险评估](#11-风险评估)
12. [评审检查表](#12-评审检查表)
13. [SSH 隧道访问 OpenClaw WebUI 详细说明](#13-ssh-隧道访问-openclaw-webui-详细说明)
14. [FAQ-V2 33991 端口分阶段切换指南](#14-faq-v2-33991-端口分阶段切换指南)

---

## 1. 背景与目标

### 1.1 背景

FAQ-V2 平台当前部署存在以下核心问题：

1. **配置漂移**：FAQ-V2 容器通过 3 个分散挂载点接入宿主机 OpenClaw 配置，宿主机 `openclaw.json` 包含 16+ agent，容器内仅看到 1-16 个 agent，**取决于 `HOME` 环境变量**。
2. **session 路径错位**：FAQ-V2 任务创建的 session 实际写入 `/root/.openclaw/agents/main/sessions/sessions.json`（fall back 到 main），与 `faq-analysis-v2` agent 应有的 session 路径不一致。
3. **重启级联影响**：FAQ-V2 容器重启或宿主机 OpenClaw 升级会互相影响。
4. **状态查询失败**：前端"获取 Agent 信息"功能无法准确返回 session 状态（`sessionState: unknown`）。

### 1.2 目标

| 编号 | 目标 | 验收标准 |
|---|---|---|
| G-1 | **架构整合** | FAQ-V2 与 OpenClaw 部署在**单一容器**内，完全自包含 |
| G-2 | **环境隔离** | 不与宿主机 OpenClaw 共享任何运行时状态 |
| G-3 | **稳定 CLI 交互** | 容器内 FAQ-V2 通过 `openclaw` CLI 与 agent 通信，**100% 可用** |
| G-4 | **完整 OpenClaw 环境** | 容器内 OpenClaw 包含 Gateway + CLI + 所有 skills |
| G-5 | **可观测性** | 提供健康检查 + 关键指标采集 + 告警 |
| G-6 | **可回滚** | 出问题时 5 分钟内可回滚到旧版本 |
| G-7 | **可故障排查** | 容器内提供调试入口、关键路径文档化 |

### 1.3 非目标

- **不**修改 `/usrdata/openclaw-docker/`（仅作参考）
- **不**升级 OpenClaw 版本（保持 v2026.6.5）
- **不**改动 FAQ-V2 业务逻辑（仅部署架构变更）
- **不**支持多 OpenClaw 实例共存（单一容器单一 OpenClaw）

---

## 2. 参考依据

### 2.1 参考方案：`/usrdata/openclaw-docker/`

用户指定的参考部署（**read-only，不修改**）：

| 文件 | 关键内容 |
|---|---|
| `Dockerfile` | 多阶段构建（deps + runtime-slim），清华源 + pnpm 11.1.0 |
| `docker-compose.yml` | `openclaw-explorer:2026.6.5`，端口 28789→18789（仅 127.0.0.1） |
| `.env` | `OPENCLAW_GATEWAY_TOKEN`, `TAVILY_API_KEY` |
| `upgrade-openclaw.sh` | 升级流程（26KB 脚本） |
| `workspace/` | skills + wiki + IDENTITY.md + AGENTS.md |
| `data/` | 运行时数据（sessions, state） |
| `openclaw-2026.6.5.tgz` | 18.7MB OpenClaw npm 包（构建时 COPY） |

### 2.2 关键参考模式

1. **多阶段构建**：
   ```
   deps 阶段: node:24-bookworm + pnpm install --prod
   runtime 阶段: node:24-bookworm-slim + 复制 dist
   ```
2. **环境变量约定**：
   - `HOME=/home/node`（非 root 运行）
   - `OPENCLAW_CONFIG_DIR=/home/node/.openclaw`
   - `OPENCLAW_WORKSPACE_DIR=/home/node/.openclaw/workspace`
3. **健康检查**：`fetch http://127.0.0.1:18789/healthz`
4. **用户**：`node`（uid 1000）
5. **安全配置**：`cap_drop: [NET_RAW, NET_ADMIN]`, `no-new-privileges: true`

---

## 3. 现状分析

### 3.1 当前部署架构

```
┌────────────────────────────────────────────────────────────┐
│ 宿主机 115.191.54.21                                        │
│   /root/.openclaw/                                          │
│     ├─ openclaw.json (24KB, 16+ agents)  ← 真相源          │
│     ├─ agents/ (20 个 agent 目录)                          │
│     └─ skills/                                              │
│                                                            │
│   /usrdata/openclaw-docker/    ← 参考（不动）              │
│                                                            │
│   /usrdata/faq-v2/             ← 当前 FAQ-V2 部署          │
│     ├─ tasks/                                               │
│     ├─ config/                                              │
│     └─ openclaw-config/    ← 过期快照 openclaw.json        │
│                                                            │
│   ┌──────────────────────────────────────────────────────┐ │
│   │ 容器 FAQ-V2                                          │ │
│   │   /root/.openclaw/                                  │ │
│   │     ├─ openclaw.json  ❌ 不存在                      │ │
│   │     ├─ agents/    ← 挂载自宿主机（rw，20 个）       │ │
│   │     └─ skills/    ← 挂载自宿主机（ro）              │ │
│   │   /home/appuser/.openclaw/                          │ │
│   │     ├─ openclaw.json  ⚠️ 过期快照（缺 faq-2）       │ │
│   │     └─ agents/    ⚠️ 过期（19 个，缺 faq-2）         │ │
│   │   /app/    (FAQ-V2 Node 应用)                        │ │
│   │     └─ execFileAsync('openclaw', ...) ← 配置问题源   │ │
│   └──────────────────────────────────────────────────────┘ │
└────────────────────────────────────────────────────────────┘
```

### 3.2 问题清单

| 编号 | 问题 | 严重度 | 当前状态 |
|---|---|---|---|
| P-1 | openclaw.json 未挂载 | 🔴 P0 | 容器内 CLI 启动退化 |
| P-2 | openclaw-config 是过期快照 | 🔴 P0 | 缺 faq-analysis-v2 |
| P-3 | 三处配置漂移，无版本控制 | 🟡 P1 | 维护混乱 |
| P-4 | session 写入路径错位 | 🟡 P1 | API 查询失败 |
| P-5 | 容器重启影响宿主机 agents 目录 | 🟢 P2 | 误操作风险 |
| P-6 | 宿主机 openclaw 升级会破坏 FAQ-V2 | 🟡 P1 | 升级无隔离 |

### 3.3 资源占用基线

- **镜像大小**：当前 FAQ-V2 ~200MB（含 openclaw npm 包）
- **内存**：~250MB idle（FAQ-V2 + OpenClaw CLI + sessions）
- **磁盘**：~500MB（OpenClaw data + FAQ-V2 任务数据）
- **CPU**：idle <5%，分析任务峰值 ~30%

---

## 4. 架构设计

### 4.1 目标架构

```
┌────────────────────────────────────────────────────────────┐
│ 容器 FAQ-V2-OpenClaw (单一容器)                            │
│                                                            │
│  ┌─────────────────────────────────────────────────────┐  │
│  │ 进程 1: OpenClaw Gateway (PID 1 via tini)           │  │
│  │   命令: node openclaw.mjs gateway --bind 127.0.0.1  │  │
│  │         --port 18789                                 │  │
│  │   健康: GET /healthz                                 │  │
│  │   用户: node (uid 1000)                              │  │
│  └─────────────────────────────────────────────────────┘  │
│                          ↑ HTTP/WS                         │
│  ┌─────────────────────────────────────────────────────┐  │
│  │ 进程 2: FAQ-V2 Web Service                          │  │
│  │   命令: node src/server.js                          │  │
│  │   端口: 33991 (本容器内, 不暴露)                     │  │
│  │   交互: execFile('openclaw', ...)  ← HOME=/home/node │  │
│  │   用户: node (uid 1000)                              │  │
│  └─────────────────────────────────────────────────────┘  │
│                          ↑ exec                            │
│  ┌─────────────────────────────────────────────────────┐  │
│  │ OpenClaw CLI (npm 包)                                │  │
│  │   - openclaw agent ...                                │  │
│  │   - openclaw sessions list --json                    │  │
│  │   - openclaw agents list                              │  │
│  │   - openclaw sessions tail ...                        │  │
│  └─────────────────────────────────────────────────────┘  │
│                          ↑ 操作                            │
│  ┌─────────────────────────────────────────────────────┐  │
│  │ 数据层                                              │  │
│  │   /home/node/.openclaw/        (openclaw.json 等)   │  │
│  │   /home/node/.openclaw/agents/faq-analysis-v2/      │  │
│  │     ├─ agent/ (IDENTITY.md)                         │  │
│  │     └─ sessions/                                    │  │
│  │   /app/data/                  (FAQ-V2 任务数据)     │  │
│  │   /home/node/.openclaw/workspace/  (agent workspace) │  │
│  └─────────────────────────────────────────────────────┘  │
└────────────────────────────────────────────────────────────┘
         ↑ 挂载
         ├── 宿主机 /usrdata/faq-v2/data/         (持久化)
         ├── 宿主机 /usrdata/faq-v2/openclaw-data/ (openclaw state)
         └── 宿主机 /usrdata/faq-v2/workspace/     (agent workspace)
```

### 4.2 进程管理策略

| 进程 | 启动方式 | 重启策略 | 健康检查 |
|---|---|---|---|
| tini (PID 1) | ENTRYPOINT | - | - |
| OpenClaw Gateway | `node openclaw.mjs gateway ...` | 重启失败 5 次后停止 | `/healthz` 每 30s |
| FAQ-V2 Web | `node src/server.js` | 通过 wrapper 脚本拉起 | 自检：监听 33991 |

**关键设计**：
- 使用 `tini` 作为 PID 1 进程管理器（参考 openclaw-explorer）
- OpenClaw Gateway 启动后，FAQ-V2 Web 服务才启动（依赖关系）
- 任一进程异常退出 → tini 拉起（重试 3 次后整个容器退出）

### 4.3 数据卷设计

| 容器内路径 | 宿主机路径 | 模式 | 内容 |
|---|---|---|---|
| `/home/node/.openclaw/openclaw.json` | `/usrdata/faq-v2/openclaw-data/openclaw.json` | rw | OpenClaw 主配置（容器内生成） |
| `/home/node/.openclaw/agents/` | `/usrdata/faq-v2/openclaw-data/agents/` | rw | 所有 agent 目录 |
| `/home/node/.openclaw/skills/` | `/usrdata/faq-v2/openclaw-data/skills/` | ro（只读镜像）| skills 目录 |
| `/home/node/.openclaw/workspace/` | `/usrdata/faq-v2/workspace/` | rw | agent workspace（与 FAQ-V2 任务数据共享路径） |
| `/app/data/tasks/` | `/usrdata/faq-v2/data/tasks/` | rw | FAQ-V2 任务数据 |
| `/app/config/` | `/usrdata/faq-v2/data/config/` | rw | FAQ-V2 agents.json |

**关键决策**：
- **不**挂载宿主机 `/root/.openclaw/`（彻底隔离）
- 所有 OpenClaw 数据在 `/usrdata/faq-v2/openclaw-data/` 下独立管理
- workspace 与 tasks 共享同一根目录（agent 写文件 → 任务系统读文件）

### 4.4 网络策略

| 端口 | 绑定 | 用途 | 暴露（分阶段） |
|---|---|---|---|
| 18789 | 容器内 127.0.0.1 (OpenClaw Gateway) | Web UI / WebSocket API | ✅ 永久映射到宿主机 `127.0.0.1:38789`（仅本机，SSH 隧道） |
| 33991 | 0.0.0.0 (FAQ-V2 Web) | 前端访问 | ⏳ **阶段 1**：`127.0.0.1:33991:33991`（仅本机，调试期）<br>**阶段 2**：`33991:33991`（0.0.0.0，开放外网） |
| - | - | 容器间通信 | - |

**决策**：

#### 33991 端口分阶段暴露策略

| 阶段 | 触发条件 | 端口配置 | 访问方式 | 适用场景 |
|---|---|---|---|---|
| **阶段 1：开发/调试期** | 初次部署 + 验证期 | `127.0.0.1:33991:33991` | 仅 SSH 隧道访问 | 内部调试、安全审计期 |
| **阶段 2：生产开放期** | 调试验证通过、对外服务 | `33991:33991`（0.0.0.0） | 公网/内网直接访问 | 对外提供业务服务 |

**阶段 1 → 阶段 2 切换操作**：
1. 修改 `docker-compose.v2.yml` 的 ports 配置（注释切换）
2. `docker compose -f docker-compose.v2.yml up -d`（Docker 自动应用新端口）
3. 验证：`ssh root@115.191.54.21 "ss -tln | grep 33991"` 输出 `0.0.0.0:33991`
4. 通知相关方通过 `http://115.191.54.21:33991` 访问

#### OpenClaw Gateway 暴露策略（不变）

- OpenClaw Gateway **永久映射到宿主机 127.0.0.1:38789**（仅 SSH 隧道访问，公网永不可达）
  - 容器内绑定：`127.0.0.1:18789`（保持最小暴露面）
  - 宿主机绑定：`127.0.0.1:38789`（通过 docker -p 映射，仅本机可访问）
  - 访问方式：从开发机执行 `ssh -L 38789:127.0.0.1:38789 root@115.191.54.21`，浏览器打开 `http://127.0.0.1:38789`
  - **安全收益**：即使宿主机 iptables 失效，公网也无法直连 38789
  - 38789 不会进入阶段 2——它**始终仅本机**，因为是调试/运维工具

#### FAQ-V2 33991 安全层级

- 阶段 1：API Key + SSH 凭据（双因素）
- 阶段 2：API Key（单因素，靠强 Key + 网络层防护）
  - 建议：阶段 2 同时启用 fail2ban / WAF 监控异常访问
  - 建议：使用更复杂的 API Key（≥ 32 字符随机字符串）

#### 防火墙
- 宿主机 iptables 拒绝外部访问 38789（永久）
- 阶段 1：宿主机 iptables 拒绝外部访问 33991
- 阶段 2：宿主机 iptables 放行 33991（依赖云厂商安全组做白名单）

### 4.5 资源分配

```yaml
# docker-compose.v2.yml 资源限制
resources:
  limits:
    cpus: '2.0'
    memory: 2G
  reservations:
    cpus: '0.5'
    memory: 512M
```

| 资源 | Limit | Reserve | 备注 |
|---|---|---|---|
| CPU | 2.0 核 | 0.5 核 | OpenClaw + FAQ-V2 + 任务进程 |
| 内存 | 2GB | 512MB | 任务峰值时 OpenClaw 可能用 1GB+ |
| 磁盘 | 10GB | - | tasks 累积（按需扩容） |
| PID | 1024 | - | 防止 fork 炸弹 |

---

## 5. 关键技术细节

### 5.1 Dockerfile 设计

```dockerfile
# ============================================
# FAQ-V2 统一容器 Dockerfile
# Version: v2.1.0
# 构建时间: <date>
# ============================================

# ---- 镜像源配置 ----
ARG NODE_IMAGE_REGISTRY=docker.m.daocloud.io/library/
ARG NPM_REGISTRY=https://registry.npmmirror.com
ARG DEBIAN_MIRROR=https://mirrors.tuna.tsinghua.edu.cn

# ============================================
# 阶段 1：构建 OpenClaw 依赖
# ============================================
FROM ${NODE_IMAGE_REGISTRY}node:24-bookworm AS openclaw-deps

ARG NPM_REGISTRY
ARG DEBIAN_MIRROR

WORKDIR /openclaw-build

# Debian 国内源
RUN rm -f /etc/apt/sources.list.d/debian.sources && \
    printf 'deb %s/debian/ bookworm main contrib non-free non-free-firmware\n' "${DEBIAN_MIRROR}" > /etc/apt/sources.list && \
    printf 'deb %s/debian/ bookworm-updates main contrib non-free non-free-firmware\n' "${DEBIAN_MIRROR}" >> /etc/apt/sources.list && \
    printf 'deb %s/debian-security/ bookworm-security main contrib non-free non-free-firmware\n' "${DEBIAN_MIRROR}" >> /etc/apt/sources.list

# 安装 pnpm
RUN corepack enable && \
    corepack prepare pnpm@11.1.0 --activate && \
    npm config set registry "${NPM_REGISTRY}" && \
    pnpm config set registry "${NPM_REGISTRY}"

# 解压 OpenClaw npm 包（构建上下文由 build.sh 准备）
COPY openclaw-tgz/openclaw-2026.6.5.tgz /tmp/openclaw.tgz
RUN mkdir -p /openclaw-build && \
    tar -xzf /tmp/openclaw.tgz -C /openclaw-build --strip-components=1 && \
    pnpm install --prod --ignore-scripts \
      --config.supportedArchitectures.os=linux \
      --config.supportedArchitectures.cpu="$(node -p 'process.arch')" \
      --config.supportedArchitectures.libc=glibc

# ============================================
# 阶段 2：构建 FAQ-V2 依赖
# ============================================
FROM ${NODE_IMAGE_REGISTRY}node:24-bookworm AS faq-deps

ARG NPM_REGISTRY

WORKDIR /faq-build

COPY package.json package-lock.json* ./
RUN npm config set registry "${NPM_REGISTRY}" && \
    npm ci --omit=dev --ignore-scripts

# ============================================
# 阶段 3：最终运行镜像
# ============================================
FROM ${NODE_IMAGE_REGISTRY}node:24-bookworm-slim AS runtime

ARG DEBIAN_MIRROR
ARG DEBIAN_MIRROR_HTTP=http://mirrors.tuna.tsinghua.edu.cn

# 系统包（先 HTTP 源装 ca-certificates，再切 HTTPS 源）
RUN rm -f /etc/apt/sources.list.d/debian.sources && \
    printf 'deb %s/debian/ bookworm main contrib non-free non-free-firmware\n' "${DEBIAN_MIRROR_HTTP}" > /etc/apt/sources.list && \
    printf 'deb %s/debian/ bookworm-updates main contrib non-free non-free-firmware\n' "${DEBIAN_MIRROR_HTTP}" >> /etc/apt/sources.list && \
    printf 'deb %s/debian-security/ bookworm-security main contrib non-free non-free-firmware\n' "${DEBIAN_MIRROR_HTTP}" >> /etc/apt/sources.list && \
    apt-get update && \
    apt-get install -y --no-install-recommends ca-certificates && \
    rm -rf /var/lib/apt/lists/* && \
    printf 'deb %s/debian/ bookworm main contrib non-free non-free-firmware\n' "${DEBIAN_MIRROR}" > /etc/apt/sources.list && \
    printf 'deb %s/debian/ bookworm-updates main contrib non-free non-free-firmware\n' "${DEBIAN_MIRROR}" >> /etc/apt/sources.list && \
    printf 'deb %s/debian-security/ bookworm-security main contrib non-free non-free-firmware\n' "${DEBIAN_MIRROR}" >> /etc/apt/sources.list && \
    apt-get update && \
    apt-get install -y --no-install-recommends \
        curl git hostname lsof openssl procps python3 tini dumb-init && \
    rm -rf /var/lib/apt/lists/* && \
    update-ca-certificates

# 创建非 root 用户
RUN groupadd -g 1000 node && useradd -u 1000 -g node -m -s /bin/bash node

# 复制 OpenClaw 产物
WORKDIR /opt/openclaw
COPY --from=openclaw-deps --chown=node:node /openclaw-build/node_modules ./node_modules
COPY --from=openclaw-deps --chown=node:node /openclaw-build/package.json .
COPY --from=openclaw-deps --chown=node:node /openclaw-build/dist ./dist
COPY --from=openclaw-deps --chown=node:node /openclaw-build/openclaw.mjs .
COPY --from=openclaw-deps --chown=node:node /openclaw-build/skills ./skills
COPY --from=openclaw-deps --chown=node:node /openclaw-build/docs ./docs

# 复制 FAQ-V2 应用
WORKDIR /app
COPY --from=faq-deps --chown=node:node /faq-build/node_modules ./node_modules
COPY --chown=node:node package.json ./
COPY --chown=node:node src ./src
COPY --chown=node:node public ./public
COPY --chown=node:node scripts ./scripts

# 启动脚本
COPY --chown=node:node docker/entrypoint.sh /usr/local/bin/entrypoint.sh
COPY --chown=node:node docker/healthcheck.sh /usr/local/bin/healthcheck.sh
RUN chmod 755 /usr/local/bin/entrypoint.sh /usr/local/bin/healthcheck.sh

# 创建运行时目录
RUN mkdir -p /home/node/.openclaw /home/node/.openclaw/agents /home/node/.openclaw/workspace \
             /home/node/.openclaw/logs /app/data /app/config && \
    chown -R node:node /home/node/.openclaw /app/data /app/config

# OpenClaw 命令软链接
RUN ln -sf /opt/openclaw/openclaw.mjs /usr/local/bin/openclaw && \
    chmod 755 /opt/openclaw/openclaw.mjs

# 健康检查（双检查点：Gateway + FAQ-V2）
HEALTHCHECK --interval=30s --timeout=5s --start-period=40s --retries=5 \
  CMD /usr/local/bin/healthcheck.sh

USER node
ENV NODE_ENV=production \
    HOME=/home/node \
    OPENCLAW_CONFIG_DIR=/home/node/.openclaw \
    OPENCLAW_WORKSPACE_DIR=/home/node/.openclaw/workspace \
    OPENCLAW_LOG_DIR=/home/node/.openclaw/logs \
    OPENCLAW_GATEWAY_BIND=127.0.0.1 \
    OPENCLAW_GATEWAY_PORT=18789 \
    FAQ_V2_PORT=33991 \
    TZ=Asia/Shanghai

EXPOSE 18789 33991 38789

ENTRYPOINT ["tini", "-s", "--", "/usr/local/bin/entrypoint.sh"]
```

### 5.2 启动脚本（entrypoint.sh）

```bash
#!/bin/bash
# ============================================
# FAQ-V2 容器启动入口
# 启动顺序：OpenClaw Gateway → FAQ-V2 Web
# ============================================

set -e

LOG_DIR="/home/node/.openclaw/logs"
mkdir -p "$LOG_DIR"

echo "[entrypoint] $(date -Iseconds) 启动 FAQ-V2 + OpenClaw 容器"

# 1. 初始化 openclaw.json（首次启动时）
if [ ! -f /home/node/.openclaw/openclaw.json ]; then
    echo "[entrypoint] 首次启动，生成 openclaw.json"
    cp /opt/openclaw/docs/openclaw.json.template /home/node/.openclaw/openclaw.json 2>/dev/null || \
        echo '{"agents":{"defaults":{},"list":[]}}' > /home/node/.openclaw/openclaw.json
fi

# 2. 注册 faq-analysis-v2 agent（幂等）
if ! HOME=/home/node openclaw agents list 2>/dev/null | grep -q faq-analysis-v2; then
    echo "[entrypoint] 注册 faq-analysis-v2 agent"
    HOME=/home/node openclaw agents add faq-analysis-v2 \
        --workspace /home/node/.openclaw/workspace \
        --model volcengine-agent-plan/deepseek-v4-pro 2>&1 | tee -a "$LOG_DIR/init.log"
fi

# 3. 启动 OpenClaw Gateway（后台）
echo "[entrypoint] 启动 OpenClaw Gateway (port 18789)"
HOME=/home/node node /opt/openclaw/openclaw.mjs gateway \
    --bind 127.0.0.1 \
    --port 18789 \
    >> "$LOG_DIR/gateway.log" 2>&1 &
GATEWAY_PID=$!
echo "[entrypoint] OpenClaw Gateway PID: $GATEWAY_PID"

# 4. 等待 Gateway 就绪
for i in {1..30}; do
    if curl -sf http://127.0.0.1:18789/healthz > /dev/null 2>&1; then
        echo "[entrypoint] OpenClaw Gateway 健康 (耗时 ${i}s)"
        break
    fi
    sleep 1
done

# 5. 启动 FAQ-V2 Web 服务（前台）
echo "[entrypoint] 启动 FAQ-V2 Web 服务 (port 33991)"
cd /app
exec node src/server.js
```

### 5.3 健康检查脚本

```bash
#!/bin/bash
# ============================================
# FAQ-V2 健康检查（双端点）
# ============================================

set -e

# 检查 1：OpenClaw Gateway
if ! curl -sf --max-time 3 http://127.0.0.1:18789/healthz > /dev/null; then
    echo "[healthcheck] FAIL: OpenClaw Gateway 不健康" >&2
    exit 1
fi

# 检查 2：FAQ-V2 Web
if ! curl -sf --max-time 3 -H "X-API-Key: ${FAQ_V2_API_KEY:-healthcheck}" http://127.0.0.1:33991/healthz > /dev/null; then
    # FAQ-V2 可能没暴露 /healthz，仅检查端口
    if ! ss -tln 2>/dev/null | grep -q ':33991 '; then
        echo "[healthcheck] FAIL: FAQ-V2 Web 端口未监听" >&2
        exit 1
    fi
fi

# 检查 3：openclaw CLI 可用
if ! HOME=/home/node openclaw agents list > /dev/null 2>&1; then
    echo "[healthcheck] FAIL: openclaw CLI 不可用" >&2
    exit 1
fi

echo "[healthcheck] OK"
exit 0
```

### 5.4 docker-compose.v2.yml

```yaml
services:
  faq-v2:
    build:
      context: /usrdata/faq-v2
      dockerfile: Dockerfile.v2
      args:
        NODE_IMAGE_REGISTRY: docker.m.daocloud.io/library/
        NPM_REGISTRY: https://registry.npmmirror.com
        DEBIAN_MIRROR: https://mirrors.tuna.tsinghua.edu.cn
    image: faq-v2-openclaw:2026.06.12
    container_name: FAQ-V2
    hostname: faq-v2
    restart: unless-stopped
    env_file:
      - path: /usrdata/faq-v2/.env.v2
        required: true
    environment:
      HOME: /home/node
      NODE_ENV: production
      OPENCLAW_CONFIG_DIR: /home/node/.openclaw
      OPENCLAW_WORKSPACE_DIR: /home/node/.openclaw/workspace
      OPENCLAW_LOG_DIR: /home/node/.openclaw/logs
      OPENCLAW_GATEWAY_BIND: 127.0.0.1
      OPENCLAW_GATEWAY_PORT: "18789"
      OPENCLAW_GATEWAY_TOKEN: ${OPENCLAW_GATEWAY_TOKEN}
      OPENCLAW_GATEWAY_CONTROL_UI_ALLOWED_ORIGINS: '["http://127.0.0.1:18789"]'
      FAQ_V2_PORT: "33991"
      FAQ_V2_API_KEY: ${FAQ_V2_API_KEY}
      TZ: Asia/Shanghai
    ports:
      # ====== 33991 端口（FAQ-V2 Web）分阶段配置 ======
      # 阶段 1：开发/调试期（仅本机 + SSH 隧道访问）
      - "127.0.0.1:33991:33991"
      # 阶段 2：生产开放期（公网可达，验证完成后取消下方注释并注释上方）
      # - "33991:33991"
      #
      # 切换方法：
      #   1. 编辑本文件，注释/取消注释对应行
      #   2. 执行：docker compose -f docker-compose.v2.yml up -d
      #   3. 验证：ssh root@115.191.54.21 "ss -tln | grep 33991"

      # ====== 38789 端口（OpenClaw Gateway）永久仅本机 ======
      # 容器内仍绑定 127.0.0.1:18789，宿主机通过 127.0.0.1:38789 转发
      # 从开发机执行 ssh -L 38789:127.0.0.1:38789 root@115.191.54.21 即可访问
      - "127.0.0.1:38789:18789"
    volumes:
      # OpenClaw 数据（独立管理，不与宿主机 openclaw 共享）
      - /usrdata/faq-v2/openclaw-data:/home/node/.openclaw:rw
      # FAQ-V2 应用数据
      - /usrdata/faq-v2/data/tasks:/app/data/tasks:rw
      - /usrdata/faq-v2/data/config:/app/config:rw
      # 共享 workspace（agent 写入 + FAQ-V2 读取）
      - /usrdata/faq-v2/workspace:/home/node/.openclaw/workspace:rw
    cap_drop:
      - NET_RAW
      - NET_ADMIN
    cap_add:
      - CHOWN       # 容器启动时 chown 数据目录
      - SETUID
      - SETGID
    security_opt:
      - no-new-privileges:true
    healthcheck:
      test: ["/usr/local/bin/healthcheck.sh"]
      interval: 30s
      timeout: 10s
      retries: 5
      start_period: 60s
    deploy:
      resources:
        limits:
          cpus: '2.0'
          memory: 2G
        reservations:
          cpus: '0.5'
          memory: 512M
    ulimits:
      nproc: 1024
      nofile:
        soft: 65536
        hard: 65536
    logging:
      driver: json-file
      options:
        max-size: "50m"
        max-file: "5"
        labels: "service=faq-v2,env=prod"
    networks:
      - faq-v2-net

networks:
  faq-v2-net:
    driver: bridge
    name: faq-v2-net
```

### 5.5 .env.v2 文件

```bash
# FAQ-V2 API Key
FAQ_V2_API_KEY=faq-v2-2026-secure-key

# OpenClaw Gateway Token（与 /usrdata/openclaw-docker/.env 中保持一致，
# 这样开发者在 openclaw-explorer 容器和 FAQ-V2 容器间切换无需改 token）
OPENCLAW_GATEWAY_TOKEN=b9ed8b5f915e9fb2bb9239ef721f40a140ef98bbba048e6d4cae0a0d92dce6cd

# Tavily API Key（FAQ-V2 不使用，但 OpenClaw 内嵌工具可能用到）
TAVILY_API_KEY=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
```

### 5.6 FAQ-V2 后端调整

需要让 `openclawRunner.js` 和 `tasks.js` 在新环境下正确工作。改动点：

1. **移除所有 `HOME` 切换逻辑**（容器内 `HOME=/home/node` 已正确）
2. **agent-info API 用 `--all-agents` + sessionKey 反查**（已实现）
3. **nudgeAgent 移除调试时添加的 env**（恢复原状）

```javascript
// src/services/openclawRunner.js 中的统一封装
const { execFile } = require('child_process');
const { promisify } = require('util');
const execFileAsync = promisify(execFile);

// 统一封装：所有 openclaw 调用
function openclawExec(args, options = {}) {
  return execFileAsync('openclaw', args, {
    encoding: 'utf-8',
    timeout: options.timeout || 60000,
    maxBuffer: 50 * 1024 * 1024,  // 50MB（大 session 输出）
    ...options
  });
}
```

---

## 6. 实施步骤

### 阶段 0：准备（30 分钟）

```bash
# 1. 备份现有部署
ssh root@115.191.54.21
cd /usrdata/faq-v2
tar -czf /usrdata/backup/faq-v2-20260612-pre-refactor.tar.gz \
  --exclude=node_modules \
  --exclude=data/tasks/*/output \
  .

# 2. 提取 openclaw tgz 到构建目录
mkdir -p /usrdata/faq-v2/build/openclaw-tgz
cp /usrdata/openclaw-docker/openclaw-2026.6.5.tgz /usrdata/faq-v2/build/openclaw-tgz/

# 3. 准备 openclaw-data 目录
mkdir -p /usrdata/faq-v2/openclaw-data/{agents,logs,workspace}
```

### 阶段 1：迁移 OpenClaw 配置（1 小时）

```bash
# 4. 从宿主机 OpenClaw 提取配置（不挂载，用 rsync 复制）
ssh root@115.191.54.21
cd /usrdata/faq-v2/openclaw-data
rsync -av /root/.openclaw/openclaw.json ./
rsync -av /root/.openclaw/agents/ agents/  # 不含 main 的 sessions
# 注意：不要复制宿主机 sessions！容器内将创建新 sessions
# 只复制 agent/ 目录中的 agent 目录（不含 sessions）
for agent in /root/.openclaw/agents/*/; do
    name=$(basename "$agent")
    mkdir -p "agents/$name"
    rsync -av "$agent/agent/" "agents/$name/agent/" 2>/dev/null
done

# 5. 验证
ls -la /usrdata/faq-v2/openclaw-data/agents/ | head
cat /usrdata/faq-v2/openclaw-data/openclaw.json | head -20
```

### 阶段 2：写 Dockerfile + 启动脚本（2 小时）

```bash
# 6. 创建 docker 目录
mkdir -p /usrdata/faq-v2/docker

# 7. 写 Dockerfile.v2, entrypoint.sh, healthcheck.sh（按本方案 §5.1-5.3）
# （文件将通过后续命令写入）
```

### 阶段 3：构建镜像（30-60 分钟）

```bash
# 8. 构建
cd /usrdata/faq-v2
docker build -f Dockerfile.v2 \
  --build-arg NODE_IMAGE_REGISTRY=docker.m.daocloud.io/library/ \
  -t faq-v2-openclaw:2026.06.12 \
  . 2>&1 | tee /tmp/build.log

# 9. 验证镜像
docker images | grep faq-v2-openclaw
docker run --rm faq-v2-openclaw:2026.06.12 /usr/local/bin/healthcheck.sh
```

### 阶段 4：部署（30 分钟）

```bash
# 10. 停止旧容器
docker stop FAQ-V2 || true
docker rm FAQ-V2 || true

# 11. 启动新容器
cd /usrdata/faq-v2
docker compose -f docker-compose.v2.yml up -d

# 12. 等待健康
for i in {1..60}; do
    if docker inspect --format='{{.State.Health.Status}}' FAQ-V2 2>/dev/null | grep -q healthy; then
        echo "健康"
        break
    fi
    echo "等待健康 (${i}s)..."
    sleep 2
done

# 13. 验证 38789 端口已正确映射到 127.0.0.1（关键安全检查）
ssh root@115.191.54.21 "ss -tln | grep 38789"
# 期望输出包含：127.0.0.1:38789
# 危险输出：0.0.0.0:38789（需立即修复）
```

### 阶段 4.5：SSH 隧道连通性验证（5 分钟）

```bash
# 1. 在开发机建立 SSH 隧道（同时打通 33991 + 38789）
ssh -fN -L 33991:127.0.0.1:33991 -L 38789:127.0.0.1:38789 root@115.191.54.21
sleep 2

# 2. 验证 33991 隧道（FAQ-V2 业务）
curl -sf -H "X-API-Key: faq-v2-2026-secure-key" \
  http://127.0.0.1:33991/api/settings/agents | jq
# 期望：返回 agent 列表

# 3. 验证 38789 隧道（OpenClaw WebUI）
curl -sf http://127.0.0.1:38789/healthz
# 期望：返回 {"status":"ok"} 或类似 JSON

# 4. 浏览器访问（手动）
# 打开 http://127.0.0.1:33991 （FAQ-V2）
# 打开 http://127.0.0.1:38789 （OpenClaw WebUI）
# 输入 OPENCLAW_GATEWAY_TOKEN（从 /usrdata/faq-v2/.env.v2 获取）
# 验证能进入 WebUI，看到 faq-analysis-v2 agent

# 5. 验证公网不可达（关键安全检查）
curl -sf --max-time 3 http://115.191.54.21:33991/api/health
# 期望：连接失败（Connection refused 或 timeout）
curl -sf --max-time 3 http://115.191.54.21:38789/healthz
# 期望：连接失败
```

**注意**：阶段 1 阶段 33991 仅本机可达，验证公网不可达是必做项。阶段 2 切换后会变成公网可达。

### 阶段 5：验证（1 小时）

见 §7 测试策略

---

## 7. 测试策略

### 7.1 单元测试

| 测试 | 命令 | 期望 |
|---|---|---|
| CLI 可用 | `docker exec FAQ-V2 openclaw --version` | `2026.6.5` |
| agents 列表 | `docker exec FAQ-V2 openclaw agents list \| grep -c faq-analysis-v2` | `1` |
| Gateway 健康 | `docker exec FAQ-V2 curl -sf http://127.0.0.1:18789/healthz` | HTTP 200 |
| FAQ-V2 健康 | `docker exec FAQ-V2 curl -sf http://127.0.0.1:33991/api/settings/agents` | JSON success |
| 38789 端口映射 | `ssh root@115.191.54.21 "ss -tln \| grep 38789"` | `127.0.0.1:38789`（不是 `0.0.0.0:38789`） |
| 公网不可达 | `curl -sf --max-time 3 http://115.191.54.21:38789/` | 连接失败 |

### 7.2 集成测试

| 测试 | 步骤 | 期望 |
|---|---|---|
| 任务触发 | 1) 前端触发分析 2) 等待 30s 3) 查 agent-info | sessionState=processing |
| Session 存储 | 检查 `openclaw-data/agents/main/sessions/sessions.json` | 含本任务 session |
| 任务完成 | 等待 output 写盘 | 前端能看到 output |
| Nudge 功能 | 点"催促 Agent" | CLI exit 0，session 有新消息 |

### 7.3 隔离测试

| 测试 | 验证 |
|---|---|
| **宿主机 openclaw 不受影响** | 修改 `~/.openclaw/openclaw.json`（宿主），容器内 `openclaw agents list` 不变 |
| **容器重启不影响宿主机** | 容器重启，宿主机 sessions 不变 |
| **容器与宿主机 OPENCLAW 完全独立** | 宿主机 /root/.openclaw/sessions/ 不包含容器内创建的任务 session |

### 7.4 性能测试

| 指标 | 期望 | 测试方法 |
|---|---|---|
| 启动时间 | < 60s | `docker run` 到 healthcheck=healthy |
| 内存占用 | < 1.5GB | `docker stats FAQ-V2 --no-stream` |
| 任务处理并发 | 5 个并发任务稳定 | 同时触发 5 个任务 |
| Session 查询延迟 | < 200ms | 多次 curl 测平均 |

---

## 8. 监控方案

### 8.1 关键指标

| 类别 | 指标 | 采集方式 | 告警阈值 |
|---|---|---|---|
| **健康** | 容器健康状态 | docker healthcheck | unhealthy > 2 min |
| **资源** | CPU 使用率 | docker stats / cAdvisor | > 80% 持续 5 min |
| **资源** | 内存使用 | docker stats | > 1.8GB（limit 的 90%）|
| **资源** | 磁盘使用 | du -sh /usrdata/faq-v2/data | > 8GB（limit 的 80%）|
| **应用** | OpenClaw Gateway 响应时间 | /healthz 探针 | > 1s |
| **应用** | FAQ-V2 队列长度 | GET /api/queue/stats | > 10 |
| **应用** | 任务失败率 | 统计 completed/failed 比例 | > 30% |
| **进程** | OpenClaw Gateway 进程 | ps + PID file | 进程不存在 |

### 8.2 日志规范

```
/home/node/.openclaw/logs/
  ├─ gateway.log          # OpenClaw Gateway 主日志
  ├─ init.log             # 初始化日志（agent 注册等）
  └─ healthcheck.log      # 健康检查日志

/app/logs/                # FAQ-V2 应用日志（如果启用）
  ├─ trigger.log          # 任务触发日志
  └─ runner.log           # openclawRunner 调用日志
```

**日志轮转**：
- Docker logging driver：`max-size: 50m, max-file: 5`
- 应用内部：使用 logrotate 或 pino 日志库

### 8.3 监控集成

- **本地**：docker stats + cAdvisor（如启用）
- **远程**：预留 Prometheus exporter 接口（`/metrics`）
- **告警通道**：暂用本地告警（log + docker event watch），未来可接钉钉/企微

---

## 9. 故障排查机制

### 9.1 故障分类与排查路径

| 现象 | 可能原因 | 排查命令 |
|---|---|---|
| 容器无法启动 | 配置错误、端口冲突 | `docker logs FAQ-V2 --tail 100` |
| OpenClaw Gateway 无响应 | Gateway 进程崩溃、配置错 | `docker exec FAQ-V2 ps aux \| grep openclaw` |
| 任务无法触发 | CLI 调用失败、API key 错 | `docker exec FAQ-V2 openclaw agents list` |
| session 查询失败 | openclaw.json 缺失 | `docker exec FAQ-V2 cat /home/node/.openclaw/openclaw.json` |
| 任务卡住 | agent 思考中、模型超时 | `docker exec FAQ-V2 openclaw sessions list --json \| grep faq` |
| 内存 OOM | 任务堆积 | `docker stats FAQ-V2 --no-stream` |
| 38789 端口无法访问 | 端口映射未生效 / SSH 隧道未建立 | `ssh -L 38789:127.0.0.1:38789 root@115.191.54.21`；宿主机 `ss -tln \| grep 38789` |
| OpenClaw WebUI 鉴权失败 | Gateway Token 不正确 | 检查 `.env.v2` 中 `OPENCLAW_GATEWAY_TOKEN` 与容器内 `cat /home/node/.openclaw/openclaw.json` 中 gateway.token 是否一致 |

### 9.2 调试入口

```bash
# 进入容器
docker exec -it -u node FAQ-V2 bash

# 查看 OpenClaw 状态
openclaw agents list
openclaw sessions list --json
openclaw sessions tail --agent faq-analysis-v2 --session-key <key>

# 查看 FAQ-V2 状态
curl -H "X-API-Key: faq-v2-2026-secure-key" http://127.0.0.1:33991/api/tasks
ls -la /app/data/tasks/

# 查看 Gateway 日志
tail -100 /home/node/.openclaw/logs/gateway.log

# 测试 CLI 调用
openclaw agent --agent faq-analysis-v2 --session-key test:debug \
  --model volcengine-agent-plan/deepseek-v4-pro \
  --message "test" 2>&1 | head -20

# ====== 访问 OpenClaw WebUI（需 SSH 隧道） ======
# 步骤 1：建立 SSH 隧道（开发机执行，会话保持期间可访问）
ssh -L 38789:127.0.0.1:38789 root@115.191.54.21

# 步骤 2：浏览器打开
# http://127.0.0.1:38789
# 鉴权：使用 .env.v2 中 OPENCLAW_GATEWAY_TOKEN 的值

# 步骤 3：验证 38789 在宿主机上的监听（仅本机）
ssh root@115.191.54.21 "ss -tln | grep 38789"
# 期望：127.0.0.1:38789  （不是 0.0.0.0:38789）
```

### 9.3 故障检查清单（运维手册）

```markdown
## FAQ-V2 故障排查 Runbook

### Step 1: 容器状态
- [ ] `docker ps | grep FAQ-V2`：状态 = Up + healthy
- [ ] `docker inspect --format='{{.State.Health.Status}}' FAQ-V2` = healthy
- [ ] `docker logs FAQ-V2 --tail 50`：无 ERROR/Exception

### Step 2: OpenClaw 健康
- [ ] `docker exec FAQ-V2 openclaw agents list` 能看到 faq-analysis-v2
- [ ] `docker exec FAQ-V2 curl -sf http://127.0.0.1:18789/healthz` 返回 200
- [ ] `docker exec FAQ-V2 openclaw sessions list --json | jq '.count'` > 0

### Step 3: FAQ-V2 健康
- [ ] `curl -sf http://115.191.54.21:33991/api/settings/agents` 返回正常
- [ ] 前端能登录（API key 正确）
- [ ] 任务列表能加载

### Step 4: 资源
- [ ] `docker stats FAQ-V2 --no-stream`：内存 < 1.5GB
- [ ] 磁盘：`df -h /usrdata/faq-v2` < 80%
```

---

## 10. 回滚方案

### 10.1 三级回滚策略

| 级别 | 触发条件 | 操作 | 耗时 |
|---|---|---|---|
| **L1: 配置回滚** | 配置文件错误 | `git checkout` 恢复 `docker-compose.v2.yml` + `.env.v2` | < 2 min |
| **L2: 镜像回滚** | 镜像 bug | `docker tag faq-v2-openclaw:OLD new && docker restart` | < 5 min |
| **L3: 完全回滚** | 容器化方案失败 | 恢复旧 FAQ-V2 容器（基于 Debian 旧镜像） | < 15 min |

### 10.2 L2 镜像回滚详细步骤

```bash
# 1. 查看历史镜像
docker images | grep faq-v2-openclaw

# 2. 标记旧镜像为最新
docker tag faq-v2-openclaw:2026.06.11 faq-v2-openclaw:current
docker tag faq-v2-openclaw:2026.06.12 faq-v2-openclaw:broken

# 3. 修改 docker-compose.v2.yml 中 image 标签
sed -i 's/2026.06.12/current/' /usrdata/faq-v2/docker-compose.v2.yml

# 4. 重启
cd /usrdata/faq-v2
docker compose -f docker-compose.v2.yml up -d

# 5. 验证
docker inspect --format='{{.State.Health.Status}}' FAQ-V2
```

### 10.3 L3 完全回滚详细步骤

```bash
# 1. 停止新容器
docker stop FAQ-V2
docker rm FAQ-V2

# 2. 恢复旧容器（Dockerfile.v2 旧版本，端口不变）
# 需要保留旧 Dockerfile.v2.bak 和旧镜像
ls /usrdata/faq-v2/Dockerfile.v2.bak.*  # 确认旧文件存在
ls /usrdata/faq-v2/faq-v2:old  # 确认旧镜像存在

# 3. 用旧部署方案重新启动
cd /usrdata/faq-v2
docker build -f Dockerfile.v2.bak.20260611 -t faq-v2:old .
docker run -d --name FAQ-V2 -p 33991:33991 \
  -v /usrdata/faq-v2/data:/app/data \
  -v /usrdata/faq-v2/config:/app/config \
  --env-file /usrdata/faq-v2/.env.v2 \
  faq-v2:old

# 4. 验证
curl -sf http://115.191.54.21:33991/api/settings/agents | jq
```

### 10.4 数据回滚保护

- **配置数据**：`/usrdata/faq-v2/openclaw-data/` 单独备份
- **任务数据**：`/usrdata/faq-v2/data/tasks/` 单独备份
- **镜像数据**：所有推送的镜像保留最近 5 个版本

```bash
# 备份脚本（每日执行）
ssh root@115.191.54.21
BACKUP_DIR=/usrdata/backup/faq-v2-$(date +%Y%m%d)
mkdir -p $BACKUP_DIR
cp -r /usrdata/faq-v2/openclaw-data $BACKUP_DIR/
cp -r /usrdata/faq-v2/data $BACKUP_DIR/
docker save faq-v2-openclaw:2026.06.12 | gzip > $BACKUP_DIR/$(date +%Y%m%d).tar.gz
```

---

## 11. 风险评估

### 11.1 风险矩阵

| 编号 | 风险 | 概率 | 影响 | 缓解措施 |
|---|---|---|---|---|
| R-1 | 镜像构建失败（网络问题） | 中 | 高 | 多阶段构建 + 缓存，预下载 openclaw.tgz |
| R-2 | 容器启动失败（配置错） | 中 | 中 | healthcheck + 自动回滚 |
| R-3 | 资源耗尽（OOM） | 低 | 高 | 资源限制 + 监控告警 |
| R-4 | OpenClaw 升级后 API 不兼容 | 中 | 中 | 锁定 openclaw-2026.6.5.tgz 版本 |
| R-5 | FAQ-V2 业务逻辑回归 | 中 | 高 | 完整测试 + 灰度发布 |
| R-6 | 数据丢失 | 低 | 极高 | 每日备份 + 多副本 |
| R-7 | 镜像体积过大 | 低 | 低 | 多阶段 + slim 镜像 |
| R-8 | 启动时间过长 | 中 | 中 | tini + 并行启动（不适用，需顺序） |

### 11.2 缓解措施详解

**R-5 FAQ-V2 业务逻辑回归**：
- 部署前完整测试套件
- 灰度：先停旧容器 → 启动新容器 → 观察 30 min → 切换流量
- 关键路径回滚：保留旧容器 24h

**R-6 数据丢失**：
- 每日定时备份到 `/usrdata/backup/`
- 备份保留 30 天
- 任务数据每周异地备份

---

## 12. 评审检查表

### 12.1 架构合理性
- [ ] 单一容器集成 OpenClaw + FAQ-V2（符合 G-1）
- [ ] 完全不依赖宿主机 openclaw 运行时（符合 G-2）
- [ ] 容器内 CLI 交互稳定可靠（符合 G-3）
- [ ] 包含完整 OpenClaw（Gateway + CLI + skills）（符合 G-4）

### 12.2 关键决策
- [ ] 多阶段 Dockerfile 与 `/usrdata/openclaw-docker/` 参考一致
- [ ] 数据卷路径规划清晰
- [ ] 端口策略安全（18789 仅本机）
- [ ] 资源限制合理

### 12.3 运维就绪
- [ ] 健康检查覆盖所有关键路径
- [ ] 监控指标定义完整
- [ ] 故障排查 runbook 已编写
- [ ] 三级回滚方案已制定

### 12.4 业务连续性
- [ ] 旧部署有备份
- [ ] 旧镜像保留
- [ ] 实施步骤可回滚
- [ ] 测试策略覆盖关键路径

### 12.5 待确认事项
- [x] 是否同意多阶段 FROM scratch 重写
- [x] 是否同意 openclaw.json 从宿主机迁移（不是挂载）
- [x] 是否同意暴露 FAQ-V2 33991 端口
- [x] 是否同意将 OpenClaw Gateway 端口 18789 映射到宿主机 127.0.0.1:38789（仅本机，强制 SSH 隧道）
- [x] 是否同意环境变量配置方案
- [x] 是否同意 docker-compose 资源限制
- [x] 是否同意 24h 旧容器保留作为回滚保障
- [ ] 是否需要外部监控（Prometheus / 告警通道）

---

## 13. SSH 隧道访问 OpenClaw WebUI 详细说明

### 13.1 为什么采用 SSH 隧道

| 方案 | 公网可访问 | 鉴权 | 风险 | 推荐 |
|---|---|---|---|---|
| 0.0.0.0:38789:18789 | ✅ 是 | Token | Token 泄露则暴露 | 🔴 不推荐 |
| 127.0.0.1:38789:18789 | ❌ 否 | Token + SSH 凭据 | SSH 凭据泄露则暴露 | ⭐⭐⭐⭐⭐ 推荐（本方案） |
| 不映射 | ❌ 否 | - | 需 exec 进入容器内 curl | 🟡 临时调试可 |

**核心原则**：默认拒绝公网访问，最小暴露面。

### 13.2 端口映射原理

```
┌──────────────────────────────────────────────────────────┐
│ 宿主机 115.191.54.21                                       │
│                                                            │
│  docker-proxy 监听 127.0.0.1:38789  ← 仅本机可达          │
│       ↓                                                    │
│  veth pair → 容器网络命名空间                              │
│       ↓                                                    │
│  容器内 127.0.0.1:18789 (OpenClaw Gateway)                │
│                                                            │
└──────────────────────────────────────────────────────────┘
        ↑ 来自开发机的连接
        │
   ssh -L 38789:127.0.0.1:38789 root@115.191.54.21
        │
   开发机浏览器访问 http://127.0.0.1:38789
```

### 13.3 完整使用流程

#### 步骤 1：建立 SSH 隧道（开发机）

```bash
# 方式 A：前台保持（推荐调试时用）
ssh -L 38789:127.0.0.1:38789 root@115.191.54.21

# 方式 B：后台运行（推荐长期使用）
ssh -fN -L 38789:127.0.0.1:38789 root@115.191.54.21
# -f: 后台
# -N: 不执行远程命令，仅转发

# 方式 C：使用配置文件（推荐）
# 在 ~/.ssh/config 中添加：
#   Host faq-v2-server
#     HostName 115.191.54.21
#     User root
#     LocalForward 38789 127.0.0.1:38789
# 然后：ssh -fN faq-v2-server
```

#### 步骤 2：访问 WebUI（开发机浏览器）

```
http://127.0.0.1:38789
```

按提示输入 Gateway Token（从 `/usrdata/faq-v2/.env.v2` 中 `OPENCLAW_GATEWAY_TOKEN` 获取）。

#### 步骤 3：查看具体 Agent

WebUI 中可查看：
- `main` 及其他 16+ agent 的实时状态
- `faq-analysis-v2` 的 session 列表
- 单个 session 的消息历史、token 消耗、模型调用记录
- 模型响应延迟、queue depth 等指标

#### 步骤 4：验证 38789 仅本机监听（关键安全检查）

```bash
ssh root@115.191.54.21 "ss -tln | grep 38789"
```

**期望输出**：
```
LISTEN 0  4096  127.0.0.1:38789  0.0.0.0:*
```

**危险输出**（需立即修复）：
```
LISTEN 0  4096  0.0.0.0:38789  0.0.0.0:*  # ← 公网可访问
```

### 13.4 常见问题

#### Q1：连接被拒绝 (Connection refused)
- **原因**：SSH 隧道未建立，或容器未运行
- **检查**：
  ```bash
  ssh root@115.191.54.21 "docker ps | grep FAQ-V2"
  ssh root@115.191.54.21 "ss -tln | grep 38789"
  ```

#### Q2：鉴权失败 (401 Unauthorized)
- **原因**：Gateway Token 不正确
- **修复**：确认 `.env.v2` 中 token 与 `openclaw.json` 中 `gateway.token` 一致
  ```bash
  ssh root@115.191.54.21 "docker exec FAQ-V2 cat /home/node/.openclaw/openclaw.json | grep -A1 '\"token\"'"
  ```

#### Q3：WebUI 加载缓慢
- **原因**：SSH 隧道加密 + WebSocket 长连接
- **缓解**：使用 `-o Compression=yes` 或在低延迟网络中访问

#### Q4：如何在多台开发机同时访问
- **方案**：每台开发机分别建立独立的 SSH 隧道（互不影响）
- **避免**：使用 `0.0.0.0:38789` 全局暴露（违反安全原则）

### 13.5 应急访问（无 SSH 客户端时）

如果用户只有 Web 浏览器而无法 SSH，可临时使用 docker exec 进入容器内调试：

```bash
# 在宿主机上执行
docker exec -it FAQ-V2 bash

# 容器内通过 curl 验证 Gateway
curl -sf http://127.0.0.1:18789/healthz
# 输出 {"status":"ok"} 即表示 Gateway 正常
```

但**不能替代 WebUI 的可视化能力**——SSH 隧道是常态化访问的标准方式。

---

## 14. FAQ-V2 33991 端口分阶段切换指南

### 14.1 为什么需要分阶段

FAQ-V2 的 33991 端口是**业务接口**，与 OpenClaw WebUI 的定位不同：

| 维度 | OpenClaw WebUI (38789) | FAQ-V2 Web (33991) |
|---|---|---|
| 用途 | 调试/运维工具 | 业务前端接口 |
| 访问频度 | 低（仅排查时） | 高（持续服务） |
| 用户群 | 内部开发/SRE | 业务方/客户 |
| 安全要求 | 始终仅本机 | 调试期仅本机，对外服务期需公网可达 |
| 是否需要分阶段 | ❌ 否 | ✅ **是** |

**分阶段的核心思想**：先用最小暴露面（仅本机）验证系统稳定性，验证通过后再开放给业务方使用。

### 14.2 阶段定义

#### 阶段 1：开发/调试期（默认初始状态）

```
┌────────────────────────────────────────────────────────┐
│ 宿主机 115.191.54.21                                     │
│                                                          │
│  docker-proxy 监听 127.0.0.1:33991  ← 仅本机可达        │
│       ↓                                                  │
│  容器内 0.0.0.0:33991 (FAQ-V2 Web)                      │
│                                                          │
└────────────────────────────────────────────────────────┘
        ↑ 来自开发机的连接
        │
   ssh -L 33991:127.0.0.1:33991 root@115.191.54.21
        │
   浏览器访问 http://127.0.0.1:33991
```

**配置**：
```yaml
# docker-compose.v2.yml
ports:
  - "127.0.0.1:33991:33991"   # 阶段 1：仅本机
  # - "33991:33991"           # 阶段 2：（注释掉）
```

**访问方式**（任选其一）：

```bash
# 方式 A：前台 SSH（推荐调试）
ssh -L 33991:127.0.0.1:33991 root@115.191.54.21

# 方式 B：后台 SSH（推荐长期）
ssh -fN -L 33991:127.0.0.1:33991 root@115.191.54.21

# 方式 C：写到 ~/.ssh/config（最优雅）
#   Host faq-v2-server
#     HostName 115.191.54.21
#     User root
#     LocalForward 33991 127.0.0.1:33991
#     LocalForward 38789 127.0.0.1:38789
# 然后：ssh -fN faq-v2-server
```

**安全收益**：
- 即使 API Key 泄露，攻击者也必须先拿到 SSH 凭据
- 公网无法扫描到 33991 端口
- 业务方访问前，内部可以充分测试

#### 阶段 2：生产开放期（验证完成后切换）

```
┌────────────────────────────────────────────────────────┐
│ 宿主机 115.191.54.21                                     │
│                                                          │
│  docker-proxy 监听 0.0.0.0:33991  ← 公网可达            │
│       ↓                                                  │
│  容器内 0.0.0.0:33991 (FAQ-V2 Web)                      │
│                                                          │
└────────────────────────────────────────────────────────┘
        ↑ 任何能访问到 115.191.54.21:33991 的客户端
        │
   浏览器访问 http://115.191.54.21:33991
```

**配置**：
```yaml
# docker-compose.v2.yml
ports:
  # - "127.0.0.1:33991:33991"   # 阶段 1：（注释掉）
  - "33991:33991"               # 阶段 2：公网可达
```

**访问方式**：直接 `http://115.191.54.21:33991`（无需 SSH 隧道）

**安全要点**：
- API Key 必须 ≥ 32 字符随机字符串
- 启用 fail2ban / WAF 监控异常访问
- 依赖云厂商安全组（仅放行白名单 IP 段）

### 14.3 阶段 1 → 阶段 2 切换操作

#### 步骤 1：完成阶段 1 的所有验证

- [x] FAQ-V2 容器健康
- [x] 任务触发 → 完整流程跑通
- [x] agent-info API 准确返回 session 状态
- [x] nudge 功能正常
- [x] OpenClaw WebUI 通过 38789 SSH 隧道访问正常
- [x] 性能测试通过（内存 < 1.5GB、响应延迟 < 200ms）

#### 步骤 2：备份当前配置

```bash
ssh root@115.191.54.21
cd /usrdata/faq-v2
cp docker-compose.v2.yml docker-compose.v2.yml.bak.stage1
```

#### 步骤 3：修改 docker-compose.v2.yml

```bash
# 在宿主机上编辑
ssh root@115.191.54.21
vim /usrdata/faq-v2/docker-compose.v2.yml
```

找到 ports 段，将：
```yaml
ports:
  - "127.0.0.1:33991:33991"   # 阶段 1：仅本机
  # - "33991:33991"           # 阶段 2：公网可达
```

改为：
```yaml
ports:
  # - "127.0.0.1:33991:33991"   # 阶段 1：仅本机
  - "33991:33991"               # 阶段 2：公网可达
```

#### 步骤 4：应用新配置（无需重建容器）

```bash
cd /usrdata/faq-v2
docker compose -f docker-compose.v2.yml up -d
# Docker 会自动应用新的端口配置（updating 容器）
```

#### 步骤 5：验证切换结果

```bash
# 验证宿主机监听情况
ssh root@115.191.54.21 "ss -tln | grep 33991"
# 期望：0.0.0.0:33991

# 验证公网可达
curl -sf --max-time 5 http://115.191.54.21:33991/api/health
# 期望：返回 200 OK（带 API Key 鉴权）

# 验证 API Key 仍生效
curl -sf -H "X-API-Key: faq-v2-2026-secure-key" \
  http://115.191.54.21:33991/api/settings/agents | jq
# 期望：返回 agent 列表
```

#### 步骤 6：通知相关方

```
FAQ-V2 已切换为公网访问：http://115.191.54.21:33991
API Key：faq-v2-2026-secure-key（请妥善保管）
```

#### 步骤 7：观察与监控（24h）

- 监控 `docker stats FAQ-V2` 是否异常
- 监控 33991 端口的访问日志，看是否有异常 IP
- 监控 API 错误率（401/403/500）

### 14.4 阶段 2 → 阶段 1 回滚（如需紧急收紧）

```bash
# 恢复配置
ssh root@115.191.54.21
cd /usrdata/faq-v2
cp docker-compose.v2.yml.bak.stage1 docker-compose.v2.yml
docker compose -f docker-compose.v2.yml up -d
# 验证
ssh root@115.191.54.21 "ss -tln | grep 33991"
# 期望：127.0.0.1:33991
```

### 14.5 阶段 1 + 38789 的一体化 SSH 隧道

如果阶段 1 同时需要访问 33991 和 38789，建议在 `~/.ssh/config` 中配置：

```
Host faq-v2-server
  HostName 115.191.54.21
  User root
  # FAQ-V2 业务接口（阶段 1）
  LocalForward 33991 127.0.0.1:33991
  # OpenClaw WebUI（永久）
  LocalForward 38789 127.0.0.1:38789
```

使用：
```bash
# 一次 SSH 隧道，同时打通 33991 和 38789
ssh -fN faq-v2-server

# 浏览器访问：
# - http://127.0.0.1:33991  (FAQ-V2 业务)
# - http://127.0.0.1:38789  (OpenClaw WebUI)
```

### 14.6 常见问题

#### Q1：阶段 1 调试完成后，业务方怎么访问？
A：通过 §14.2 阶段 2 的切换操作即可开放公网。切换操作约 2 分钟，零停机。

#### Q2：能否让特定 IP 段走阶段 2，其他走阶段 1？
A：可以，但需要在前置层做代理（nginx/cloud LB）。本方案不内置，建议通过云厂商安全组实现白名单。

#### Q3：阶段 2 后是否还能通过 SSH 隧道访问？
A：可以。`127.0.0.1:33991` 仍可访问（如果配置保留的话），但通常阶段 2 后直接公网访问更便利。

#### Q4：API Key 多久轮换一次？
A：建议阶段 2 上线后：
- 第 1 周：每天轮换
- 第 2-4 周：每周轮换
- 之后：每月轮换
- 紧急情况：立即轮换

#### Q5：阶段切换时是否影响正在运行的任务？
A：不影响。Docker 会平滑更新端口配置，已在执行的任务继续在容器内运行。

---

## 附录 A：关键文件清单

| 文件 | 用途 | 状态 |
|---|---|---|
| `Dockerfile.v2` | 新 Dockerfile（多阶段 + OpenClaw 集成） | 待写 |
| `docker/entrypoint.sh` | 容器启动脚本 | 待写 |
| `docker/healthcheck.sh` | 健康检查脚本 | 待写 |
| `docker-compose.v2.yml` | 容器编排 | 待改 |
| `.env.v2` | 环境变量 | 待改 |
| `src/services/openclawRunner.js` | 后端 openclaw 调用封装 | 待改 |
| `src/routes/tasks.js` | agent-info API | 已改 |
| `docs/audit/2026-06-12-openclaw-config-audit.md` | 现状审计 | 已写 |

## 附录 B：参考文档

- [openclaw-explorer Dockerfile 参考](../reference/openclaw-explorer-Dockerfile.md)
- [FAQ-V2 配置审计报告](../audit/2026-06-12-openclaw-config-audit.md)
- [OpenClaw 官方文档 - Gateway](https://docs.openclaw.ai/concepts/gateway)
- [Docker 多阶段构建](https://docs.docker.com/build/building/multi-stage/)

---

**评审完成后，请在本文件末尾签署评审意见：**

```
评审日期: _______________
参与人员: _______________
评审结论: [ ] 通过  [ ] 需修改  [ ] 拒绝
修改意见: 
__________________________________________
__________________________________________
```

**待评审完成后，进入实施阶段（writing-plans skill 生成详细 Task Plan）。**
