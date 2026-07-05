# FAQ-V2 用户管理模块设计

日期：2026-07-05
状态：待最终审批（security + architect review 已完成；开放问题已全部确认）

---

## 1. 背景与目标

FAQ-V2 当前使用单一全局 `API_KEY`（`x-api-key`）做服务级认证。任何持有该 key 的人都能操作全部任务和配置，无法满足多用户隔离与最小权限的需求。

本设计**移除全局 `API_KEY`，改为单一 `x-user-key` 用户认证**，并增加 admin 用户管理，实现：

- 每个任务归属到具体用户（`ownerUserId`）。
- 普通用户只能看到/操作自己的任务。
- admin 可管理用户，且能看到所有任务。
- 不引入 SQLite/数据库，保持现有的 JSON 文件状态模式；为后续 SQLite 迁移预留锚点。
- 不重建 Docker image，仅通过 volume 挂载生效。

---

## 2. 安全原则

1. **最小权限**：用户 key 只代表个人身份，admin 才有用户管理与全局配置权限。
2. **Secrets 不进日志**：用户 key 明文仅在创建/重置时返回一次，之后永不进入日志或响应。
3. **Defense in depth**：单一 `userKeyAuth` 身份 gate，叠加 HMAC pepper、失败 IP 封禁、审计日志、任务 ownership 校验。
4. **恒定时间比较**：所有 key 比较使用 `crypto.timingSafeEqual`。
5. **文件最小权限**：`users.json`、备份、锁、审计日志均为 `0600`，`config/` 目录 `0700`。
6. **永不信任客户端传 owner**：任务所有权只能由服务端根据已认证用户注入。

---

## 3. 数据模型

### 3.1 用户文件：`config/users.json`

文件权限 `0600`，`.gitignore` 排除，Docker volume 挂载。

```json
{
  "version": 1,
  "users": [
    {
      "id": "usr_<16 hex chars>",
      "name": "admin",
      "role": "admin",
      "keyHash": "<hmac-sha256 hex>",
      "keyHashAlgo": "hmac-sha256-v1",
      "keyIssuedAt": "2026-07-05T00:00:00Z",
      "createdAt": "2026-07-05T00:00:00Z",
      "createdBy": "system",
      "lastLoginAt": null,
      "disabled": false
    }
  ]
}
```

**Hash 策略**：`HMAC-SHA256(key=USER_KEY_PEPPER, message=userKey)` → hex。

- `USER_KEY_PEPPER`：环境变量，启动期 fail-fast 要求存在且 >= 32 字节 base64。
- pepper 不落盘、不进日志。
- 起步即使用 HMAC，无历史 SHA-256 迁移问题。
- 对比时使用 `crypto.timingSafeEqual`。

### 3.2 任务 meta 扩展

`fileManager.createTask(taskId, originalName, faqName, ownerUserId)` 在 `meta.json` 中写入 `ownerUserId`。

- 历史任务无该字段 → 路由层视为 `system` 任务，仅 admin 可见。
- `fileManager` 本身不感知 owner，保持纯文件存储语义。

---

## 4. 认证与中间件（单层 `userKeyAuth`）

### 4.1 中间件顺序（`src/server.js`）

```
cors(whitelist)
express.json
securityHeaders
express.static
rateLimiters（移除 GET skip）
/api/health, /api/ready          免认证
app.use('/api/', userKeyAuth)    用户身份 gate（可选注入，供 requireUser/requireAdmin 后续强制）
app.use('/api/admin', requireAdmin)
routes
```

### 4.2 移除全局 `apiKeyAuth`

- 删除 `src/middleware/auth.js` 中的 `apiKeyAuth` 实现，并移除 `req.query.apiKey` 回退。
- `server.js` 启动期不再检查 `API_KEY` 环境变量；原有 `assertApiKeyConfigured` 一并移除。
- 所有原先受 `apiKeyAuth` 保护的路由统一改由 `userKeyAuth` + `requireUser` / `requireAdmin` 保护。
- SSE stream 路由不再通过 `?apiKey=` 兜底，改由 `?ticket=...` 短期 ticket 方案（见 4.5）。

### 4.3 `userKeyAuth`（`src/middleware/userAuth.js`）

`userKeyAuth` 是服务端唯一认证 gate。

- 读取 `x-user-key` header。
- 调 `userManager.verifyUserKey(userKey)`。
- 命中且 `!disabled` → 注入 `req.user = { id, name, role }`。
- 未提供 userKey → `req.user = null`，不拒绝（供 `requireUser` / `requireAdmin` 后续强制）。
- 失败统一返回 401，不区分「用户不存在」与「key 错误」，防止存在性探测。
- 失败时对 `req.ip` 计数，超过阈值（10 次/15min）返回 429。
- 被禁用用户即使 key 正确也返回 401。

### 4.4 `requireUser` / `requireAdmin`

- `requireUser`：`req.user` 为空则 401。
- `requireAdmin`：`req.user.role !== 'admin'` 则 403。

挂载矩阵：

| 路由 | 中间件链 |
|---|---|
| `/api/upload/*` | userKeyAuth → requireUser |
| `/api/tasks/*` | userKeyAuth → requireUser |
| `/api/trigger/*` | userKeyAuth → requireUser |
| `/api/admin/*` | userKeyAuth → requireAdmin |
| `/api/settings/*` | userKeyAuth → requireAdmin |
| `/api/queue/status` | userKeyAuth → requireAdmin |
| `/api/health`, `/api/ready` | 不挂 userKeyAuth |
| `/api/auth/verify` | userKeyAuth；handler 校验 `x-user-key` 是否有效 |

### 4.5 SSE Ticket 方案（解决 EventSource 无法带 header 的问题）

1. 客户端先 POST `/api/tasks/:taskId/stream-ticket`（带 `x-user-key`），`assertTaskOwner` 校验后返回一次性短期 ticket（JWT，60s 过期）。
2. EventSource 连接 `/api/tasks/:taskId/stream?ticket=<jwt>`。
3. 全局 ticket 解析中间件在 `req.query.ticket` 存在时委托 `ticketAuth`：验签 → 检查 exp → 校验 `ticket.taskId === req.params.taskId` → 注入 `req.user`。
4. ticket 签名密钥由 `USER_KEY_PEPPER` 通过 HKDF 派生（`info='faq-v2-sse-ticket-v1'`），实现域分离；不额外引入 `TICKET_SECRET` 环境变量。
5. ticket 不携带 userKey，access log 不泄露 key；最多 60s 内可读单个 task 的 SSE，无法横向越权。

---

## 5. 任务所有权校验

统一中间件 `assertTaskOwner`（`src/middleware/ownership.js`）：

```js
async function assertTaskOwner(req, res, next) {
  if (req.user.role === 'admin') return next();
  const meta = await fileManager.getMeta(req.params.taskId);
  if (!meta) return res.status(404).json({ error: '任务不存在' });
  if (!meta.ownerUserId) return res.status(403).json({ error: '系统任务，仅管理员可访问' });
  if (meta.ownerUserId !== req.user.id) return res.status(403).json({ error: '无权访问该任务' });
  req.taskMeta = meta;
  next();
}
```

挂载到所有以 `:taskId` 为参数的用户面路由（实现时用 `asyncHandler` 包装或内部 `try/catch` + `next(err)`，避免 Express 4 不自动捕获 async 异常）：

- `/api/tasks/:taskId*`（get / output / delete / nudge / abort / messages / stream-ticket / trajectory）
- `/api/upload/:taskId*`
- `/api/trigger/:taskId*`

**`GET /api/tasks` 列表过滤**：不在 `assertTaskOwner` 链中，handler 内按 `req.user` 过滤：admin 全量；普通用户只看 `ownerUserId === req.user.id` 的任务；`system` 任务对普通用户不可见。

**`GET /api/trigger/:taskId/message` 脱敏**：当前响应会返回含 `HOST_DATA_DIR` 的完整命令。改造为仅返回 redacted preview（`--task-dir <redacted>`）或限制为 admin only。

---

## 6. 用户管理服务（`src/services/userManager.js`）

复刻 `configManager` 的锁/备份/mtime 缓存模式，但做以下安全增强：

- 写文件：`writeFile(tmp, {mode: 0o600})` → `chmod 0600` → `rename`（原子写）。
- 备份文件同样 `chmod 0600`。
- 无 `_syncToOpenclawJson` 对应物。
- `getUsers()` 对 `JSON.parse` 失败做降级：返回上次已知良好缓存并 `log.error`，避免全站 401。

公开 API：

```js
getUserById(id)
getUserByName(name)
verifyUserKey(userKey)          // 失败返回 null，不区分原因
listUsers()                     // 不含 keyHash
createUser({ name, role }, actorId)           // 返回 user + oneTimeKey
updateUser(id, { name, role }, actorId)
deleteUser(id, actorId)         // 硬删除，需前置检查活跃任务
resetUserKey(id, actorId)       // 返回一次性明文 key
disableUser(id, actorId)
enableUser(id, actorId)
```

### 6.1 Admin 自锁与末位 admin 保护

所有写操作在 `acquireLock()` 内：

1. 重读 uncached 数据。
2. 自锁检查：`target.id === actorId` → 400「不能对自己执行此操作」。
3. 末位 admin 检查：删除/降级/禁用 admin 后，剩余 `role === 'admin' && !disabled` 数量 < 1 → 400。
4. 写入、释放锁。

### 6.2 用户删除策略

- **默认软删除**：`POST /api/admin/users/:id/disable` 设 `disabled: true`；被禁用户立即无法认证，历史任务 owner 仍可解析。`POST /api/admin/users/:id/enable` 可恢复。
- **硬删除前置检查**：`DELETE /api/admin/users/:id` 先检查该用户是否有 `status in ['queued', 'analyzing']` 的任务，若有则 409 拒绝。
- **硬删除执行**：将该用户的 completed/failed/aborted 任务 `ownerUserId` 批量改为 `null`（变为 system），再删除用户记录。

### 6.3 输入校验

- `name`：1-32 字符，`/^[a-zA-Z0-9_一-龥-]+$/`。
- `userKey`：>= 16 字符，<= 256 字符。
- `role`：白名单 `'admin' | 'user'`。
- 用户数上限：100。

---

## 7. Admin 路由

新路由 `src/routes/admin/users.js`，挂载在 `/api/admin`。

```
POST   /api/admin/users                    创建用户
GET    /api/admin/users                    列出用户
GET    /api/admin/users/:id                查看用户
PUT    /api/admin/users/:id                更新用户
DELETE /api/admin/users/:id                硬删除用户
POST   /api/admin/users/:id/reset-key      重置 key
POST   /api/admin/users/:id/disable        禁用用户
POST   /api/admin/users/:id/enable         启用用户
POST   /api/admin/tasks/:taskId/claim      认领 system 任务
```

所有路由需 `requireAdmin`。

---

## 8. 审计日志

新建 `src/services/auditLogger.js`，写 JSONL 到 `config/audit.jsonl`（同目录，同样 0600 权限）。

记录 admin 写操作：create / update / delete / disable / enable / reset-key / claim-task。

```json
{"ts":"2026-07-05T...","actor":"usr_xxx","action":"user.reset-key","target":"usr_yyy","ip":"1.2.3.4"}
```

- 不记录 userKey 或 keyHash。
- 使用 `fs.appendFile`（低频操作，Linux/macOS 小写入原子）。
- 按月份自动分片：`audit-2026-07.jsonl`。

---

## 9. 初始化策略

启动期（`server.js` startup-check）新增 fail-fast：

- `USER_KEY_PEPPER` 必须存在且 >= 32 字节 base64，否则 `process.exit(1)`。
- `DEFAULT_ADMIN_USER_KEY` 必须存在且 >= 16 字符，否则 `process.exit(1)`。
- 不再检查 `API_KEY`；原 `assertApiKeyConfigured` 一并移除。

若 `users.json` 不存在或无 admin 用户：

- 使用 `DEFAULT_ADMIN_USER_KEY` 创建 `name=admin, role=admin` 用户。
- 写入 `users.json`（0600）。
- **明文 key 永不打印日志**。
- 日志输出：「admin 用户已初始化，请使用 DEFAULT_ADMIN_USER_KEY 登录后立即 reset-key 轮换」。

---

## 10. 速率限制与 CORS

### 10.1 CORS

`src/server.js:23` 由 `app.use(cors())` 改为：

```js
app.use(cors({
  origin: (process.env.CORS_ORIGINS || '').split(',').filter(Boolean),
  methods: ['GET', 'POST', 'PUT', 'DELETE'],
  allowedHeaders: ['x-user-key', 'content-type'],
  credentials: false
}));
```

- `CORS_ORIGINS` 缺失时默认 `[]`（拒绝所有 origin），不再是 `*`。

### 10.2 速率限制

- 移除 `globalLimiter.skip` 对 GET 的放行。
- globalLimiter 阈值提到 2000/15min。
- `/api/settings/*` GET 不再 skip，且叠加 `requireAdmin`。
- `/api/queue/status` 不再 skip，叠加 `requireAdmin`。
- `authLimiter` 扩展覆盖 `/api/auth/verify`（基于 IP，防 userKey 校验接口被枚举）。
- `userKeyAuth` 内维护失败 IP 计数（10 次/15min → 429）。

---

## 11. 测试策略

### 11.1 单元测试

- `tests/unit/userManager.test.js`：CRUD、自锁保护、末位 admin 保护、HMAC 正确性、文件权限 0600、JSON 损坏降级、备份。
- `tests/unit/auth.test.js`（扩展）：userKeyAuth 成功/失败/disabled/暴力封禁、assertTaskOwner 各种路径、ticketAuth 过期/taskId 不符/签名错误。
- `tests/unit/fileManager.test.js`（扩展）：`createTask` 带 `ownerUserId`。

### 11.2 集成测试

- `tests/integration/admin.test.js`：admin 用户管理全流程。
- 扩展 upload / tasks / trigger 集成测试：跨用户隔离、admin 可读全部、历史 system 任务仅 admin 可见、SSE ticket 流程、reset-key 后旧 key 失效、disabled 用户 401。
- 新增 restoreQueue + owner 集成测试：带 `ownerUserId` 的 queued/analyzing 任务能正确恢复。

### 11.3 安全测试

- `tests/security/user-auth.test.js`：暴力破解限流、timing attack、路径泄露检查、日志不含 key。

---

## 12. 后续 SQLite 迁移锚点

本阶段不迁移 SQLite，但设计预留：

- `ownerUserId` 为 32 hex 字符串，SQLite 表用 `TEXT PRIMARY KEY`。
- `users.json` 的 `version: 1` 字段为迁移版本号。
- `meta.json` 增加 `metaVersion: 1`。
- `userManager` / `fileManager` 公开 API 签名与 SQLite 行兼容，路由层零改动。

---

## 13. 决策清单

### 13.1 必须做（阻断上线）

| # | 项 | 依据 |
|---|---|---|
| 1 | 移除 `apiKeyAuth` 与 `API_KEY` 启动检查；启动期 fail-fast `USER_KEY_PEPPER` 与 `DEFAULT_ADMIN_USER_KEY`，admin key 不入日志 | 安全 review Critical |
| 2 | SSE ticket 机制，拒绝 `query.apiKey`；ticket 不携带 userKey | 安全 review Critical |
| 3 | `assertTaskOwner` 覆盖全部 `:taskId` 端点 | 安全 review Critical |
| 4 | `users.json` / `.bak` / `.lock` 全部 0600 + 原子写 | 安全 review High |
| 5 | admin 自锁 + 末位 admin 保护，锁内重读 | 安全 review High |
| 6 | CORS 白名单 `CORS_ORIGINS` | 安全 review High |
| 7 | 移除 GET 轮询 rate-limit skip；settings/queue/status 叠 admin | 安全 review High |
| 8 | userKey 失败 IP 计数封禁 | 安全 review High |
| 9 | `trigger/:taskId/message` 响应脱敏 HOST_DATA_DIR 路径 | architect 补充 |
| 10 | `.gitignore config/users.json*` 与 `config/audit.jsonl*` | architect 补充 |

### 13.2 建议做（本阶段完成）

| # | 项 |
|---|---|
| 11 | HMAC-SHA256 + pepper 替代裸 SHA-256 |
| 12 | 输入校验（name/key 长度、role 白名单、用户数上限） |
| 13 | 审计日志（JSONL，不建独立服务） |
| 14 | admin 认领 system 任务端点 `/api/admin/tasks/:taskId/claim` |
| 15 | `meta.json` 增加 `metaVersion: 1` |

### 13.3 本阶段不做

| # | 项 | 理由 |
|---|---|---|
| 1 | login → JWT 模式 | Phase 2；当前 userKey 直传 + ticket 足够 |
| 2 | SSE `query.userKey` fallback | 已被 ticket 方案替代 |
| 3 | 通用 JSON-store 抽象基类 | 过早抽象；userManager 复刻 configManager 更清晰 |
| 4 | SQLite 迁移 | Phase 2；仅预留 API 契约 |
| 5 | 锁文件 stale 检测优化 | configManager 现有 30s 已够用 |

---

## 14. 开放问题（已确认）

| # | 问题 | 状态 | 决定 |
|---|---|---|---|
| 1 | 是否保留 `apiKeyAuth` 双层认证？ | 已确认：取消 | 移除 `API_KEY` 与 `apiKeyAuth`，统一使用单层 `userKeyAuth` |
| 2 | 普通用户是否可见历史 `system` 任务？ | 已确认：不可见 | 仅 admin 可见 |
| 3 | userKey 失败 IP 计数是否持久化？ | 已确认：不持久化 | 进程内 Map，重启清空 |
| 4 | SSE ticket 签名是否独立 `TICKET_SECRET`？ | 已确认：不独立 | 由 `USER_KEY_PEPPER` 通过 HKDF 派生 ticket 签名密钥 |

---

## 15. 参考资料

- `src/server.js:23` — CORS 全开放
- `src/server.js:58-67` — GET 轮询跳过限流
- `src/server.js` — 中间件挂载点（移除 `apiKeyAuth`，新增 `userKeyAuth`）
- `src/middleware/auth.js` — 原 `apiKeyAuth` / `assertApiKeyConfigured`，需删除或收缩为 ticket 辅助
- `src/middleware/userAuth.js` — 新增 `userKeyAuth`
- `src/middleware/ownership.js` — 新增 `assertTaskOwner`
- `src/services/configManager.js` — 锁/备份/缓存模式
- `src/services/fileManager.js` — task meta 读写
- `src/routes/tasks/crud.js`、`agent.js`、`stream.js`、`session.js` — 需加 ownership 的端点
- `src/routes/upload.js` — 上传端点
- `src/routes/trigger.js` — 触发端点 + 路径泄露
- `src/routes/settings.js` — 需 admin 化的配置路由
