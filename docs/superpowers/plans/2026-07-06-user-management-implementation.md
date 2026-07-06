# 用户管理（User Management）Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use `superpowers:subagent-driven-development`（推荐）或 `superpowers:executing-plans` 按任务逐步实施。步骤使用 checkbox（`- [ ]`）语法以便跟踪。

**Goal:** 将 FAQ-V2 从单一 `API_KEY` 认证替换为基于 per-user key 的用户体系：支持 `admin`/`user` 角色、任务所有权隔离、管理员用户 CRUD、审计日志，以及 EventSource 流式端点的短期 ticket 认证。

**Architecture:** 新增 `userManager`（文件化 `users.json`，HMAC 哈希存储用户密钥）与 `auditLogger`（JSONL 审计日志）；`userKeyAuth` / `requireAdmin` / `assertTaskOwner` 三层中间件负责鉴权；任务元数据增加 `ownerUserId` 与 `metaVersion:1`；管理员路由挂载在 `/api/admin/users`；SSE 流通过 `ticketManager` 生成基于 HKDF 的短期 ticket 进行认证。

**Tech Stack:** Node.js 20+、`express`、`crypto`（`createHmac`、`hkdfSync`、`timingSafeEqual`）、`fs/promises`、pino logger、Jest + supertest。

## Global Constraints

- 不允许引入数据库；用户状态 persist 在 `config/users.json`，审计 persist 在 `config/audit.jsonl`，文件权限必须为 `0600`。
- 移除 `API_KEY` 与 `x-api-key`；统一使用 `x-user-key` 请求头，格式为 `<userId>:<secret>`。
- 用户密钥存储使用 HMAC-SHA256，`USER_KEY_PEPPER` 可选作为 HMAC key；比较必须使用 `crypto.timingSafeEqual`。
- 首次启动时若 `users.json` 不存在：
  - 若存在 `API_KEY`，自动迁移为 `legacy-admin` 管理员（保证现有客户端可继续访问）。
  - 否则优先使用 `DEFAULT_ADMIN_KEY`（格式 `admin:<secret>`）创建默认管理员。
  - 若两者都未设置，生成随机默认管理员密钥并写入启动日志。
- 任务 `meta.json` 必须写入 `ownerUserId` 与 `metaVersion: 1`。
- `admin` 专属：设置页、队列状态、用户管理、审计日志；`user` 只能查看/操作自己的任务。
- SSE ticket 使用 `crypto.hkdfSync` 派生，绑定 `userId` + `taskId` + 过期时间，密匙源为 `TICKET_SECRET`（未设置时回退到 `USER_KEY_PEPPER`）。
- 每次修改 `src/` 后必须跑 `npm test`；覆盖率阈值保持当前配置。

---

## File Structure

| 路径 | 动作 | 职责 |
|------|------|------|
| `src/services/userManager.js` | 创建 | 用户 CRUD、密钥 HMAC、初始化/迁移、缓存 |
| `src/services/auditLogger.js` | 创建 | JSONL 审计日志追加 |
| `src/services/ticketManager.js` | 创建 | SSE ticket 生成与校验（HKDF） |
| `src/middleware/userAuth.js` | 创建 | `userKeyAuth`、`requireUser`、`requireAdmin` |
| `src/middleware/ownership.js` | 创建 | `assertTaskOwner` |
| `src/middleware/ticketAuth.js` | 创建 | 流式端点 ticket 校验 |
| `src/routes/admin/users.js` | 创建 | 管理员用户管理 REST API |
| `src/services/fileManager.js` | 修改 | `createTask` 增加 `ownerUserId` 与 `metaVersion` |
| `src/routes/upload.js` | 修改 | 创建任务时记录所有者；图片/验证路由加所有权 |
| `src/routes/tasks.js` | 修改 | 移除 stream 子路由挂载（改由 server.js 提前挂载） |
| `src/routes/tasks/crud.js` | 修改 | 列表过滤、任务 CRUD 加 `requireUser` + `assertTaskOwner` |
| `src/routes/tasks/stream.js` | 修改 | 用 `ticketAuth` 替换 `apiKey` query 校验 |
| `src/routes/trigger.js` | 修改 | 触发/命令预览加所有权；队列状态仅 admin |
| `src/routes/settings.js` | 修改 | 全部路由仅 admin |
| `src/server.js` | 修改 | 中间件顺序、认证端点、全局 `userKeyAuth`、启动检查 |
| `.env.example` | 修改 | 替换 `API_KEY` 为 `USER_KEY_PEPPER` / `DEFAULT_ADMIN_KEY` / `TICKET_SECRET` |
| `docker-compose.v2.yml` | 修改 | 更新 env 相关注释 |
| `public/js/app.js` | 修改 | 登录、请求头、流式 ticket 获取 |
| `tests/unit/userManager.test.js` | 创建 | userManager 核心逻辑测试 |
| `tests/unit/auth.test.js` | 创建 | userAuth / ownership / ticketAuth 中间件测试 |
| `tests/integration/admin.test.js` | 创建 | 管理员用户 CRUD 集成测试 |
| `tests/security/user-auth.test.js` | 创建 | 用户认证越权、时序、ticket 安全测试 |
| `tests/unit/fileManager.test.js` | 修改 | 覆盖 `ownerUserId` 与 `metaVersion` |
| `tests/helpers/setup.js` | 修改 | 提供测试用户初始化 helper |
| `tests/security/auth.test.js` | 修改 | 从 `x-api-key` 迁移到 `x-user-key` |
| `tests/integration/session-status-codes.test.js` | 修改 | 流式端点改为 ticket 认证 |

---

## Task 1: 用户服务层 `userManager.js`

**Files:**
- Create: `src/services/userManager.js`
- Test: `tests/unit/userManager.test.js`

**Interfaces:**
- Produces: `initialize()`, `listUsers()`, `getUserById(id)`, `verifyUserKey(providedKey)`, `createUser({role,label})`, `updateUser(id, {role,label}, actorUserId)`, `rotateUserKey(id, actorUserId)`, `deleteUser(id, actorUserId)`。
- `verifyUserKey` 返回 `{ userId, role, label }` 或 `null`。
- `createUser` / `rotateUserKey` 返回 `{ user, secret }`，`secret` 仅返回一次。

- [ ] **Step 1: 创建 `src/services/userManager.js`**

```javascript
'use strict';

const fs = require('fs');
const fsPromises = fs.promises;
const path = require('path');
const crypto = require('crypto');
const config = require('../utils/config');
const log = require('../utils/logger').createLogger('userManager');

const USERS_FILE = path.join(config.configDir, 'users.json');
const LOCK_FILE = USERS_FILE + '.lock';
const STALE_LOCK_MS = 30000;

let _cache = null;
let _mtime = 0;

function _pepper() {
  return process.env.USER_KEY_PEPPER || '';
}

function _generateUserId() {
  return `u-${crypto.randomBytes(6).toString('base64url')}`;
}

function _generateSecret() {
  return `uk_${crypto.randomBytes(24).toString('base64url')}`;
}

function _hashKey(userKey) {
  return crypto.createHmac('sha256', _pepper()).update(userKey).digest('base64');
}

function _safeUser(u) {
  return {
    id: u.id,
    role: u.role,
    label: u.label,
    createdAt: u.createdAt,
    updatedAt: u.updatedAt,
    lastUsedAt: u.lastUsedAt || null
  };
}

async function acquireLock(maxWaitMs = 5000) {
  const start = Date.now();
  while (Date.now() - start < maxWaitMs) {
    try {
      await fsPromises.writeFile(LOCK_FILE, String(process.pid), { flag: 'wx' });
      return;
    } catch (e) {
      if (e.code !== 'EEXIST') throw e;
      try {
        const stat = await fsPromises.stat(LOCK_FILE);
        if (Date.now() - stat.mtimeMs > STALE_LOCK_MS) {
          await fsPromises.unlink(LOCK_FILE).catch(() => {});
          continue;
        }
      } catch (_) {}
      await new Promise(r => setTimeout(r, 50));
    }
  }
  throw new Error('Users file lock timeout');
}

async function releaseLock() {
  try { await fsPromises.unlink(LOCK_FILE); } catch (e) {}
}

async function backupUsers() {
  try {
    await fsPromises.copyFile(USERS_FILE, USERS_FILE + '.bak');
  } catch (e) {
    if (e.code !== 'ENOENT') throw e;
  }
}

function _loadUsers() {
  const stat = fs.statSync(USERS_FILE);
  if (_cache && stat.mtimeMs === _mtime) return _cache;
  const raw = fs.readFileSync(USERS_FILE, 'utf8');
  const data = JSON.parse(raw);
  if (!data || !Array.isArray(data.users)) {
    throw new Error('users.json schema invalid');
  }
  _cache = data;
  _mtime = stat.mtimeMs;
  return data;
}

function _invalidateCache() {
  _cache = null;
  _mtime = 0;
}

async function _saveUsers(data) {
  try {
    await fsPromises.access(USERS_FILE, fs.constants.W_OK);
  } catch (accessErr) {
    if (accessErr && accessErr.code === 'EACCES') {
      const err = new Error(`users.json 无写权限：${USERS_FILE}`);
      err.code = 'EACCES_CONFIG';
      throw err;
    }
  }
  await acquireLock();
  try {
    await backupUsers();
    await fsPromises.writeFile(USERS_FILE, JSON.stringify(data, null, 2) + '\n', 'utf8');
    await fsPromises.chmod(USERS_FILE, 0o600);
    _invalidateCache();
  } finally {
    await releaseLock();
  }
}

function _countAdmins(users) {
  return users.filter(u => u.role === 'admin').length;
}

function initialize() {
  try {
    if (!fs.existsSync(config.configDir)) {
      fs.mkdirSync(config.configDir, { recursive: true });
    }
    if (fs.existsSync(USERS_FILE)) return;

    const data = { version: 1, users: [] };
    const now = new Date().toISOString();

    if (process.env.API_KEY) {
      const id = 'legacy-admin';
      data.users.push({
        id,
        role: 'admin',
        label: 'Migrated from API_KEY',
        keyHash: _hashKey(`${id}:${process.env.API_KEY}`),
        createdAt: now,
        updatedAt: now
      });
    } else if (process.env.DEFAULT_ADMIN_KEY) {
      const idx = process.env.DEFAULT_ADMIN_KEY.indexOf(':');
      const id = idx > 0 ? process.env.DEFAULT_ADMIN_KEY.slice(0, idx) : 'admin';
      const secret = idx > 0 ? process.env.DEFAULT_ADMIN_KEY.slice(idx + 1) : process.env.DEFAULT_ADMIN_KEY;
      data.users.push({
        id,
        role: 'admin',
        label: 'Default admin',
        keyHash: _hashKey(`${id}:${secret}`),
        createdAt: now,
        updatedAt: now
      });
    } else {
      const id = 'admin';
      const secret = _generateSecret();
      data.users.push({
        id,
        role: 'admin',
        label: 'Default admin',
        keyHash: _hashKey(`${id}:${secret}`),
        createdAt: now,
        updatedAt: now
      });
      log.warn(`[userManager] 未设置 DEFAULT_ADMIN_KEY/API_KEY，已创建默认管理员 ${id}:${secret}，请立即记录并轮换。`);
    }

    fs.writeFileSync(USERS_FILE, JSON.stringify(data, null, 2) + '\n', 'utf8');
    fs.chmodSync(USERS_FILE, 0o600);
  } catch (e) {
    log.error('[userManager] initialize failed:', e.message);
    throw e;
  }
}

function listUsers() {
  return _loadUsers().users.map(_safeUser);
}

function getUserById(id) {
  const u = _loadUsers().users.find(x => x.id === id);
  return u ? _safeUser(u) : null;
}

function _findRaw(id) {
  return _loadUsers().users.find(x => x.id === id);
}

function verifyUserKey(providedKey) {
  if (!providedKey || typeof providedKey !== 'string') return null;
  const idx = providedKey.indexOf(':');
  if (idx <= 0 || idx === providedKey.length - 1) return null;

  const id = providedKey.slice(0, idx);
  const data = _loadUsers();
  const u = data.users.find(x => x.id === id);
  if (!u) return null;

  const providedHash = _hashKey(providedKey);
  const a = Buffer.from(providedHash);
  const b = Buffer.from(u.keyHash);
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return null;

  u.lastUsedAt = new Date().toISOString();
  _saveUsers({ version: 1, users: data.users }).catch(() => {});
  return _safeUser(u);
}

function createUser({ role, label }) {
  if (!['admin', 'user'].includes(role)) {
    throw new Error('role 必须是 admin 或 user');
  }
  const data = _loadUsers();
  const id = _generateUserId();
  const secret = _generateSecret();
  const now = new Date().toISOString();
  const user = {
    id,
    role,
    label: label || '',
    keyHash: _hashKey(`${id}:${secret}`),
    createdAt: now,
    updatedAt: now
  };
  data.users.push(user);
  _saveUsers({ version: 1, users: data.users });
  return { user: _safeUser(user), secret: `${id}:${secret}` };
}

function updateUser(id, { role, label }, actorUserId) {
  if (!['admin', 'user'].includes(role)) {
    throw new Error('role 必须是 admin 或 user');
  }
  const data = _loadUsers();
  const u = data.users.find(x => x.id === id);
  if (!u) throw new Error('用户不存在');

  if (id === actorUserId && u.role === 'admin' && role !== 'admin' && _countAdmins(data.users) <= 1) {
    throw new Error('不能移除最后一个管理员的管理员权限');
  }

  u.role = role;
  if (label !== undefined) u.label = label;
  u.updatedAt = new Date().toISOString();
  _saveUsers({ version: 1, users: data.users });
  return _safeUser(u);
}

function rotateUserKey(id, actorUserId) {
  const data = _loadUsers();
  const u = data.users.find(x => x.id === id);
  if (!u) throw new Error('用户不存在');
  const secret = _generateSecret();
  u.keyHash = _hashKey(`${u.id}:${secret}`);
  u.updatedAt = new Date().toISOString();
  _saveUsers({ version: 1, users: data.users });
  return { user: _safeUser(u), secret: `${u.id}:${secret}` };
}

function deleteUser(id, actorUserId) {
  const data = _loadUsers();
  const idx = data.users.findIndex(x => x.id === id);
  if (idx === -1) throw new Error('用户不存在');
  if (id === actorUserId) throw new Error('不能删除当前登录用户');
  if (data.users[idx].role === 'admin' && _countAdmins(data.users) <= 1) {
    throw new Error('不能删除最后一个管理员');
  }
  const removed = data.users.splice(idx, 1)[0];
  _saveUsers({ version: 1, users: data.users });
  return _safeUser(removed);
}

module.exports = {
  initialize,
  listUsers,
  getUserById,
  verifyUserKey,
  createUser,
  updateUser,
  rotateUserKey,
  deleteUser
};
```

- [ ] **Step 2: 编写失败测试**

在 `tests/unit/userManager.test.js` 中先写以下测试：

```javascript
'use strict';

const fs = require('fs');
const path = require('path');
const config = require('../../src/utils/config');

jest.mock('../../src/utils/logger', () => ({
  createLogger: () => ({ info: () => {}, warn: () => {}, error: () => {} })
}));

describe('userManager', () => {
  const usersFile = path.join(config.configDir, 'users.json');

  beforeEach(() => {
    delete process.env.API_KEY;
    delete process.env.DEFAULT_ADMIN_KEY;
    if (fs.existsSync(usersFile)) fs.unlinkSync(usersFile);
    jest.resetModules();
  });

  test('createUser returns a secret only once', () => {
    const userManager = require('../../src/services/userManager');
    userManager.initialize();
    const { user, secret } = userManager.createUser({ role: 'user', label: 'test' });
    expect(user.id).toMatch(/^u-/);
    expect(secret).toMatch(/^u-[^:]+:uk_/);
    const lookedUp = userManager.getUserById(user.id);
    expect(lookedUp).toMatchObject({ role: 'user', label: 'test' });
  });

  test('verifyUserKey accepts id:secret and rejects bad secret', () => {
    const userManager = require('../../src/services/userManager');
    userManager.initialize();
    const { user, secret } = userManager.createUser({ role: 'user' });
    expect(userManager.verifyUserKey(secret)).toMatchObject({ userId: user.id, role: 'user' });
    expect(userManager.verifyUserKey(`${user.id}:wrong`)).toBeNull();
  });

  test('last admin cannot be demoted or deleted', () => {
    const userManager = require('../../src/services/userManager');
    userManager.initialize();
    expect(() => userManager.updateUser('admin', { role: 'user' }, 'admin'))
      .toThrow('不能移除最后一个管理员的管理员权限');
    expect(() => userManager.deleteUser('admin', 'other-admin'))
      .toThrow('不能删除最后一个管理员');
  });
});
```

- [ ] **Step 3: 运行测试确认失败**

Run: `npx jest tests/unit/userManager.test.js`
Expected: `Cannot find module` 或函数未定义。

- [ ] **Step 4: 实现 `src/services/userManager.js`**

写入 Step 1 的完整代码。

- [ ] **Step 5: 运行测试确认通过**

Run: `npx jest tests/unit/userManager.test.js`
Expected: PASS。

- [ ] **Step 6: Commit**

```bash
git add src/services/userManager.js tests/unit/userManager.test.js
git commit -m "feat(user): add userManager with HMAC key hashing and self-lock"
```

---

## Task 2: 审计日志 `auditLogger.js`

**Files:**
- Create: `src/services/auditLogger.js`
- Test: 通过 `tests/integration/admin.test.js` 覆盖。

**Interfaces:**
- Produces: `log({ actorUserId, action, resourceType, resourceId, details })`。

- [ ] **Step 1: 创建 `src/services/auditLogger.js`**

```javascript
'use strict';

const fs = require('fs');
const fsPromises = fs.promises;
const path = require('path');
const config = require('../utils/config');
const log = require('../utils/logger').createLogger('auditLogger');

const AUDIT_FILE = path.join(config.configDir, 'audit.jsonl');

async function ensureFile() {
  try {
    await fsPromises.access(AUDIT_FILE);
  } catch (e) {
    if (e.code === 'ENOENT') {
      await fsPromises.writeFile(AUDIT_FILE, '', 'utf8');
      await fsPromises.chmod(AUDIT_FILE, 0o600);
    } else {
      throw e;
    }
  }
}

async function log({ actorUserId, action, resourceType, resourceId, details }) {
  await ensureFile();
  const entry = {
    ts: new Date().toISOString(),
    actorUserId: actorUserId || null,
    action,
    resourceType,
    resourceId,
    details: details || null
  };
  const line = JSON.stringify(entry) + '\n';
  await fsPromises.appendFile(AUDIT_FILE, line, 'utf8');
}

module.exports = { log };
```

- [ ] **Step 2: 在 `tests/integration/admin.test.js` 中验证审计写入**

后续 Task 7 完成后补充：创建用户后读取 `config/audit.jsonl`，断言最近一条 `action === 'user.create'`。

- [ ] **Step 3: Commit**

```bash
git add src/services/auditLogger.js
git commit -m "feat(audit): add JSONL audit logger"
```

---

## Task 3: 认证中间件 `userAuth.js`

**Files:**
- Create: `src/middleware/userAuth.js`
- Test: `tests/unit/auth.test.js`

**Interfaces:**
- Produces: `userKeyAuth(req, res, next)`、`requireUser(req, res, next)`、`requireAdmin(req, res, next)`。
- `userKeyAuth` 在 `req.user` 上设置 `{ userId, role, label }`。

- [ ] **Step 1: 创建 `src/middleware/userAuth.js`**

```javascript
'use strict';

const { verifyUserKey } = require('../services/userManager');

function userKeyAuth(req, res, next) {
  const provided = req.headers['x-user-key'] || (req.query && req.query.userKey);
  if (!provided || typeof provided !== 'string') {
    return res.status(401).json({ success: false, error: 'Unauthorized: missing user key' });
  }
  const user = verifyUserKey(provided);
  if (!user) {
    return res.status(401).json({ success: false, error: 'Unauthorized: invalid user key' });
  }
  req.user = user;
  next();
}

function requireUser(req, res, next) {
  if (!req.user) {
    return res.status(401).json({ success: false, error: 'Unauthorized' });
  }
  next();
}

function requireAdmin(req, res, next) {
  if (!req.user || req.user.role !== 'admin') {
    return res.status(403).json({ success: false, error: 'Forbidden: admin required' });
  }
  next();
}

module.exports = { userKeyAuth, requireUser, requireAdmin };
```

- [ ] **Step 2: 编写中间件单元测试**

```javascript
'use strict';

const { userKeyAuth, requireAdmin } = require('../../src/middleware/userAuth');

jest.mock('../../src/services/userManager', () => ({
  verifyUserKey: (k) => k === 'admin:good' ? { userId: 'admin', role: 'admin', label: '' } : null
}));

describe('userKeyAuth', () => {
  test('sets req.user on valid key', () => {
    const req = { headers: { 'x-user-key': 'admin:good' }, query: {} };
    const res = { status: jest.fn().mockReturnThis(), json: jest.fn() };
    const next = jest.fn();
    userKeyAuth(req, res, next);
    expect(req.user).toEqual({ userId: 'admin', role: 'admin', label: '' });
    expect(next).toHaveBeenCalled();
  });

  test('returns 401 on missing key', () => {
    const req = { headers: {}, query: {} };
    const res = { status: jest.fn().mockReturnThis(), json: jest.fn() };
    userKeyAuth(req, res, jest.fn());
    expect(res.status).toHaveBeenCalledWith(401);
  });
});

describe('requireAdmin', () => {
  test('allows admin', () => {
    const req = { user: { role: 'admin' } };
    const next = jest.fn();
    requireAdmin(req, {}, next);
    expect(next).toHaveBeenCalled();
  });

  test('rejects user', () => {
    const req = { user: { role: 'user' } };
    const res = { status: jest.fn().mockReturnThis(), json: jest.fn() };
    requireAdmin(req, res, jest.fn());
    expect(res.status).toHaveBeenCalledWith(403);
  });
});
```

- [ ] **Step 3: 运行测试并通过后提交**

```bash
npx jest tests/unit/auth.test.js
git add src/middleware/userAuth.js tests/unit/auth.test.js
git commit -m "feat(auth): add userKeyAuth and role guards"
```

---

## Task 4: 任务所有权与 SSE Ticket 认证

**Files:**
- Create: `src/middleware/ownership.js`
- Create: `src/services/ticketManager.js`
- Create: `src/middleware/ticketAuth.js`
- Test: `tests/unit/auth.test.js`（补充）、`tests/security/user-auth.test.js`

**Interfaces:**
- `assertTaskOwner(req, res, next)`：读取 `req.params.taskId` 或 `req.body.taskId`，校验 `req.user` 是管理员或 `meta.ownerUserId === req.user.userId`。
- `ticketManager.createTicket({ userId, taskId, ttlSeconds })` → `expiry.userId.signature` 字符串。
- `ticketManager.verifyTicket(token, { taskId })` → `{ userId, expiry }` 或 `null`。
- `ticketAuth(req, res, next)`：从 `req.query.ticket` 校验，成功后设置 `req.user = { userId }`。

- [ ] **Step 1: 创建 `src/middleware/ownership.js`**

```javascript
'use strict';

const fileManager = require('../services/fileManager');

function assertTaskOwner(req, res, next) {
  const taskId = req.params.taskId || req.body.taskId;
  if (!taskId) {
    return res.status(400).json({ success: false, error: 'taskId required' });
  }
  fileManager.getMeta(taskId)
    .then(meta => {
      if (!meta) {
        return res.status(404).json({ success: false, error: '任务不存在' });
      }
      if (req.user.role === 'admin' || meta.ownerUserId === req.user.userId) {
        return next();
      }
      return res.status(403).json({ success: false, error: 'Forbidden: not task owner' });
    })
    .catch(next);
}

module.exports = { assertTaskOwner };
```

- [ ] **Step 2: 创建 `src/services/ticketManager.js`**

```javascript
'use strict';

const crypto = require('crypto');

function _secret() {
  return process.env.TICKET_SECRET || process.env.USER_KEY_PEPPER || '';
}

function createTicket({ userId, taskId, ttlSeconds = 300 }) {
  const expiry = Math.floor(Date.now() / 1000) + ttlSeconds;
  const info = `faq-v2-sse:${userId}:${taskId}:${expiry}`;
  const signature = crypto.hkdfSync(
    'sha256',
    Buffer.from(_secret()),
    Buffer.from(taskId, 'utf8'),
    info,
    32
  ).toString('base64url');
  return `${expiry}.${userId}.${signature}`;
}

function verifyTicket(token, { taskId }) {
  const parts = token.split('.');
  if (parts.length !== 3) return null;
  const [expiryStr, userId, signature] = parts;
  const expiry = parseInt(expiryStr, 10);
  if (!Number.isInteger(expiry) || expiry < Math.floor(Date.now() / 1000)) return null;

  const info = `faq-v2-sse:${userId}:${taskId}:${expiry}`;
  const expected = crypto.hkdfSync(
    'sha256',
    Buffer.from(_secret()),
    Buffer.from(taskId, 'utf8'),
    info,
    32
  ).toString('base64url');

  const a = Buffer.from(signature);
  const b = Buffer.from(expected);
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return null;
  return { userId, expiry };
}

module.exports = { createTicket, verifyTicket };
```

- [ ] **Step 3: 创建 `src/middleware/ticketAuth.js`**

```javascript
'use strict';

const { verifyTicket } = require('../services/ticketManager');

function ticketAuth(req, res, next) {
  const token = req.query.ticket;
  if (!token) {
    return res.status(401).json({ success: false, error: 'Missing ticket' });
  }
  const result = verifyTicket(token, { taskId: req.params.taskId });
  if (!result) {
    return res.status(401).json({ success: false, error: 'Invalid or expired ticket' });
  }
  req.user = { userId: result.userId };
  next();
}

module.exports = ticketAuth;
```

- [ ] **Step 4: 补充单元/安全测试**

在 `tests/unit/auth.test.js` 增加：

```javascript
const { assertTaskOwner } = require('../../src/middleware/ownership');
const { createTicket, verifyTicket } = require('../../src/services/ticketManager');

jest.mock('../../src/services/fileManager', () => ({
  getMeta: jest.fn()
}));
const fileManager = require('../../src/services/fileManager');

describe('assertTaskOwner', () => {
  test('allows owner', async () => {
    fileManager.getMeta.mockResolvedValue({ ownerUserId: 'u-1' });
    const req = { params: { taskId: 'task-20260706-001' }, user: { userId: 'u-1', role: 'user' } };
    const next = jest.fn();
    await assertTaskOwner(req, {}, next);
    expect(next).toHaveBeenCalled();
  });

  test('allows admin for others tasks', async () => {
    fileManager.getMeta.mockResolvedValue({ ownerUserId: 'u-1' });
    const req = { params: { taskId: 'task-20260706-001' }, user: { userId: 'admin', role: 'admin' } };
    const next = jest.fn();
    await assertTaskOwner(req, {}, next);
    expect(next).toHaveBeenCalled();
  });
});

describe('ticketManager', () => {
  test('roundtrip ticket verifies', () => {
    const token = createTicket({ userId: 'u-1', taskId: 'task-20260706-001', ttlSeconds: 60 });
    expect(verifyTicket(token, { taskId: 'task-20260706-001' })).toMatchObject({ userId: 'u-1' });
    expect(verifyTicket(token, { taskId: 'task-20260706-002' })).toBeNull();
  });
});
```

- [ ] **Step 5: Commit**

```bash
git add src/middleware/ownership.js src/services/ticketManager.js src/middleware/ticketAuth.js tests/unit/auth.test.js
git commit -m "feat(auth): add task ownership and SSE ticket auth"
```

---

## Task 5: `fileManager.createTask` 增加 `ownerUserId`

**Files:**
- Modify: `src/services/fileManager.js:76-95`
- Test: `tests/unit/fileManager.test.js`

**Interfaces:**
- `createTask(taskId, originalName, faqName, ownerUserId = null)` → `meta` 对象含 `ownerUserId` 与 `metaVersion: 1`。

- [ ] **Step 1: 修改 `src/services/fileManager.js`**

```javascript
  createTask(taskId, originalName, faqName, ownerUserId = null) {
    const taskDir = path.join(this.dataDir, taskId);
    this._ensureDir(taskDir);
    this._ensureDir(path.join(taskDir, 'images'));
    this._ensureDir(path.join(taskDir, 'output'));

    const meta = {
      id: taskId,
      status: 'pending',
      createdAt: new Date().toISOString(),
      originalDoc: originalName,
      faqDoc: faqName,
      imageCount: 0,
      triggeredAt: null,
      completedAt: null,
      ownerUserId,
      metaVersion: 1,
      serverPath: path.join(this.dataDir, taskId)
    };

    this._writeMeta(taskId, meta);
    return meta;
  }
```

- [ ] **Step 2: 更新 `tests/unit/fileManager.test.js`**

在现有 createTask 测试中增加：

```javascript
  test('createTask stores ownerUserId and metaVersion', () => {
    const fm = new FileManager();
    const taskId = fm.generateTaskId();
    const meta = fm.createTask(taskId, 'orig.md', 'faq.md', 'u-owner');
    expect(meta.ownerUserId).toBe('u-owner');
    expect(meta.metaVersion).toBe(1);
  });
```

- [ ] **Step 3: 运行测试并提交**

```bash
npx jest tests/unit/fileManager.test.js
git add src/services/fileManager.js tests/unit/fileManager.test.js
git commit -m "feat(fileManager): store ownerUserId and metaVersion in meta.json"
```

---

## Task 6: `server.js` 认证与启动流程改造

**Files:**
- Modify: `src/server.js`

- [ ] **Step 1: 替换 import**

```javascript
const userManager = require('./services/userManager');
const { userKeyAuth, requireUser, requireAdmin } = require('./middleware/userAuth');
```

删除或替换原有的 `apiKeyAuth`、`assertApiKeyConfigured` import。

- [ ] **Step 2: 配置 CORS 允许 `X-User-Key`**

将 `app.use(cors());` 替换为：

```javascript
app.use(cors({
  allowedHeaders: ['Content-Type', 'X-User-Key', 'Authorization'],
  exposedHeaders: ['X-Request-Id']
}));
```

- [ ] **Step 3: 替换 `/api/auth/verify` 端点**

```javascript
app.post('/api/auth/verify', (req, res) => {
  const providedKey = req.headers['x-user-key'] || req.body.userKey;
  if (!providedKey || typeof providedKey !== 'string') {
    return res.status(401).json({ valid: false, error: 'Missing user key' });
  }
  const user = userManager.verifyUserKey(providedKey);
  if (!user) {
    return res.status(401).json({ valid: false, error: 'Invalid user key' });
  }
  res.json({ valid: true, user });
});
```

- [ ] **Step 4: 全局认证中间件改为 `userKeyAuth`**

```javascript
app.use('/api/', userKeyAuth);
```

- [ ] **Step 5: 提前挂载 SSE stream 路由（绕过 `userKeyAuth`）**

在 `app.use('/api/', userKeyAuth);` **之前** 加入：

```javascript
app.use('/api/tasks/:taskId/stream', require('./routes/tasks/stream'));
```

- [ ] **Step 6: 挂载 admin 路由**

在认证中间件之后、任务路由之前加入：

```javascript
app.use('/api/admin', require('./routes/admin/users'));
```

- [ ] **Step 7: 修改启动检查**

将原 `API_KEY` 检查替换为：

```javascript
  let usersOk = false;
  let usersMsg = '';
  try {
    userManager.initialize();
    const users = userManager.listUsers();
    usersOk = true;
    usersMsg = `${users.length} user(s)`;
  } catch (e) {
    usersMsg = e.message;
  }
  startupChecks.push({ name: 'users', ok: usersOk, detail: usersMsg, fatal: true });
```

- [ ] **Step 8: 添加 `/api/auth/ticket` 端点**

在 `/api/auth/verify` 之后、全局 `userKeyAuth` 之前加入：

```javascript
const { assertTaskOwner } = require('./middleware/ownership');
const { createTicket } = require('./services/ticketManager');

app.post('/api/auth/ticket', userKeyAuth, requireUser, async (req, res) => {
  try {
    req.params.taskId = req.body.taskId;
    await new Promise((resolve, reject) => {
      assertTaskOwner(req, res, (err) => (err ? reject(err) : resolve()));
    });
    const ticket = createTicket({ userId: req.user.userId, taskId: req.body.taskId });
    res.json({ success: true, ticket });
  } catch (err) {
    if (err.statusCode || err.status) return;
    log.error('Ticket creation error:', err.message);
    res.status(500).json({ success: false, error: 'Failed to create ticket' });
  }
});
```

注意：`assertTaskOwner` 依赖 `req.params.taskId`，这里临时写入 `req.params.taskId`。

- [ ] **Step 9: 提交**

```bash
git add src/server.js
git commit -m "feat(server): wire userKeyAuth, admin routes, SSE ticket endpoint"
```

---

## Task 7: 管理员用户路由 `src/routes/admin/users.js`

**Files:**
- Create: `src/routes/admin/users.js`
- Test: `tests/integration/admin.test.js`

**Interfaces:**
- 挂载在 `/api/admin` 下，所有路由先 `requireAdmin`。
- `GET /admin/users`
- `POST /admin/users` body `{ role, label }`
- `GET /admin/users/:id`
- `PUT /admin/users/:id` body `{ role, label }`
- `POST /admin/users/:id/rotate`
- `DELETE /admin/users/:id`

- [ ] **Step 1: 创建路由文件**

```javascript
'use strict';

const express = require('express');
const userManager = require('../../services/userManager');
const auditLogger = require('../../services/auditLogger');
const { requireAdmin } = require('../../middleware/userAuth');

const router = express.Router();

router.use(requireAdmin);

router.get('/users', (req, res) => {
  try {
    res.json({ success: true, users: userManager.listUsers() });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

router.post('/users', async (req, res) => {
  try {
    const { role, label } = req.body || {};
    const { user, secret } = userManager.createUser({ role, label });
    await auditLogger.log({
      actorUserId: req.user.userId,
      action: 'user.create',
      resourceType: 'user',
      resourceId: user.id,
      details: { role, label }
    });
    res.json({ success: true, user, secret });
  } catch (err) {
    res.status(400).json({ success: false, error: err.message });
  }
});

router.get('/users/:id', (req, res) => {
  try {
    const user = userManager.getUserById(req.params.id);
    if (!user) return res.status(404).json({ success: false, error: '用户不存在' });
    res.json({ success: true, user });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

router.put('/users/:id', async (req, res) => {
  try {
    const { role, label } = req.body || {};
    const user = userManager.updateUser(req.params.id, { role, label }, req.user.userId);
    await auditLogger.log({
      actorUserId: req.user.userId,
      action: 'user.update',
      resourceType: 'user',
      resourceId: user.id,
      details: { role, label }
    });
    res.json({ success: true, user });
  } catch (err) {
    res.status(400).json({ success: false, error: err.message });
  }
});

router.post('/users/:id/rotate', async (req, res) => {
  try {
    const { user, secret } = userManager.rotateUserKey(req.params.id, req.user.userId);
    await auditLogger.log({
      actorUserId: req.user.userId,
      action: 'user.rotate',
      resourceType: 'user',
      resourceId: user.id
    });
    res.json({ success: true, user, secret });
  } catch (err) {
    res.status(400).json({ success: false, error: err.message });
  }
});

router.delete('/users/:id', async (req, res) => {
  try {
    const user = userManager.deleteUser(req.params.id, req.user.userId);
    await auditLogger.log({
      actorUserId: req.user.userId,
      action: 'user.delete',
      resourceType: 'user',
      resourceId: user.id
    });
    res.json({ success: true, user });
  } catch (err) {
    res.status(400).json({ success: false, error: err.message });
  }
});

module.exports = router;
```

- [ ] **Step 2: 编写集成测试 `tests/integration/admin.test.js`**

```javascript
'use strict';

const request = require('supertest');
const fs = require('fs');
const path = require('path');
const app = require('../../src/server');
const config = require('../../src/utils/config');
const userManager = require('../../src/services/userManager');

jest.setTimeout(10000);

describe('Admin user routes', () => {
  let adminKey;
  let userKey;

  beforeAll(() => {
    const usersFile = path.join(config.configDir, 'users.json');
    if (fs.existsSync(usersFile)) fs.unlinkSync(usersFile);
    process.env.DEFAULT_ADMIN_KEY = 'admin:testadmin';
    userManager.initialize();
    adminKey = 'admin:testadmin';
  });

  test('admin can create user and audit is written', async () => {
    const res = await request(app)
      .post('/api/admin/users')
      .set('X-User-Key', adminKey)
      .send({ role: 'user', label: 'tester' });
    expect(res.status).toBe(200);
    expect(res.body.secret).toMatch(/^u-[^:]+:uk_/);
    userKey = res.body.secret;

    const auditFile = path.join(config.configDir, 'audit.jsonl');
    const lines = fs.readFileSync(auditFile, 'utf8').trim().split('\n').filter(Boolean);
    const last = JSON.parse(lines[lines.length - 1]);
    expect(last.action).toBe('user.create');
  });

  test('regular user cannot list users', async () => {
    const res = await request(app)
      .get('/api/admin/users')
      .set('X-User-Key', userKey);
    expect(res.status).toBe(403);
  });
});
```

- [ ] **Step 3: 运行测试并提交**

```bash
npx jest tests/integration/admin.test.js
git add src/routes/admin/users.js tests/integration/admin.test.js
git commit -m "feat(admin): add user CRUD routes with audit logging"
```

---

## Task 8: 上传路由任务所有权

**Files:**
- Modify: `src/routes/upload.js`

- [ ] **Step 1: 增加 import 与路由级中间件**

```javascript
const { requireUser } = require('../middleware/userAuth');
const { assertTaskOwner } = require('../middleware/ownership');
```

- [ ] **Step 2: 保护 `POST /api/upload`**

将 `router.post('/', upload.fields(...)` 改为：

```javascript
router.post('/', requireUser, upload.fields([
  { name: 'original', maxCount: 1 },
  { name: 'faq', maxCount: 1 }
]), async (req, res) => {
  // ... 原逻辑 ...
  const meta = fileManager.createTask(taskId, originalName, faqName, req.user.userId);
  // ...
});
```

- [ ] **Step 3: 保护图片与验证路由**

```javascript
router.post('/:taskId/images', requireUser, assertTaskOwner, validateTaskId, upload.array('images', 100), async (req, res) => {
  // 原逻辑
});

router.get('/:taskId/images/validate', requireUser, assertTaskOwner, validateTaskId, async (req, res) => {
  // 原逻辑
});
```

注意：`assertTaskOwner` 需要 `req.params.taskId`，应放在 `validateTaskId` 之前或之后均可，只要 `req.params.taskId` 已解析；Express 在调用 middleware 时 route params 已经可用，所以放在 `validateTaskId` 之前即可。

- [ ] **Step 4: 提交**

```bash
git add src/routes/upload.js
git commit -m "feat(upload): enforce task ownership on upload and image routes"
```

---

## Task 9: 任务 CRUD 保护与列表过滤

**Files:**
- Modify: `src/routes/tasks.js`
- Modify: `src/routes/tasks/crud.js`

- [ ] **Step 1: 从 `src/routes/tasks.js` 移除 stream 子路由**

原内容：

```javascript
router.use('/stream', require('./stream'));
```

删除该行，避免与 `server.js` 提前挂载的 stream 路由重复。

- [ ] **Step 2: 修改 `src/routes/tasks/crud.js`**

增加 import：

```javascript
const { requireUser, requireAdmin } = require('../../middleware/userAuth');
const { assertTaskOwner } = require('../../middleware/ownership');
```

修改路由：

```javascript
router.get('/', requireUser, async (req, res) => {
  try {
    let tasks = await fileManager.listTasks();
    if (req.user.role !== 'admin') {
      tasks = tasks.filter(t => t.ownerUserId === req.user.userId);
    }
    res.json({ success: true, tasks });
  } catch (err) {
    // 原错误处理
  }
});

router.get('/:taskId', requireUser, assertTaskOwner, validateTaskId, async (req, res) => {
  // 原逻辑
});

router.get('/:taskId/output/:filename', requireUser, assertTaskOwner, validateTaskId, async (req, res) => {
  // 原逻辑
});

router.delete('/:taskId', requireUser, assertTaskOwner, validateTaskId, async (req, res) => {
  // 原逻辑
});
```

- [ ] **Step 3: 提交**

```bash
git add src/routes/tasks.js src/routes/tasks/crud.js
git commit -m "feat(tasks): filter list by owner and enforce ownership on task CRUD"
```

---

## Task 10: 触发与队列状态保护

**Files:**
- Modify: `src/routes/trigger.js`

- [ ] **Step 1: 增加 import**

```javascript
const { requireUser, requireAdmin } = require('../middleware/userAuth');
const { assertTaskOwner } = require('../middleware/ownership');
```

- [ ] **Step 2: 修改路由**

```javascript
router.get('/queue/status', requireUser, requireAdmin, (req, res) => {
  // 原逻辑
});

router.post('/:taskId', requireUser, assertTaskOwner, validateTaskId, async (req, res) => {
  // 原逻辑
});

router.get('/:taskId/message', requireUser, assertTaskOwner, validateTaskId, async (req, res) => {
  // 原逻辑
});
```

- [ ] **Step 3: 提交**

```bash
git add src/routes/trigger.js
git commit -m "feat(trigger): require ownership for trigger and admin for queue status"
```

---

## Task 11: 设置路由仅管理员

**Files:**
- Modify: `src/routes/settings.js`

- [ ] **Step 1: 增加 import 并应用 admin guard**

```javascript
const { requireUser, requireAdmin } = require('../middleware/userAuth');

// 在 router 定义后统一加：
router.use(requireUser, requireAdmin);
```

因为所有设置操作都仅管理员可见，所以放在所有路由定义之前即可。

- [ ] **Step 2: 提交**

```bash
git add src/routes/settings.js
git commit -m "feat(settings): restrict settings routes to admin"
```

---

## Task 12: SSE 流式端点改为 Ticket 认证

**Files:**
- Modify: `src/routes/tasks/stream.js`

- [ ] **Step 1: 替换 `apiKey` 校验为 `ticketAuth`**

增加 import：

```javascript
const ticketAuth = require('../../middleware/ticketAuth');
```

修改路由挂载方式（`server.js` 已提前挂载为 `/api/tasks/:taskId/stream`），因此 `stream.js` 导出的是一个只处理 `/` 的 router：

```javascript
const router = express.Router({ mergeParams: true });

router.get('/', ticketAuth, async (req, res) => {
  // 原 SSE 逻辑，无需再读取 apiKey
});
```

删除原文件中读取 `req.query.apiKey` 或 `process.env.API_KEY` 的所有代码。

- [ ] **Step 2: 更新 `tests/integration/session-status-codes.test.js`**

将原有 `apiKey` query 改为先 POST `/api/auth/ticket` 获取 ticket，再带 `?ticket=` 连接 SSE。

示例：

```javascript
const ticketRes = await request(app)
  .post('/api/auth/ticket')
  .set('X-User-Key', adminKey)
  .send({ taskId });
const ticket = ticketRes.body.ticket;
// 使用 ?ticket=... 发起 EventSource 连接
```

- [ ] **Step 3: 提交**

```bash
git add src/routes/tasks/stream.js tests/integration/session-status-codes.test.js
git commit -m "feat(stream): authenticate SSE with HKDF ticket"
```

---

## Task 13: 环境变量与部署配置迁移

**Files:**
- Modify: `.env.example`
- Modify: `docker-compose.v2.yml`

- [ ] **Step 1: 更新 `.env.example`**

```bash
PORT=3001
DATA_DIR=/data/tasks
NODE_ENV=production
HOST_DATA_DIR=/usrdata/faq-analysis-platform/tasks

# 用户认证（HMAC key hashing，可选但生产环境强烈建议设置）
USER_KEY_PEPPER=change-me-to-a-long-random-string

# 默认管理员密钥，格式 <userId>:<secret>；首次启动时若 users.json 不存在则创建该管理员
DEFAULT_ADMIN_KEY=admin:your-secure-admin-key

# SSE ticket 签名密钥（未设置时回退到 USER_KEY_PEPPER）
TICKET_SECRET=change-me-to-a-long-random-string

# 以下为飞书配置（可选）
LARK_APP_ID=
LARK_APP_SECRET=
LARK_OPENCLAW_CHAT_ID=
LARK_OPENCLAW_OPEN_ID=
```

- [ ] **Step 2: 更新 `docker-compose.v2.yml` 注释**

将第 59-62 行附近关于 `FAQ_V2_API_KEY / API_KEY` 的注释改为：

```yaml
      # USER_KEY_PEPPER / DEFAULT_ADMIN_KEY / TICKET_SECRET 由 env_file: .env.v2 直接注入
      #（不要在此处用 ${...} 占位，否则会在 compose 解析阶段被宿主 shell 环境替换为空串）
```

- [ ] **Step 3: 提交**

```bash
git add .env.example docker-compose.v2.yml
git commit -m "chore(env): migrate from API_KEY to user-key env vars"
```

---

## Task 14: 前端 `public/js/app.js` 迁移

**Files:**
- Modify: `public/js/app.js`

- [ ] **Step 1: 替换 localStorage 键与 data 属性**

将 `apiKey: localStorage.getItem('faq-api-key') || ''` 改为：

```javascript
userKey: localStorage.getItem('faq-user-key') || '',
```

- [ ] **Step 2: 替换请求头发送逻辑**

原逻辑（约第 89-100 行）：

```javascript
if (this.apiKey) {
  headers['X-API-Key'] = this.apiKey;
}
```

改为：

```javascript
if (this.userKey) {
  headers['X-User-Key'] = this.userKey;
}
```

- [ ] **Step 3: 替换登录 verify 逻辑**

原 `/api/auth/verify` 调用：

```javascript
headers: { 'X-API-Key': this.apiKey }
```

改为：

```javascript
headers: { 'X-User-Key': this.userKey }
```

登录成功后存储：

```javascript
localStorage.setItem('faq-user-key', this.userKey);
```

登出时：

```javascript
localStorage.removeItem('faq-user-key');
this.userKey = '';
```

- [ ] **Step 4: 替换 SSE 流连接**

原逻辑（约第 784-785 行）：

```javascript
const url = `/api/tasks/${taskId}/stream` + (this.apiKey ? `?apiKey=${encodeURIComponent(this.apiKey)}` : '');
```

改为：

```javascript
const ticket = await this._getStreamTicket(taskId);
const url = `/api/tasks/${taskId}/stream?ticket=${encodeURIComponent(ticket || '')}`;
```

- [ ] **Step 5: 新增 `_getStreamTicket` 方法**

```javascript
async _getStreamTicket(taskId) {
  try {
    const res = await fetch('/api/auth/ticket', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-User-Key': this.userKey
      },
      body: JSON.stringify({ taskId })
    });
    const data = await res.json();
    return data.ticket || '';
  } catch (e) {
    console.error('Failed to get stream ticket:', e);
    return '';
  }
}
```

- [ ] **Step 6: 提交**

```bash
git add public/js/app.js
git commit -m "feat(ui): migrate frontend to x-user-key and SSE ticket"
```

---

## Task 15: 测试补全与迁移

**Files:**
- Create/Modify: `tests/unit/userManager.test.js`（Task 1 已完成）
- Create/Modify: `tests/unit/auth.test.js`（Task 3/4 已完成）
- Modify: `tests/unit/fileManager.test.js`（Task 5 已完成）
- Create: `tests/security/user-auth.test.js`
- Modify: `tests/security/auth.test.js`
- Modify: `tests/helpers/setup.js`

- [ ] **Step 1: 创建 `tests/security/user-auth.test.js`**

```javascript
'use strict';

const request = require('supertest');
const fs = require('fs');
const path = require('path');
const app = require('../../src/server');
const config = require('../../src/utils/config');
const userManager = require('../../src/services/userManager');

jest.setTimeout(10000);

describe('User auth security', () => {
  let adminKey;
  let userKey;
  let otherKey;
  let taskId;

  beforeAll(async () => {
    const usersFile = path.join(config.configDir, 'users.json');
    if (fs.existsSync(usersFile)) fs.unlinkSync(usersFile);
    process.env.DEFAULT_ADMIN_KEY = 'admin:adminpw';
    userManager.initialize();
    adminKey = 'admin:adminpw';

    const u1 = userManager.createUser({ role: 'user', label: 'alice' });
    userKey = u1.secret;
    const u2 = userManager.createUser({ role: 'user', label: 'bob' });
    otherKey = u2.secret;

    // 创建任务属于 alice
    const fileManager = require('../../src/services/fileManager');
    taskId = fileManager.generateTaskId();
    fileManager.createTask(taskId, 'orig.md', 'faq.md', u1.user.id);
  });

  test('user cannot access another users task', async () => {
    const res = await request(app)
      .get(`/api/tasks/${taskId}`)
      .set('X-User-Key', otherKey);
    expect(res.status).toBe(403);
  });

  test('invalid key is rejected with 401', async () => {
    const res = await request(app)
      .get('/api/tasks')
      .set('X-User-Key', 'admin:wrong');
    expect(res.status).toBe(401);
  });

  test('admin can access any task', async () => {
    const res = await request(app)
      .get(`/api/tasks/${taskId}`)
      .set('X-User-Key', adminKey);
    expect(res.status).toBe(200);
  });

  test('expired ticket is rejected for stream', async () => {
    const { createTicket } = require('../../src/services/ticketManager');
    const expired = createTicket({ userId: userKey.split(':')[0], taskId, ttlSeconds: -1 });
    const res = await request(app)
      .get(`/api/tasks/${taskId}/stream?ticket=${encodeURIComponent(expired)}`);
    expect(res.status).toBe(401);
  });
});
```

- [ ] **Step 2: 迁移 `tests/security/auth.test.js`**

将现有 `x-api-key` 测试改为 `x-user-key`，并使用 `userManager` 初始化测试用户。

- [ ] **Step 3: 更新 `tests/helpers/setup.js`**

在每个测试文件运行前清理 `config/users.json` 与 `config/audit.jsonl`，避免测试间状态泄漏：

```javascript
const fs = require('fs');
const path = require('path');
const config = require('../../src/utils/config');

beforeEach(() => {
  const usersFile = path.join(config.configDir, 'users.json');
  const auditFile = path.join(config.configDir, 'audit.jsonl');
  [usersFile, auditFile].forEach(f => {
    if (fs.existsSync(f)) fs.unlinkSync(f);
  });
});
```

- [ ] **Step 4: 提交**

```bash
git add tests/security/user-auth.test.js tests/security/auth.test.js tests/helpers/setup.js
git commit -m "test(auth): add user-auth security tests and migrate helpers"
```

---

## Task 16: 全量回归与提交

**Files:** 全部已修改文件。

- [ ] **Step 1: 运行单元测试**

```bash
npm run test:unit
```
Expected: 全部 PASS。

- [ ] **Step 2: 运行集成测试**

```bash
npm run test:integration
```
Expected: 全部 PASS。

- [ ] **Step 3: 运行安全测试**

```bash
npm run test:security
```
Expected: 全部 PASS。

- [ ] **Step 4: 运行覆盖率测试**

```bash
npm run test:coverage
```
Expected: 满足阈值（branches 75%，functions/lines/statements 80%）。

- [ ] **Step 5: 检查文件权限**

```bash
ls -l config/users.json config/audit.jsonl
```
Expected: `-rw-------`。

- [ ] **Step 6: 最终提交**

```bash
git add -A
git status
```

确认没有意外包含 `.env.v2` 等含 secrets 的文件后：

```bash
git commit -m "feat(auth): replace API_KEY with per-user keys, ownership, and audit logging

- Add userManager with HMAC key hashing and users.json persistence
- Add auditLogger JSONL logging
- Add userKeyAuth, requireAdmin, assertTaskOwner, ticketAuth
- Store ownerUserId and metaVersion:1 in meta.json
- Protect upload/tasks/trigger/settings routes by role/ownership
- Add /api/admin/users CRUD
- Replace SSE apiKey query with HKDF ticket
- Migrate frontend and env config"
```

---

## Self-Review Checklist

1. **Spec coverage：** 对照 `docs/superpowers/specs/2026-07-05-user-management-design.md`：
   - `x-user-key` 替代 `API_KEY` → Task 3/6。
   - `admin`/`user` 角色 → Task 1/3/7。
   - 任务所有权 `ownerUserId` → Task 5/8/9。
   - 审计日志 → Task 2/7。
   - SSE ticket → Task 4/6/12。
   - 启动初始化与迁移 → Task 1/6。
   - 测试策略 → Task 15。
   - 未发现遗漏。

2. **Placeholder scan：** 无 `TBD` / `TODO` / `implement later` / `similar to Task N`。

3. **Type consistency：**
   - `req.user` 字段：`userId`、`role`、`label`（Task 3）。
   - `meta.ownerUserId`（Task 5）。
   - `users.json` 字段：`id`、`role`、`label`、`keyHash`、`createdAt`、`updatedAt`、`lastUsedAt`（Task 1）。
   - ticket 格式：`expiry.userId.signature`（Task 4）。

4. **执行顺序：** Task 1 → 2 可并行；Task 3/4 依赖 1；Task 5 依赖 1；Task 6 依赖 3/4/5；Task 7-14 依赖 6；Task 15 依赖 7-14；Task 16 最后。

---

**Plan complete and saved to `docs/superpowers/plans/2026-07-06-user-management-implementation.md`.**

Two execution options:

1. **Subagent-Driven (recommended)** - 每个 Task 派一个 fresh subagent，逐 Task review，快速迭代。
2. **Inline Execution** - 在当前 session 中使用 `superpowers:executing-plans` 批量执行，带 checkpoint。

Which approach?
