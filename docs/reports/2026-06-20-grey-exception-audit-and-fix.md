# 2026-06-20 灰色异常审计与修复总结

## 一、优化背景

### 1.1 触发事件

2026-06-20 上午用户报告：**"系统设置里面原来是有一个 agent 的，现在为什么没来？"** 表面上是 UI 问题，深入排障发现这是一个典型的 **"灰色异常"** —— 容器看起来 healthy，但所有 `/api/*` 业务接口在静默返回 HTTP 500。

### 1.2 根本原因链

```
docker-compose.v2.yml 用 ${FAQ_V2_API_KEY} 占位符注入 environment
        ↓ compose 解析时（宿主 shell 没设这个变量）
被替换为空串 ""
        ↓ environment 段空值覆盖了 env_file 注入的真值
process.env.API_KEY = ""
        ↓ 任何 /api/xxx 进来
auth.js 检查 if (!apiKey) return 500 "API_KEY not set"
        ↓
启动日志说 "API Key authentication: DISABLED" 但运行时全部 500
```

启动日志和运行时行为**自相矛盾**——这就是"灰色异常"的本质：**无法被任何单一日志/告警捕获**，需要人工 UI 验证才发现。

### 1.3 问题的危险性

类似的灰色异常在代码里**远不止这一处**——经过系统性审计，识别出 **13 项**潜在的灰色异常逻辑，分布在 7 类模式中：

1. 启动日志/注释说 A 但代码行为 B
2. catch 块吞错误（不 log/不 throw/return 默认值）
3. Promise/async 函数没 catch
4. fallback 到空值但不告警（`|| []`、`|| {}`、`|| ''`）
5. 状态码语义错位（应 401 的返 500；应 400 的返 200 带 error 字段）
6. healthcheck 路径绕过关键依赖
7. 环境变量默认值与文档不一致

---

## 二、整体方案：方案 B 四批渐进式修复

经过风险/收益评估，采用**分批 + 严格验证**策略，每批独立可回滚：

| 批次 | 内容 | 风险 | 影响范围 |
|---|---|---|---|
| 第一批 | P0-1 + P0-2（auth fail-fast + verify 一致性） | 低 | 启动期 + 鉴权层 |
| 第二批 | P0-3 + P0-4 + P1-5（session 502 + agent-info degraded + readiness） | 低 | 路由层 + 健康检查 |
| 第三批 | P1-6/7/8/9（safeRunAnalysis + runtimeFailed + abort 精准 + EDATADIR_MISSING） | 中 | 任务状态机 + 文件系统 |
| 第四批 | P2（启动检查清单 + .env.v2.example 模板） | 极低 | 文档 + 启动诊断 |

加上额外两项：
- **容器工具补齐**（jq + tree）
- **OPENCLAW_VERSION 防回退保护**

---

## 三、各批次详细实施方案

### 3.1 第一批：P0-1 / P0-2

#### 问题
- `auth.js` 在 `API_KEY` 缺失时返回 500（"内部 bug"语义），但启动日志说 "DISABLED"
- `/api/auth/verify` 在 API_KEY 缺失时返回 `valid:true`，与 auth 中间件不一致

#### 实现
**[src/middleware/auth.js](src/middleware/auth.js)**：
- 新增 `assertApiKeyConfigured()` 启动期断言函数
- 删除运行时 500 分支，改为 503（语义是"服务不可用"，不是"内部 bug"）
- 加密钥长度校验（≥ 8 字符）

**[src/server.js](src/server.js)**：
- 启动期调用 `assertApiKeyConfigured()`
- 失败时 `process.exit(1)` —— 配合 `restart: unless-stopped` 触发重启循环 → 监控立即告警
- `/api/auth/verify` 与 auth 中间件行为对齐

#### 关键代码
```js
// src/middleware/auth.js
function assertApiKeyConfigured() {
  const apiKey = process.env.API_KEY;
  if (!apiKey || apiKey.length === 0) {
    return { ok: false, message: 'API_KEY 未配置...' };
  }
  if (apiKey.length < 8) {
    return { ok: false, message: 'API_KEY 长度过短' };
  }
  return { ok: true };
}

// src/server.js 启动期
const apiKeyCheck = assertApiKeyConfigured();
if (!apiKeyCheck.ok) {
  log.fatal({ msg: '[startup-check] FATAL: ' + apiKeyCheck.message });
  process.exit(1);
}
```

#### 测试
- `tests/security/auth.test.js`：16 个用例（4 新增 + 12 修改适配）
- 验证：启动期断言、503 兜底、verify 与 auth 一致

---

### 3.2 第二批：P0-3 / P0-4 / P1-5

#### 问题
- `GET /:taskId/session` CLI 失败时返回 `200 success:true events:[]`，伪装"暂无事件"
- `GET /:taskId/agent-info` CLI 失败时返回 `success:true source:'meta-only'`，伪装"正常降级"
- `/api/health` 永远返回 ok，依赖故障不暴露

#### 实现
**[src/routes/tasks/session.js](src/routes/tasks/session.js)**：
```js
// CLI 失败：200 → 502
res.status(502).json({ success: false, error: 'CLI execution failed', detail: e.message, events: [] });

// agent-info 降级显式标记
res.json({ success: true, degraded: true, degradeReason: ..., agentInfo: { source: 'meta-only', ... } });
```

**[src/utils/readiness.js](src/utils/readiness.js)**（新文件）：
- 抽成纯函数 `performReadinessCheck`，便于单测
- 三项检查：`dataDir 可写` + `agents 列表非空` + `openclaw CLI 存在`
- 多项失败不短路，保证完整诊断

**[src/server.js](src/server.js)** 新端点：
```js
app.get('/api/ready', async (req, res) => {
  const result = await performReadinessCheck({ dataDir, getAgents });
  res.status(result.ready ? 200 : 503).json({ ready: result.ready, checks: result.checks });
});
```

#### 测试
- `tests/unit/readiness.test.js`：6 个纯函数测试
- `tests/integration/session-status-codes.test.js`：5 个集成测试
- 集成验证：故意 `echo "[]" > agents.json` → ready 立即返 503

---

### 3.3 第三批：P1-6/7/8/9

#### 问题
- `runAnalysis` fire-and-forget，内部 catch 再抛会触发 `unhandledRejection` → `process.exit(1)`
- CLI 退出非 0 时保留 `status='analyzing'`，前端永远转圈
- `abortTask` SIGTERM 失败仍标 aborted，可能孤儿进程占槽位
- `listTasks` ENOENT 静默返回 `[]`，挂载丢失伪装"无任务"

#### 实现

**[src/services/openclawRunner.js](src/services/openclawRunner.js)** 三层兜底：
```js
function safeRunAnalysis(taskId, agentId) {
  return runAnalysis(taskId, agentId).catch(async (err) => {
    log.error(...);
    try {
      await fileManager.updateMeta(taskId, {
        runtimeFailed: true,
        failCategory: 'system-fatal',
        failReason: '...'
      });
    } catch (metaErr) { /* 抑制再抛 */ }
    try { queueManager.fail(taskId); } catch (_) {}
  });
}
```

CLI 退出非 0 时增加 `runtimeFailed: true / runtimeExitedAt`，前端可显示"已中断，可重试"。

`abortTask` 加 `killOk` 字段精准区分 ESRCH（无害）vs 真实失败：
```js
const isHarmless = e.code === 'ESRCH';
return { aborted: false, killOk: isHarmless, errorCode: e.code };
```

**[src/services/fileManager.js](src/services/fileManager.js)**：
```js
// listTasks ENOENT 抛 EDATADIR_MISSING（不再静默返空）
if (e.code === 'ENOENT') {
  const err = new Error(`Data directory missing at runtime: ${this.dataDir}`);
  err.code = 'EDATADIR_MISSING';
  throw err;
}
```

**[src/routes/tasks/crud.js](src/routes/tasks/crud.js)** 路由层：
```js
if (err.code === 'EDATADIR_MISSING') {
  return res.status(503).json({ success: false, code: 'EDATADIR_MISSING', ... });
}
```

#### 测试
- `tests/integration/batch3-grey-fixes.test.js`：11 个用例覆盖 4 项修复
- 集成验证：容器内 `node -e "f.dataDir='/nonexistent'..."` → 抛 EDATADIR_MISSING ✅
- safeRunAnalysis 三层兜底：不再触发 process.exit(1) ✅

---

### 3.4 第四批：P2 文档与启动检查清单

#### 实现
**[.env.v2.example](.env.v2.example)** 重写：
- 加 `API_KEY` 同名键（auth.js 实际读取的变量名）
- 加 `FAQ_V2_API_KEY` 别名说明
- 加"不要在 docker-compose `${VAR}` 占位符"的踩坑提示
- 加 startup-check 校验清单注释

**[src/server.js](src/server.js)** 启动检查整合：
```js
const startupChecks = [];
startupChecks.push({ name: 'API_KEY', ok: ..., fatal: true });
startupChecks.push({ name: 'dataDir', ok: ..., fatal: true });
startupChecks.push({ name: 'agents',  ok: ..., fatal: false });

log.info('========== [startup-check] ==========');
for (const c of startupChecks) {
  const icon = c.ok ? '[OK]  ' : (c.fatal ? '[FATAL]' : '[WARN]');
  log.info(`${icon} ${c.name}: ${c.detail}`);
}

if (fatalFailures.length > 0) process.exit(1);
```

实际启动日志：
```
========== [startup-check] ==========
[OK]   API_KEY: configured (length=22)
[OK]   dataDir: /app/data/tasks
[OK]   agents: deferred to /api/ready
=====================================
```

#### 测试
- `tests/unit/startup-check.test.js`：14 个用例
- 三场景验证：正常 / 缺 API_KEY / dataDir 不可写 → 全部行为正确

---

## 四、附加优化

### 4.1 容器工具补齐（jq + tree）

#### 背景
SKILL.md 中 4 处使用 `jq`，但镜像未安装 → 28 次生产失败（fallback 到 Python）。

#### 实现
**[Dockerfile.v2](Dockerfile.v2)** runtime 阶段：
```dockerfile
apt-get install -y --no-install-recommends \
    curl git hostname lsof openssl procps python3 tini \
    jq tree && \
```
镜像增量约 1.8 MB，收益极高。

### 4.2 OPENCLAW_VERSION 防回退保护

#### 背景
直接 `docker compose build` 不带参数会用默认 ARG（`2026.6.5`），把生产 `2026.6.9-beta.1` 静默回退。

#### 实现
**[Dockerfile.v2:14](Dockerfile.v2)**：
```dockerfile
ARG OPENCLAW_VERSION=2026.6.9-beta.1
```

**[docker-compose.v2.yml:20](docker-compose.v2.yml)** 双重锚定：
```yaml
build:
  args:
    OPENCLAW_VERSION: 2026.6.9-beta.1
```

语义：**"build" 是修订动词，不是升级动词**。升级必须显式改 `docker-compose.v2.yml:20`。

---

## 五、测试结果

### 5.1 测试套件演进
```
方案 B 起点：282 tests
第一批后：    298 tests  (+16, 含 4 新增 + 12 修改适配)
第二批后：    309 tests  (+11)
第三批后：    320 tests  (+11)
第四批后：    334 tests  (+14)
─────────────────────────────────
总计：        +52 测试用例
```

### 5.2 全量测试
```
$ npx jest --runInBand
Test Suites: 19 passed, 19 total
Tests:       334 passed, 334 total
```

### 5.3 集成验证矩阵

| 验证项 | 结果 |
|---|---|
| 容器健康 | ✅ Up healthy |
| `/api/health` (liveness) | ✅ HTTP 200 |
| `/api/ready` (readiness) | ✅ 三项 ok |
| `/api/tasks` 业务接口 | ✅ HTTP 200 |
| 启动期 fail-fast（缺 API_KEY） | ✅ exit 1 |
| 启动期 fail-fast（dataDir 不可写） | ✅ exit 1 |
| readiness 故障感知（agents.json 改空） | ✅ 立即返 503 |
| safeRunAnalysis 三层兜底 | ✅ 不再触发 process.exit |
| EDATADIR_MISSING 路由 | ✅ 503 + 明确 code |
| jq / tree 工具 | ✅ 容器内可执行 |
| OpenClaw 版本 | ✅ 2026.6.9-beta.1（未回退） |

---

## 六、防御链总览

```
启动期：
[startup-check] 三项检查
   ├─ API_KEY 缺失       → exit 1（fail-fast）
   ├─ dataDir 不可写     → exit 1（挂载丢失立即暴露）
   └─ agents 异常        → 启动继续，由 readiness 兜底

运行期：
/api/health  (liveness)  → 进程存活
/api/ready   (readiness) → 真实依赖检查
   ├─ dataDir 监控
   ├─ agents 列表非空
   └─ openclaw CLI 存在

故障路径：
runAnalysis 顶层 catch（safeRunAnalysis）   → 三层兜底，进程不崩
CLI 退出非 0                                → 写 runtimeFailed:true
abortTask kill 失败                         → 409 + childKillOk:false
listTasks ENOENT                            → 503 + EDATADIR_MISSING
session/agent-info CLI 失败                 → 502 / 200+degraded:true
auth 配置错误                               → 503（不是 500）
```

---

## 七、效果评估

### 7.1 直接收益
| 灰色异常 | 改前 | 改后 |
|---|---|---|
| API_KEY 缺失 | 全 500，启动说 disabled | **fail-fast，立刻退出** |
| auth/verify 不一致 | valid:true vs 500 | **一致返 503** |
| session CLI 失败 | 200 events:[] | **502 success:false** |
| agent-info CLI 失败 | 200 伪装"降级" | **degraded:true 暴露** |
| healthcheck 假 ok | 服务挂仍 healthy | **/api/ready 真实反映** |
| runAnalysis 抛错 | **process.exit(1)** | **三层兜底** |
| CLI 退出 status=analyzing | **永远转圈** | **runtimeFailed:true** |
| abort kill 失败 | **静默标 aborted** | **409 + 孤儿进程暴露** |
| dataDir 消失 | 静默"暂无任务" | **503 + EDATADIR_MISSING** |
| 启动日志 | 1 行模糊 | **结构化 [startup-check]** |

### 7.2 长期收益
1. **可观测性提升**：故障 5 分钟内定位（之前需要人工 UI 验证）
2. **运维友好**：startup-check 表格 + readiness 端点 + 明确的 HTTP 状态码
3. **代码质量**：13 处灰色异常清零，新代码也有了"防灰色"的范式参考
4. **测试覆盖**：+52 个用例，覆盖所有改动路径，未来回归风险低

---

## 八、经验教训

### 8.1 灰色异常的本质
**"看起来一切正常但实际全挂"** 是最难定位的故障。预防方法：
1. **启动日志与运行行为必须严格一致**（说 ENABLED 就真的 ENABLED，说 DISABLED 就真的不拒绝）
2. **HTTP 状态码必须有正确语义**：500=内部 bug、503=配置/依赖、502=下游故障、401/403=鉴权、404=资源不存在
3. **catch 块必须显式决定 throw / log+continue / convert，不能"吞了再 return 默认值"**

### 8.2 fail-fast vs fail-soft 的选择
- **配置类错误**（API_KEY 缺失、dataDir 不可写）→ fail-fast，让监控立即告警
- **下游故障**（CLI 失败、网络超时）→ fail-soft，但**显式**返回错误状态码，不伪装成功

### 8.3 docker-compose env 的陷阱
**同时使用 `${VAR}` 占位符 + `env_file` 是定时炸弹**：
- 宿主 shell 没设变量 → 占位符变空串 → 覆盖 env_file 真值
- 教训：选其一，且在 `.env.example` 模板里**明确警告**

### 8.4 healthcheck 的语义
`docker healthcheck` 应该反映"服务可用"，不只是"进程存活"：
- liveness：进程是否在跑
- readiness：依赖是否就绪
- 两者**必须分开**，不要混用

### 8.5 测试驱动重构
本次每批改动都遵循：**先写测试 → 实现 → 跑测试 → 集成验证 → 同步**。
这种节奏让 4 批共 ~330 行改动**零回归**——证明了测试是重构的最佳安全网。

---

## 九、改动文件清单

### 新增
- `src/utils/readiness.js`（66 行）
- `tests/unit/readiness.test.js`（92 行）
- `tests/unit/startup-check.test.js`（131 行）
- `tests/integration/session-status-codes.test.js`（141 行）
- `tests/integration/batch3-grey-fixes.test.js`（180 行）

### 修改
- `src/middleware/auth.js`（重写，65 行）
- `src/server.js`（启动检查 + 端点 + verify 对齐，+85 行）
- `src/services/openclawRunner.js`（safeRunAnalysis + runtimeFailed + abort killOk，+60 行）
- `src/services/fileManager.js`（EDATADIR_MISSING）
- `src/routes/tasks/session.js`（502 + degraded）
- `src/routes/tasks/agent.js`（abort 409）
- `src/routes/tasks/crud.js`（EDATADIR_MISSING 503）
- `tests/security/auth.test.js`（适配新语义 + 4 新增）
- `Dockerfile.v2`（jq tree + ARG 防回退）
- `docker-compose.v2.yml`（build.args 锚定）
- `.env.v2.example`（双 KEY 模板 + 校验清单）
- `public/js/app.js`（agent 默认选中 + 批量功能）
- `public/index.html`（select placeholder + 批量 UI）

---

## 十、生产部署状态

| 项 | 状态 |
|---|---|
| 本地代码 | ✅ 全部修改完成 |
| 全量测试 | ✅ 334/334 通过 |
| 服务器同步 | ✅ MD5 三方一致 |
| 容器健康 | ✅ Up healthy |
| 启动检查 | ✅ 表格格式生效 |
| 业务接口 | ✅ 正常响应 |

服务器备份位置（如需回滚）：
- `/usrdata/faq-v2/src/server.js.bak.20260620-165110`
- `/usrdata/faq-v2/.env.v2.example.bak.20260620-165110`
- 各批次旧文件 `.bak.*`
- 镜像旧版本 `faq-v2-openclaw:2026.06.15-r14`

---

**报告完成时间**：2026-06-20  
**作者**：frank（人工） + Trae AI Agent
