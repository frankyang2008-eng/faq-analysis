# FAQ-V2 统一容器化部署架构 — 实施计划

> **For Claude:** REQUIRED SUB-SKILL: Use superpowers:executing-plans to implement this plan task-by-task.

**Goal:** 将 FAQ-V2 与 OpenClaw 统一部署到单一容器，彻底解决配置漂移、session 路径错位等问题；通过分阶段端口策略（阶段 1 仅本机 + SSH 隧道 → 阶段 2 公网可达）保证调试期与生产期的安全。

**Architecture:**
1. 三阶段 Dockerfile：openclaw-deps → faq-deps → runtime（参考 `/usrdata/openclaw-docker/`）
2. 单一容器集成 OpenClaw Gateway（PID 2）+ FAQ-V2 Web（PID 3），由 tini 托管
3. 数据卷全部独立管理在 `/usrdata/faq-v2/openclaw-data/`，不挂载宿主机 `/root/.openclaw/`
4. `node` 用户（uid 1000）运行，强化 chown/挂载配置避免权限问题
5. 端口策略：18789 永久仅本机（38789 映射），33991 分阶段（阶段 1 仅本机，阶段 2 公网）

**Tech Stack:**
- Node.js 24-bookworm（基于清华源）
- OpenClaw 2026.6.5（npm 包，tarball 内嵌构建）
- FAQ-V2 2.0（Node.js + Express）
- Docker Compose v2
- tini（PID 1 进程管理）
- SSH 隧道（端口转发）

---

## 任务地图

```
阶段 0：准备            ── Task 0.1 ~ 0.3
阶段 1：迁移配置        ── Task 1.1 ~ 1.3
阶段 2：编写 Dockerfile ── Task 2.1 ~ 2.5
阶段 3：编写脚本        ── Task 3.1 ~ 3.2
阶段 4：编写 compose    ── Task 4.1 ~ 4.4
阶段 5：环境变量        ── Task 5.1
阶段 6：后端代码改造    ── Task 6.1 ~ 6.2
阶段 7：构建镜像        ── Task 7.1 ~ 7.2
阶段 8：部署            ── Task 8.1 ~ 8.4
阶段 9：SSH 隧道验证    ── Task 9.1 ~ 9.4
阶段 10：端到端测试     ── Task 10.1 ~ 10.5
阶段 11：隔离性测试     ── Task 11.1 ~ 11.3
阶段 12：性能测试       ── Task 12.1 ~ 12.4
阶段 13：阶段 2 切换    ── Task 13.1 ~ 13.5（可选）
```

---

## 阶段 0：准备

### Task 0.1: 备份现有部署

**Files:**
- Create: `/usrdata/backup/faq-v2-20260612-pre-refactor.tar.gz`

**Step 1: 在宿主机创建备份目录**

```bash
ssh root@115.191.54.21
mkdir -p /usrdata/backup
```

**Step 2: 打包整个 /usrdata/faq-v2（排除 node_modules 与 output）**

```bash
cd /usrdata/faq-v2
tar -czf /usrdata/backup/faq-v2-20260612-pre-refactor.tar.gz \
  --exclude=node_modules \
  --exclude=data/tasks/*/output \
  .
```

**Step 3: 验证备份**

```bash
ls -lh /usrdata/backup/faq-v2-20260612-pre-refactor.tar.gz
# 期望：文件存在，size > 1MB
```

**Step 4: 验证备份可解压（不解压到目标位置）**

```bash
tar -tzf /usrdata/backup/faq-v2-20260612-pre-refactor.tar.gz | head -20
# 期望：看到 src/、public/、package.json 等文件路径
```

**Step 5: 提交（仅文档修改）**

```bash
# 本任务在远程服务器操作，无需 commit 到本地 git
# 但要在本地记录：备份文件路径 /usrdata/backup/faq-v2-20260612-pre-refactor.tar.gz
```

---

### Task 0.2: 提取 OpenClaw tarball 到构建上下文

**Files:**
- Create: `/usrdata/faq-v2/build/openclaw-tgz/openclaw-2026.6.5.tgz`

**Step 1: 验证参考文件存在**

```bash
ls -lh /usrdata/openclaw-docker/openclaw-2026.6.5.tgz
# 期望：~18.7MB 文件
```

**Step 2: 创建构建上下文目录**

```bash
mkdir -p /usrdata/faq-v2/build/openclaw-tgz
```

**Step 3: 复制 tarball（不修改原文件）**

```bash
cp /usrdata/openclaw-docker/openclaw-2026.6.5.tgz /usrdata/faq-v2/build/openclaw-tgz/
```

**Step 4: 验证复制成功**

```bash
ls -lh /usrdata/faq-v2/build/openclaw-tgz/
diff /usrdata/openclaw-docker/openclaw-2026.6.5.tgz /usrdata/faq-v2/build/openclaw-tgz/openclaw-2026.6.5.tgz && echo "OK"
# 期望：输出 "OK"
```

---

### Task 0.3: 创建独立数据卷目录（宿主机）

**Files:**
- Create: `/usrdata/faq-v2/openclaw-data/`
- Create: `/usrdata/faq-v2/data/tasks/`
- Create: `/usrdata/faq-v2/data/config/`
- Create: `/usrdata/faq-v2/workspace/`

**Step 1: 创建目录树**

```bash
mkdir -p /usrdata/faq-v2/openclaw-data/{agents,logs,workspace,skills}
mkdir -p /usrdata/faq-v2/data/tasks
mkdir -p /usrdata/faq-v2/data/config
mkdir -p /usrdata/faq-v2/workspace
```

**Step 2: 预设置属主为 uid 1000（容器内 node 用户）**

```bash
chown -R 1000:1000 /usrdata/faq-v2/openclaw-data
chown -R 1000:1000 /usrdata/faq-v2/data
chown -R 1000:1000 /usrdata/faq-v2/workspace
```

**Step 3: 验证属主**

```bash
ls -ld /usrdata/faq-v2/openclaw-data /usrdata/faq-v2/data /usrdata/faq-v2/workspace
# 期望：drwxr-xr-x ... 1000 ... 
```

**Step 4: 验证属主数值（与容器内 node 用户对齐）**

```bash
stat -c '%u:%g' /usrdata/faq-v2/openclaw-data
# 期望：1000:1000
```

---

## 阶段 1：迁移 OpenClaw 配置

### Task 1.1: 迁移 openclaw.json（一次性复制，不挂载）

**Files:**
- Create: `/usrdata/faq-v2/openclaw-data/openclaw.json`

**Step 1: 同步配置文件**

```bash
rsync -av /root/.openclaw/openclaw.json /usrdata/faq-v2/openclaw-data/openclaw.json
```

**Step 2: 验证含 faq-analysis-v2**

```bash
grep -c "faq-analysis-v2" /usrdata/faq-v2/openclaw-data/openclaw.json
# 期望：>= 1
```

**Step 3: 验证文件大小**

```bash
ls -lh /usrdata/faq-v2/openclaw-data/openclaw.json
# 期望：~24KB
```

**Step 4: 备份当前 openclaw.json（后续对比）**

```bash
cp /usrdata/faq-v2/openclaw-data/openclaw.json /usrdata/faq-v2/openclaw-data/openclaw.json.migrated
```

---

### Task 1.2: 迁移 agent 目录（排除 sessions）

**Files:**
- Create: `/usrdata/faq-v2/openclaw-data/agents/<agent-name>/agent/`

**Step 1: 编写迁移脚本（含日志和显式排除）**

创建文件 `/usrdata/faq-v2/build/migrate-agents.sh`：

```bash
#!/bin/bash
# ============================================
# OpenClaw agent 目录迁移脚本
# 从宿主机 /root/.openclaw/agents/ 复制到容器数据卷
# 排除 sessions/ 子目录，避免 session 状态污染
# ============================================
set -e

LOG_DIR=/usrdata/faq-v2/build/logs
mkdir -p "$LOG_DIR"
LOG_FILE="$LOG_DIR/migrate-agents-$(date +%Y%m%d-%H%M%S).log"

SRC_BASE=/root/.openclaw/agents
DST_BASE=/usrdata/faq-v2/openclaw-data/agents

echo "[migrate] 源：$SRC_BASE" | tee -a "$LOG_FILE"
echo "[migrate] 目标：$DST_BASE" | tee -a "$LOG_FILE"
echo "[migrate] 日志：$LOG_FILE" | tee -a "$LOG_FILE"

MIGRATED=0
SKIPPED=0
FAILED=0

for agent_dir in "$SRC_BASE"/*/; do
    name=$(basename "$agent_dir")
    
    # 跳过 main（容器内将自动创建）
    if [ "$name" = "main" ]; then
        echo "[migrate] SKIP main（容器内自建）" | tee -a "$LOG_FILE"
        SKIPPED=$((SKIPPED + 1))
        continue
    fi
    
    # 验证源 agent 目录存在 agent/ 子目录
    if [ ! -d "$agent_dir/agent" ]; then
        echo "[migrate] WARN: $name 缺 agent/ 子目录，跳过" | tee -a "$LOG_FILE"
        SKIPPED=$((SKIPPED + 1))
        continue
    fi
    
    # 复制：排除 sessions
    mkdir -p "$DST_BASE/$name"
    if rsync -av --exclude='sessions' \
        "$agent_dir/agent/" "$DST_BASE/$name/agent/" >> "$LOG_FILE" 2>&1; then
        echo "[migrate] OK: $name" | tee -a "$LOG_FILE"
        MIGRATED=$((MIGRATED + 1))
    else
        echo "[migrate] FAIL: $name" | tee -a "$LOG_FILE"
        FAILED=$((FAILED + 1))
    fi
done

echo "[migrate] 汇总：迁移 $MIGRATED，跳过 $SKIPPED，失败 $FAILED" | tee -a "$LOG_FILE"
exit $FAILED
```

**Step 2: 上传脚本到宿主机**

```bash
scp /usrdata/faq-v2/build/migrate-agents.sh root@115.191.54.21:/usrdata/faq-v2/build/
```

**Step 3: 在宿主机执行迁移**

```bash
ssh root@115.191.54.21 "chmod +x /usrdata/faq-v2/build/migrate-agents.sh && /usrdata/faq-v2/build/migrate-agents.sh"
```

**Step 4: 验证迁移结果**

```bash
ssh root@115.191.54.21 "ls /usrdata/faq-v2/openclaw-data/agents/ | head -20"
# 期望：包含 faq-analysis-v2、feishu-* 等

ssh root@115.191.54.21 "test -d /usrdata/faq-v2/openclaw-data/agents/faq-analysis-v2/agent && echo OK || echo MISSING"
# 期望：OK
```

**Step 5: 修正属主**

```bash
chown -R 1000:1000 /usrdata/faq-v2/openclaw-data/agents
```

---

### Task 1.3: 迁移 skills 目录（只读镜像源）

**Files:**
- Create: `/usrdata/faq-v2/openclaw-data/skills/`

**Step 1: 复制 skills**

```bash
rsync -av /root/.openclaw/skills/ /usrdata/faq-v2/openclaw-data/skills/
```

**Step 2: 验证 faq-analysis skill**

```bash
test -f /usrdata/faq-v2/openclaw-data/skills/faq-analysis/SKILL.md && echo "OK" || echo "MISSING"
# 期望：OK
```

**Step 3: 修正属主**

```bash
chown -R 1000:1000 /usrdata/faq-v2/openclaw-data/skills
```

**Step 4: 最终验证数据卷**

```bash
echo "=== openclaw.json ==="
ls -lh /usrdata/faq-v2/openclaw-data/openclaw.json
echo "=== agents 数量 ==="
ls /usrdata/faq-v2/openclaw-data/agents/ | wc -l
# 期望：>= 19（不含 main）
echo "=== skills 目录 ==="
ls /usrdata/faq-v2/openclaw-data/skills/
```

---

## 阶段 2：编写 Dockerfile.v2

### Task 2.1: 创建 Dockerfile 框架

**Files:**
- Create: `/usrdata/faq-v2/Dockerfile.v2`（已存在，需重写）

**Step 1: 备份现有 Dockerfile.v2**

```bash
cp /usrdata/faq-v2/Dockerfile.v2 /usrdata/faq-v2/Dockerfile.v2.bak.$(date +%Y%m%d)
```

**Step 2: 写新的 Dockerfile.v2**

完整内容：

```dockerfile
# ============================================
# FAQ-V2 统一容器 Dockerfile
# 三阶段：openclaw-deps → faq-deps → runtime
# Version: v2.1.0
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

RUN rm -f /etc/apt/sources.list.d/debian.sources && \
    printf 'deb %s/debian/ bookworm main contrib non-free non-free-firmware\n' "${DEBIAN_MIRROR}" > /etc/apt/sources.list && \
    printf 'deb %s/debian/ bookworm-updates main contrib non-free non-free-firmware\n' "${DEBIAN_MIRROR}" >> /etc/apt/sources.list && \
    printf 'deb %s/debian-security/ bookworm-security main contrib non-free non-free-firmware\n' "${DEBIAN_MIRROR}" >> /etc/apt/sources.list && \
    apt-get update && \
    apt-get install -y --no-install-recommends ca-certificates && \
    rm -rf /var/lib/apt/lists/*

RUN corepack enable && \
    corepack prepare pnpm@11.1.0 --activate && \
    npm config set registry "${NPM_REGISTRY}" && \
    pnpm config set registry "${NPM_REGISTRY}"

COPY build/openclaw-tgz/openclaw-2026.6.5.tgz /tmp/openclaw.tgz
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

RUN groupadd -g 1000 node && useradd -u 1000 -g node -m -s /bin/bash node

WORKDIR /opt/openclaw
COPY --from=openclaw-deps --chown=node:node /openclaw-build/node_modules ./node_modules
COPY --from=openclaw-deps --chown=node:node /openclaw-build/package.json .
COPY --from=openclaw-deps --chown=node:node /openclaw-build/dist ./dist
COPY --from=openclaw-deps --chown=node:node /openclaw-build/openclaw.mjs .
COPY --from=openclaw-deps --chown=node:node /openclaw-build/skills ./skills
COPY --from=openclaw-deps --chown=node:node /openclaw-build/docs ./docs

WORKDIR /app
COPY --from=faq-deps --chown=node:node /faq-build/node_modules ./node_modules
COPY --chown=node:node package.json ./
COPY --chown=node:node src ./src
COPY --chown=node:node public ./public
COPY --chown=node:node scripts ./scripts
COPY --chown=node:node config ./config

COPY --chown=node:node docker/entrypoint.sh /usr/local/bin/entrypoint.sh
COPY --chown=node:node docker/healthcheck.sh /usr/local/bin/healthcheck.sh
RUN chmod 755 /usr/local/bin/entrypoint.sh /usr/local/bin/healthcheck.sh

RUN mkdir -p /home/node/.openclaw /home/node/.openclaw/agents /home/node/.openclaw/workspace \
             /home/node/.openclaw/logs /app/data /app/config && \
    chown -R node:node /home/node/.openclaw /app/data /app/config

RUN ln -sf /opt/openclaw/openclaw.mjs /usr/local/bin/openclaw && \
    chmod 755 /opt/openclaw/openclaw.mjs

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

**Step 3: 验证 Dockerfile 语法**

```bash
docker build --check -f /usrdata/faq-v2/Dockerfile.v2 /usrdata/faq-v2 2>&1 | head
# 期望：无 syntax error
```

---

### Task 2.2: 验证关键资源文件就位

**Files:**
- Verify: `build/openclaw-tgz/openclaw-2026.6.5.tgz`
- Verify: `package.json`
- Verify: `src/server.js`
- Verify: `public/index.html`

**Step 1: 检查构建上下文**

```bash
cd /usrdata/faq-v2
test -f build/openclaw-tgz/openclaw-2026.6.5.tgz && echo "openclaw.tgz OK"
test -f package.json && echo "package.json OK"
test -f src/server.js && echo "server.js OK"
test -f public/index.html && echo "index.html OK"
# 期望：全部 OK
```

**Step 2: 准备 docker 目录**

```bash
mkdir -p /usrdata/faq-v2/docker
```

**Step 3: 提交（待所有文件就位后）**

```bash
# 暂不 commit，docker/entrypoint.sh 和 healthcheck.sh 在 Task 3 编写
```

---

## 阶段 3：编写启动与健康检查脚本

### Task 3.1: 编写 docker/entrypoint.sh

**Files:**
- Create: `/usrdata/faq-v2/docker/entrypoint.sh`

**Step 1: 写启动脚本**

完整内容：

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
    if [ -f /opt/openclaw/docs/openclaw.json.template ]; then
        cp /opt/openclaw/docs/openclaw.json.template /home/node/.openclaw/openclaw.json
    else
        echo '{"agents":{"defaults":{},"list":[]}}' > /home/node/.openclaw/openclaw.json
    fi
    chown node:node /home/node/.openclaw/openclaw.json
fi

# 2. 检查 faq-analysis-v2 agent 是否已注册（幂等）
if openclaw agents list 2>/dev/null | grep -q faq-analysis-v2; then
    echo "[entrypoint] faq-analysis-v2 agent 已存在"
else
    echo "[entrypoint] 注册 faq-analysis-v2 agent" | tee -a "$LOG_DIR/init.log"
    openclaw agents add faq-analysis-v2 \
        --workspace /home/node/.openclaw/workspace \
        --model volcengine-agent-plan/minimax-m3 2>&1 | tee -a "$LOG_DIR/init.log" || \
        echo "[entrypoint] WARN: agents add 失败（可能已通过 openclaw.json 注册）"
fi

# 3. 启动 OpenClaw Gateway（后台）
echo "[entrypoint] 启动 OpenClaw Gateway (port 18789)" | tee -a "$LOG_DIR/init.log"
nohup node /opt/openclaw/openclaw.mjs gateway \
    --bind 127.0.0.1 \
    --port 18789 \
    >> "$LOG_DIR/gateway.log" 2>&1 &
GATEWAY_PID=$!
echo "[entrypoint] OpenClaw Gateway PID: $GATEWAY_PID" | tee -a "$LOG_DIR/init.log"

# 4. 等待 Gateway 就绪
for i in {1..30}; do
    if curl -sf http://127.0.0.1:18789/healthz > /dev/null 2>&1; then
        echo "[entrypoint] OpenClaw Gateway 健康 (耗时 ${i}s)" | tee -a "$LOG_DIR/init.log"
        break
    fi
    sleep 1
done

if ! curl -sf http://127.0.0.1:18789/healthz > /dev/null 2>&1; then
    echo "[entrypoint] FATAL: OpenClaw Gateway 30s 内未就绪" | tee -a "$LOG_DIR/init.log"
    cat "$LOG_DIR/gateway.log" | tail -30
    exit 1
fi

# 5. 启动 FAQ-V2 Web 服务（前台）
echo "[entrypoint] 启动 FAQ-V2 Web 服务 (port 33991)" | tee -a "$LOG_DIR/init.log"
cd /app
exec node src/server.js
```

**Step 2: 设置可执行权限**

```bash
chmod +x /usrdata/faq-v2/docker/entrypoint.sh
```

**Step 3: 语法检查**

```bash
bash -n /usrdata/faq-v2/docker/entrypoint.sh && echo "OK"
# 期望：OK
```

---

### Task 3.2: 编写 docker/healthcheck.sh

**Files:**
- Create: `/usrdata/faq-v2/docker/healthcheck.sh`

**Step 1: 写健康检查脚本**

完整内容：

```bash
#!/bin/bash
# ============================================
# FAQ-V2 健康检查（三端点）
# ============================================

set -e

# 检查 1：OpenClaw Gateway
if ! curl -sf --max-time 3 http://127.0.0.1:18789/healthz > /dev/null; then
    echo "[healthcheck] FAIL: OpenClaw Gateway 不健康" >&2
    exit 1
fi

# 检查 2：FAQ-V2 Web（端口监听）
if ! ss -tln 2>/dev/null | grep -q ':33991 '; then
    echo "[healthcheck] FAIL: FAQ-V2 Web 端口未监听" >&2
    exit 1
fi

# 检查 3：openclaw CLI 可用
if ! openclaw agents list > /dev/null 2>&1; then
    echo "[healthcheck] FAIL: openclaw CLI 不可用" >&2
    exit 1
fi

echo "[healthcheck] OK"
exit 0
```

**Step 2: 设置可执行权限**

```bash
chmod +x /usrdata/faq-v2/docker/healthcheck.sh
```

**Step 3: 语法检查**

```bash
bash -n /usrdata/faq-v2/docker/healthcheck.sh && echo "OK"
```

---

## 阶段 4：编写 docker-compose.v2.yml

### Task 4.1: 创建 docker-compose 配置

**Files:**
- Create/Modify: `/usrdata/faq-v2/docker-compose.v2.yml`

**Step 1: 备份现有配置**

```bash
cp /usrdata/faq-v2/docker-compose.v2.yml /usrdata/faq-v2/docker-compose.v2.yml.bak.$(date +%Y%m%d)
```

**Step 2: 写新的 docker-compose.v2.yml**

完整内容：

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
      - CHOWN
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

**Step 3: 验证 compose 配置语法**

```bash
docker compose -f /usrdata/faq-v2/docker-compose.v2.yml config > /tmp/compose-validate.yml 2>&1
# 期望：无错误
test $? -eq 0 && echo "docker-compose.v2.yml syntax OK"
```

---

### Task 4.2: 验证端口与卷规划

**Step 1: 检查无宿主机 /root/.openclaw 挂载**

```bash
grep -E "^\s*-\s*/root/\.openclaw" /usrdata/faq-v2/docker-compose.v2.yml && echo "WARN: 含宿主机挂载" || echo "OK: 无宿主机 /root/.openclaw 挂载"
# 期望：OK
```

**Step 2: 检查端口配置正确**

```bash
grep "127.0.0.1:33991:33991" /usrdata/faq-v2/docker-compose.v2.yml && echo "33991 阶段 1 OK"
grep "127.0.0.1:38789:18789" /usrdata/faq-v2/docker-compose.v2.yml && echo "38789 OK"
```

**Step 3: 检查数据卷挂载**

```bash
grep "openclaw-data:/home/node/.openclaw" /usrdata/faq-v2/docker-compose.v2.yml && echo "openclaw data OK"
grep "/usrdata/faq-v2/data/tasks:/app/data/tasks" /usrdata/faq-v2/docker-compose.v2.yml && echo "tasks OK"
```

---

## 阶段 5：环境变量配置

### Task 5.1: 创建 .env.v2 文件

**Files:**
- Create: `/usrdata/faq-v2/.env.v2`

**Step 1: 写环境变量文件**

```bash
# ============================================
# FAQ-V2 环境变量
# ============================================

# FAQ-V2 API Key（业务接口鉴权）
FAQ_V2_API_KEY=faq-v2-2026-secure-key

# OpenClaw Gateway Token（与 /usrdata/openclaw-docker/.env 保持一致）
OPENCLAW_GATEWAY_TOKEN=b9ed8b5f915e9fb2bb9239ef721f40a140ef98bbba048e6d4cae0a0d92dce6cd

# Tavily API Key（OpenClaw 内嵌工具可能用到）
TAVILY_API_KEY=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
```

**Step 2: 设置权限（仅 root 可读）**

```bash
chmod 600 /usrdata/faq-v2/.env.v2
```

**Step 3: 验证 docker compose 可加载**

```bash
docker compose -f /usrdata/faq-v2/docker-compose.v2.yml --env-file /usrdata/faq-v2/.env.v2 config > /dev/null && echo "ENV OK"
```

---

## 阶段 6：后端代码改造

### Task 6.1: 在 openclawRunner.js 中封装 openclawExec helper

**Files:**
- Modify: `/Users/frankyang-mp2/Desktop/work/dev_proj/faq-analysis-platform/faq-analysis-platform/src/services/openclawRunner.js`

**Step 1: 在文件顶部新增 helper 函数**

定位到 `openclawRunner.js` 的 `nudgeAgent` 函数（约第 66 行），在它**之前**插入：

```javascript
// 统一封装：所有 openclaw 调用
function openclawExec(args, options = {}) {
  return execFileAsync('openclaw', args, {
    encoding: 'utf-8',
    timeout: options.timeout || 60000,
    maxBuffer: 50 * 1024 * 1024,  // 50MB
    ...options
  });
}
```

**Step 2: 修改 nudgeAgent 使用 helper**

将 `nudgeAgent` 函数中的：
```javascript
await execFileAsync('openclaw', args, { ... });
```

改为：
```javascript
await openclawExec(args, { timeout: 180000 });
```

**Step 3: 修改 buildCommand + runAnalysis 中的调用**

定位到 `runAnalysis` 函数（约第 210 行），将：
```javascript
const result = await execFileAsync(cmd, args, { ... });
```

改为：
```javascript
const result = cmd === 'openclaw'
  ? await openclawExec(args, { timeout: 0 })
  : await execFileAsync(cmd, args, { ... });
```

**Step 4: 提交**

```bash
git add src/services/openclawRunner.js
git commit -m "refactor(openclaw): add openclawExec helper for unified CLI invocation"
```

---

### Task 6.2: 在 tasks.js 中使用 openclawExec

**Files:**
- Modify: `/Users/frankyang-mp2/Desktop/work/dev_proj/faq-analysis-platform/faq-analysis-platform/src/routes/tasks.js`

**Step 1: 定位 agent-info API**

找到 `agent-info` 路由（约第 113-141 行 / 188-228 行，取决于哪个版本）。

**Step 2: 将直接调用 openclaw 改为 helper**

将：
```javascript
const { stdout } = await execFileAsync('openclaw', [...], { ... });
```

改为：
```javascript
const { stdout } = await openclawExec([...], { ... });
```

**Step 3: 在文件顶部 require openclawExec**

```javascript
const { openclawExec } = require('../services/openclawRunner');
```

**Step 4: 验证语法**

```bash
cd /Users/frankyang-mp2/Desktop/work/dev_proj/faq-analysis-platform/faq-analysis-platform
node -c src/routes/tasks.js && echo "tasks.js syntax OK"
```

**Step 5: 提交**

```bash
git add src/routes/tasks.js
git commit -m "refactor(tasks): use openclawExec helper in agent-info API"
```

---

## 阶段 7：构建镜像

### Task 7.1: 同步代码到服务器并构建

**Files:**
- 操作: 远程构建

**Step 1: 同步本地代码到服务器（使用 rsync）**

```bash
rsync -av --exclude='node_modules' --exclude='.git' \
  /Users/frankyang-mp2/Desktop/work/dev_proj/faq-analysis-platform/faq-analysis-platform/ \
  root@115.191.54.21:/usrdata/faq-v2/
```

**Step 2: 在服务器上构建镜像**

```bash
ssh root@115.191.54.21
cd /usrdata/faq-v2
docker build -f Dockerfile.v2 \
  --build-arg NODE_IMAGE_REGISTRY=docker.m.daocloud.io/library/ \
  -t faq-v2-openclaw:2026.06.12 \
  . 2>&1 | tee /tmp/build.log
```

**Step 3: 验证镜像生成**

```bash
docker images | grep faq-v2-openclaw
# 期望：faq-v2-openclaw  2026.06.12  <image_id>  ~500MB
```

**Step 4: 多标签备份**

```bash
docker tag faq-v2-openclaw:2026.06.12 faq-v2-openclaw:latest
docker tag faq-v2-openclaw:2026.06.12 faq-v2-openclaw:stable
```

---

### Task 7.2: 验证镜像基本可用性

**Step 1: 测试 openclaw 命令**

```bash
docker run --rm faq-v2-openclaw:2026.06.12 openclaw --version
# 期望：2026.6.5
```

**Step 2: 测试 FAQ-V2 健康检查**

```bash
docker run --rm faq-v2-openclaw:2026.06.12 /usr/local/bin/healthcheck.sh
# 期望：FAIL（容器内未启动 Gateway 是正常的，仅验证脚本可执行）
```

**Step 3: 镜像体积检查**

```bash
docker images faq-v2-openclaw:2026.06.12 --format "{{.Size}}"
# 期望：< 800MB
```

---

## 阶段 8：部署（阶段 1）

### Task 8.1: 停止旧容器

**Step 1: 检查旧容器状态**

```bash
ssh root@115.191.54.21 "docker ps -a | grep FAQ-V2"
```

**Step 2: 停止并删除旧容器**

```bash
ssh root@115.191.54.21 "
docker stop FAQ-V2 || true
docker rm FAQ-V2 || true
"
```

**Step 3: 验证旧容器已删除**

```bash
ssh root@115.191.54.21 "docker ps -a | grep FAQ-V2" || echo "已删除"
# 期望：已删除
```

---

### Task 8.2: 启动新容器

**Step 1: 启动**

```bash
ssh root@115.191.54.21
cd /usrdata/faq-v2
docker compose -f docker-compose.v2.yml up -d
```

**Step 2: 查看启动日志**

```bash
ssh root@115.191.54.21 "docker logs FAQ-V2 --tail 50"
# 期望：看到 [entrypoint] 启动、Gateway 健康、FAQ-V2 启动
```

---

### Task 8.3: 等待容器健康

**Step 1: 循环检查健康状态**

```bash
ssh root@115.191.54.21 '
for i in {1..60}; do
    if docker inspect --format="{{.State.Health.Status}}" FAQ-V2 2>/dev/null | grep -q healthy; then
        echo "健康 (${i}s)"
        exit 0
    fi
    echo "等待健康 (${i}s)..."
    sleep 2
done
echo "60s 内未健康"
exit 1
'
```

**Step 2: 查看详细健康检查输出**

```bash
ssh root@115.191.54.21 "docker inspect --format='{{json .State.Health}}' FAQ-V2 | jq"
```

---

### Task 8.4: 验证端口监听

**Step 1: 验证 33991 端口**

```bash
ssh root@115.191.54.21 "ss -tln | grep 33991"
# 期望：127.0.0.1:33991  （阶段 1：仅本机）
```

**Step 2: 验证 38789 端口**

```bash
ssh root@115.191.54.21 "ss -tln | grep 38789"
# 期望：127.0.0.1:38789  （永久仅本机）
```

**Step 3: 验证公网不可达**

```bash
curl -sf --max-time 3 http://115.191.54.21:33991/api/health
# 期望：连接失败
curl -sf --max-time 3 http://115.191.54.21:38789/healthz
# 期望：连接失败
```

---

## 阶段 9：SSH 隧道连通性验证

### Task 9.1: 建立 SSH 隧道（一体化配置）

**Step 1: 编辑本地 ~/.ssh/config**

在 `~/.ssh/config` 中添加：
```
Host faq-v2-server
  HostName 115.191.54.21
  User root
  LocalForward 33991 127.0.0.1:33991
  LocalForward 38789 127.0.0.1:38789
```

**Step 2: 后台建立隧道**

```bash
ssh -fN faq-v2-server
# 等待 2 秒
sleep 2
```

**Step 3: 验证隧道已建立**

```bash
lsof -i :33991 -i :38789
# 期望：看到 ssh 进程
```

---

### Task 9.2: 验证 33991 业务接口

**Step 1: 测试 agent 列表 API**

```bash
curl -sf -H "X-API-Key: faq-v2-2026-secure-key" \
  http://127.0.0.1:33991/api/settings/agents | jq
# 期望：返回 agent 列表（含 faq-analysis-v2）
```

**Step 2: 测试任务列表 API**

```bash
curl -sf -H "X-API-Key: faq-v2-2026-secure-key" \
  http://127.0.0.1:33991/api/tasks | jq '.tasks | length'
# 期望：返回任务数量
```

---

### Task 9.3: 验证 38789 OpenClaw WebUI

**Step 1: 测试 healthz**

```bash
curl -sf http://127.0.0.1:38789/healthz
# 期望：{"status":"ok"} 或类似
```

**Step 2: 浏览器访问（手动验证）**

打开 `http://127.0.0.1:38789`，输入 Gateway Token（从 `/usrdata/faq-v2/.env.v2` 获取 `OPENCLAW_GATEWAY_TOKEN`）。

**Step 3: 验证 faq-analysis-v2 agent 可见**

WebUI 中应能看到：
- main agent
- feishu-* agent
- faq-analysis-v2 agent（关键）

---

### Task 9.4: 验证公网安全策略

**Step 1: 33991 公网不可达**

```bash
curl -sf --max-time 3 http://115.191.54.21:33991/api/health
# 期望：Connection refused
```

**Step 2: 38789 公网不可达**

```bash
curl -sf --max-time 3 http://115.191.54.21:38789/healthz
# 期望：Connection refused
```

---

## 阶段 10：端到端测试

### Task 10.1: 触发新分析任务

**Step 1: 上传测试文档（手动）**

通过前端上传一个 FAQ 文档（使用之前测试过的样本）。

**Step 2: 触发分析（手动）**

在前端选择 faq-analysis-v2 agent，点击"开始分析"。

**Step 3: 记录任务 ID**

从 URL 或 API 获取 taskId，例：`task-20260612-005`。

---

### Task 10.2: 验证 session 存储路径

**Step 1: 等待 30s**

```bash
sleep 30
```

**Step 2: 列出 sessions**

```bash
ssh root@115.191.54.21 'docker exec FAQ-V2 openclaw sessions list --all-agents --json' | jq '.sessions | length'
# 期望：>= 1
```

**Step 3: 验证 session 路径**

```bash
ssh root@115.191.54.21 "ls /usrdata/faq-v2/openclaw-data/agents/faq-analysis-v2/agent/sessions/ 2>/dev/null || ls /usrdata/faq-v2/openclaw-data/agents/main/sessions/ 2>/dev/null"
# 期望：能找到 sessions.json
```

---

### Task 10.3: 验证 agent-info API

**Step 1: 调用 API**

```bash
TASK_ID="task-20260612-005"  # 替换为实际 ID
curl -sf -H "X-API-Key: faq-v2-2026-secure-key" \
  "http://127.0.0.1:33991/api/tasks/${TASK_ID}/agent-info" | jq
```

**Step 2: 验证返回字段**

期望包含：
- `agentId: "faq-analysis-v2"`
- `status: "analyzing"`
- `matchedSession: { ... }`（非空）

---

### Task 10.4: 验证 nudge 功能

**Step 1: 发送催促**

```bash
TASK_ID="task-20260612-005"
curl -sf -X POST -H "Content-Type: application/json" \
  -H "X-API-Key: faq-v2-2026-secure-key" \
  -d '{"message":"请立即输出最终报告"}' \
  "http://127.0.0.1:33991/api/tasks/${TASK_ID}/nudge" | jq
# 期望：{"success":true,"message":"催促消息已发送"}
```

**Step 2: 验证后端日志**

```bash
ssh root@115.191.54.21 "docker logs FAQ-V2 --tail 30 | grep -i nudge"
# 期望：看到 "催促消息已发送" 或类似
```

---

### Task 10.5: 验证任务完成路径

**Step 1: 等待任务完成（最长 30 分钟）**

通过前端观察状态变化，或：
```bash
TASK_ID="task-20260612-005"
while true; do
    STATUS=$(curl -sf -H "X-API-Key: faq-v2-2026-secure-key" \
      "http://127.0.0.1:33991/api/tasks/${TASK_ID}" | jq -r '.status')
    echo "$(date): $STATUS"
    if [ "$STATUS" = "completed" ]; then
        break
    fi
    sleep 30
done
```

**Step 2: 验证输出文件**

```bash
ssh root@115.191.54.21 "ls /usrdata/faq-v2/data/tasks/${TASK_ID}/output/"
# 期望：analysis-report.md、revised-faq.md、score-summary.json
```

---

## 阶段 11：隔离性测试

### Task 11.1: 宿主机 openclaw 配置修改不影响容器

**Step 1: 在宿主机修改 openclaw.json**

```bash
ssh root@115.191.54.21 "echo '// test-isolation' >> /root/.openclaw/openclaw.json"
```

**Step 2: 验证容器内无变化**

```bash
ssh root@115.191.54.21 "docker exec FAQ-V2 cat /home/node/.openclaw/openclaw.json | tail -1"
# 期望：不含 "// test-isolation" 注释行
```

**Step 3: 还原修改**

```bash
ssh root@115.191.54.21 "head -n -1 /root/.openclaw/openclaw.json > /tmp/oc.json && mv /tmp/oc.json /root/.openclaw/openclaw.json"
```

---

### Task 11.2: 容器重启不影响宿主机 sessions

**Step 1: 重启容器**

```bash
ssh root@115.191.54.21 "docker restart FAQ-V2"
```

**Step 2: 等待健康**

```bash
ssh root@115.191.54.21 '
for i in {1..30}; do
    if docker inspect --format="{{.State.Health.Status}}" FAQ-V2 2>/dev/null | grep -q healthy; then
        echo "健康 (${i}s)"
        break
    fi
    sleep 2
done
'
```

**Step 3: 验证宿主机 sessions 未被污染**

```bash
ssh root@115.191.54.21 "ls /root/.openclaw/agents/main/sessions/ 2>/dev/null | wc -l"
# 期望：与重启前一致
```

---

### Task 11.3: 宿主机 sessions 不含容器内任务

**Step 1: 列出宿主机 sessions**

```bash
ssh root@115.191.54.21 "openclaw sessions list --json 2>/dev/null | jq '.sessions[].key' 2>/dev/null" | head -20
```

**Step 2: 验证不含 faq: 任务 session**

```bash
ssh root@115.191.54.21 "openclaw sessions list --json 2>/dev/null | grep -c 'faq:task-'"
# 期望：0（容器内的任务 session 不应出现在宿主机）
```

---

## 阶段 12：性能测试

### Task 12.1: 启动时间

**Step 1: 记录启动耗时**

```bash
ssh root@115.191.54.21 '
START=$(date +%s)
docker restart FAQ-V2
for i in {1..90}; do
    if docker inspect --format="{{.State.Health.Status}}" FAQ-V2 2>/dev/null | grep -q healthy; then
        END=$(date +%s)
        echo "启动耗时: $((END - START))s"
        break
    fi
    sleep 1
done
'
# 期望：< 60s
```

---

### Task 12.2: 内存占用

**Step 1: 查看内存**

```bash
ssh root@115.191.54.21 "docker stats FAQ-V2 --no-stream --format '{{.MemUsage}}'"
# 期望：< 1.5GB（idle 状态）
```

---

### Task 12.3: 并发任务测试

**Step 1: 同时触发 3 个任务（手动）**

在前端连续触发 3 个不同文档的分析任务。

**Step 2: 等待 1 分钟**

```bash
sleep 60
```

**Step 3: 查看 3 个任务状态**

```bash
ssh root@115.191.54.21 "docker exec FAQ-V2 openclaw sessions list --all-agents --json" | jq '.sessions | length'
# 期望：>= 3
```

**Step 4: 查看内存**

```bash
ssh root@115.191.54.21 "docker stats FAQ-V2 --no-stream --format '{{.MemUsage}}'"
# 期望：< 2GB（limit 内）
```

---

### Task 12.4: Session 查询延迟

**Step 1: 多次测量**

```bash
for i in {1..5}; do
    ssh root@115.191.54.21 "time docker exec FAQ-V2 openclaw sessions list --all-agents --json > /dev/null" 2>&1 | grep real
done
# 期望：每次 < 200ms
```

---

## 阶段 13：阶段 1 → 阶段 2 切换（可选，用户手动执行）

> 这一阶段是可选的，建议在阶段 1 调试 1-2 周确认稳定后再执行。

### Task 13.1: 完成阶段 1 验证

**Step 1: 检查所有验证项**

```markdown
- [ ] FAQ-V2 容器健康（持续 7 天）
- [ ] 任务触发 → 完整流程跑通（≥ 5 次）
- [ ] agent-info API 准确返回（≥ 10 次调用）
- [ ] nudge 功能正常（≥ 3 次）
- [ ] OpenClaw WebUI 通过 38789 SSH 隧道访问正常
- [ ] 性能测试通过
- [ ] 隔离性测试通过
```

---

### Task 13.2: 备份当前配置

```bash
ssh root@115.191.54.21
cd /usrdata/faq-v2
cp docker-compose.v2.yml docker-compose.v2.yml.bak.stage1-$(date +%Y%m%d)
```

---

### Task 13.3: 修改 docker-compose.v2.yml

```bash
ssh root@115.191.54.21
vim /usrdata/faq-v2/docker-compose.v2.yml
```

将 ports 段从：
```yaml
ports:
  - "127.0.0.1:33991:33991"   # 阶段 1
  # - "33991:33991"           # 阶段 2
  - "127.0.0.1:38789:18789"
```

改为：
```yaml
ports:
  # - "127.0.0.1:33991:33991"   # 阶段 1
  - "33991:33991"               # 阶段 2
  - "127.0.0.1:38789:18789"
```

---

### Task 13.4: 应用新配置

```bash
cd /usrdata/faq-v2
docker compose -f docker-compose.v2.yml up -d
```

---

### Task 13.5: 验证切换结果

**Step 1: 验证宿主机监听**

```bash
ssh root@115.191.54.21 "ss -tln | grep 33991"
# 期望：0.0.0.0:33991
```

**Step 2: 验证公网可达**

```bash
curl -sf --max-time 5 -H "X-API-Key: faq-v2-2026-secure-key" \
  http://115.191.54.21:33991/api/settings/agents | jq
# 期望：返回 agent 列表
```

**Step 3: 通知相关方**

通过邮件/IM 通知业务方新的访问 URL。

---

## 附录 A：风险检查清单

实施前请确认：

```markdown
- [ ] 已阅读方案文档 v1.2
- [ ] 已备份现有部署
- [ ] 已确认 OpenClaw tarball 版本为 2026.6.5
- [ ] 已确认宿主机 115.191.54.21 可 SSH 访问
- [ ] 已确认当前 FAQ-V2 没有正在运行的重要任务
- [ ] 已准备好阶段 1 调试验证清单
- [ ] 已通知相关方（停机维护窗口）
```

## 附录 B：执行模式选择

本计划完成后，有两种执行模式：

**模式 1：Subagent-Driven（本会话）**
- 每个 Task 派遣独立 subagent 执行
- 任务间有 review checkpoint
- 适合需要严格质量把控的场景

**模式 2：Parallel Session（新会话）**
- 在 worktree 中新开会话
- 使用 executing-plans skill
- 适合批量执行 + 阶段性 review

---

**计划完成日期**：2026-06-12
**预计总耗时**：3-4 小时（不含阶段 1 调试验证期）
**任务总数**：13 阶段 / 50+ 步骤
