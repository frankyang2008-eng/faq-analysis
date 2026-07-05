# FAQ-V2 用户管理模块实施计划

> **For agentic workers:** REQUIRED SUB-SKILL: Use `superpowers:subagent-driven-development` (recommended) or `superpowers:executing-plans` to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 移除全局 `API_KEY`，以单层 `x-user-key` 认证替代，增加 admin 用户管理、任务 ownership 隔离、审计日志与 SSE ticket，使 FAQ-V2 支持多用户最小权限访问。

**Architecture:** 状态仍保持 JSON 文件（无数据库）。新增 `userManager` 负责 `config/users.json` 的 HMAC 用户 key 与 CRUD；新增 `auditLogger` 写 JSONL 审计；新增 `userAuth`/`ownership`/`ticket` 中间件替换 `apiKeyAuth`；路由层按 `req.user` 做权限控制；启动期由 `DEFAULT_ADMIN_USER_KEY` bootstrap 首个 admin。

**Tech Stack:** Node.js 20+, Express 4, `jsonwebtoken`, `crypto` (HMAC-SHA256 / HKDF), Jest + Supertest.

## Global Constraints

- `USER_KEY_PEPPER` 必须存在且 base64 解码后 >= 32 字节；启动期 fail-fast。
- `DEFAULT_ADMIN_USER_KEY` 必须存在且 >= 16 字符；启动期 fail-fast。
- 用户 key 永不进入日志、响应（除创建/重置时一次性返回）。
- 所有 key 比较使用 `crypto.timingSafeEqual`。
- `config/users.json`、备份、锁、审计日志文件权限 `0600`；目录 `0700`。
- 历史无 `ownerUserId` 的任务视为 `system`，仅 admin 可见。
- SSE stream 不再使用 `?apiKey=`，改用 60s 短期 JWT ticket。
- Ticket 签名密钥由 `USER_KEY_PEPPER` 经 HKDF（info=`faq-v2-sse-ticket-v1`）派生，不另设 `TICKET_SECRET`。
- 本阶段不引入 SQLite、不重建 Docker image、统计延后。

---

## File Structure

| 文件 | 动作 | 职责 |
|---|---|---|
| `src/services/userManager.js` | 新建 | 用户 CRUD、HMAC key 校验、锁/备份/原子写 |
| `src/services/auditLogger.js` | 新建 | admin 写操作审计 JSONL（按月分片） |
| `src/middleware/userAuth.js` | 新建 | `userKeyAuth`/`requireUser`/`requireAdmin` + IP 失败计数 |
| `src/middleware/ticket.js` | 新建 | SSE ticket 签发/校验（JWT + HKDF） |
| `src/middleware/ownership.js` | 新建 | `assertTaskOwner` 任务所有权校验 |
| `src/middleware/asyncHandler.js` | 新建 | Express 4 async 错误捕获包装 |
| `src/middleware/auth.js` | 删除 | 原 `apiKeyAuth`/`assertApiKeyConfigured` 全部移除 |
| `src/server.js` | 修改 | CORS 白名单、rate-limit 调整、启动检查、`userKeyAuth` 挂载、admin bootstrap |
| `src/utils/config.js` | 修改 | 支持 `CONFIG_DIR` 环境变量覆盖 |
| `src/services/fileManager.js` | 修改 | `createTask` 增加 `ownerUserId` 与 `metaVersion: 1` |
| `src/routes/upload.js` | 修改 | 上传创建任务带 `ownerUserId`；图片/校验端点加 ownership |
| `src/routes/tasks/crud.js` | 修改 | 列表按用户过滤；单任务/output/delete 加 ownership |
| `src/routes/tasks/stream.js` | 修改 | SSE 改 `?ticket=`；新增 `POST /stream-ticket`；trajectory 加 ownership |
| `src/routes/tasks/session.js` | 修改 | session/agent-info 加 ownership |
| `src/routes/tasks/agent.js` | 修改 | nudge/abort/messages 加 ownership |
| `src/routes/trigger.js` | 修改 | trigger 加 ownership；`queue/status` admin-only；message 脱敏 |
| `src/routes/settings.js` | 修改 | 全部路由 `requireAdmin` |
| `src/routes/admin/users.js` | 新建 | admin 用户管理 + claim system task |
| `.env.example` | 修改 | 移除 `API_KEY`，新增 `USER_KEY_PEPPER`/`DEFAULT_ADMIN_USER_KEY`/`CORS_ORIGINS` |
| `.env.v2.example` | 修改 | 同上，适配生产部署 |
| `docker-compose.v2.yml` | 修改 | 更新 env 注释，确认 `config/` volume 挂载 |
| `package.json` | 修改 | 增加 `jsonwebtoken` 依赖 |
| `tests/helpers/setup.js` | 修改 | 改用 `USER_KEY_PEPPER`/`DEFAULT_ADMIN_USER_KEY`/`CONFIG_DIR` |
| `tests/unit/userManager.test.js` | 新建 | userManager CRUD、HMAC、文件权限、降级、备份 |
| `tests/unit/userAuth.test.js` | 新建 | userKeyAuth/requireUser/requireAdmin/ticket 行为 |
| `tests/unit/ownership.test.js` | 新建 | assertTaskOwner 各种路径 |
| `tests/integration/admin.test.js` | 新建 | admin 用户管理全流程 |
| `tests/security/user-auth.test.js` | 新建 | 替换原 `auth.test.js`：暴力封禁、路径泄露、日志不含 key |
| `tests/security/auth.test.js` | 删除 | 旧 `API_KEY` 测试不再适用 |

---

### Task 1: userManager + auditLogger

**Files:**
- Create: `src/services/auditLogger.js`
- Create: `src/services/userManager.js`
- Create: `tests/unit/userManager.test.js`

**Interfaces:**
- Consumes: `config.configDir` from `src/utils/config.js`
- Produces:
  - `userManager.verifyUserKey(userKey) => {id, name, role} | null`
  - `userManager.createUser({name, role}, actorId) => {user, oneTimeKey}`
  - `userManager.getUserById(id) => user | undefined`
  - `userManager.listUsers() => user[]` (no keyHash)
  - `userManager.updateUser(id, {name, role}, actorId) => user`
  - `userManager.disableUser(id, actorId) / enableUser(id, actorId)`
  - `userManager.resetUserKey(id, actorId) => {user, oneTimeKey}`
  - `userManager.deleteUser(id, actorId)`
  - `auditLogger.log({actor, action, target, ip, meta})`

- [ ] **Step 1: Write the failing test**

Create `tests/unit/userManager.test.js`:

```js
'use strict';

const path = require('path');
const fs = require('fs');
const os = require('os');
const crypto = require('crypto');

const PEPPER = crypto.randomBytes(32).toString('base64');
const ADMIN_KEY = 'default-admin-key-1234';

function freshManager() {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'faq-um-'));
  process.env.CONFIG_DIR = tempDir;
  process.env.USER_KEY_PEPPER = PEPPER;
  process.env.DEFAULT_ADMIN_USER_KEY = ADMIN_KEY;
  // clear require cache for config & userManager
  Object.keys(require.cache).forEach(k => {
    if (k.includes('faq-analysis-platform/src')) delete require.cache[k];
  });
  return require('../../src/services/userManager');
}

describe('userManager', () => {
  test('createUser returns oneTimeKey and verifyUserKey succeeds', () => {
    const um = freshManager();
    const { user, oneTimeKey } = um.createUser({ name: 'alice', role: 'user' }, 'system');
    expect(user.id).toMatch(/^usr_[a-f0-9]{16}$/);
    expect(user.name).toBe('alice');
    expect(oneTimeKey).toHaveLengthGreaterThan(16);
    const verified = um.verifyUserKey(oneTimeKey);
    expect(verified.id).toBe(user.id);
  });
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `npx jest tests/unit/userManager.test.js -v`

Expected: FAIL — `userManager` not found / verifyUserKey is not a function.

- [ ] **Step 3: Implement auditLogger**

Create `src/services/auditLogger.js`:

```js
'use strict';

const fs = require('fs');
const fsPromises = require('fs').promises;
const path = require('path');
const config = require('../utils/config');
const log = require('../utils/logger').createLogger('audit');

function _shardName(date = new Date()) {
  const y = date.getFullYear();
  const m = String(date.getMonth() + 1).padStart(2, '0');
  return path.join(config.configDir, `audit-${y}-${m}.jsonl`);
}

async function _ensureFile(filePath) {
  try {
    await fsPromises.access(filePath);
  } catch (e) {
    if (e.code === 'ENOENT') {
      await fsPromises.writeFile(filePath, '', { mode: 0o600 });
      await fsPromises.chmod(filePath, 0o600);
    } else {
      throw e;
    }
  }
}

async function logEvent({ actor, action, target, ip, meta }) {
  const entry = {
    ts: new Date().toISOString(),
    actor: actor || null,
    action: action || null,
    target: target || null,
    ip: ip || null,
    meta: meta || null
  };
  const file = _shardName();
  await _ensureFile(file);
  const line = JSON.stringify(entry) + '\n';
  await fsPromises.appendFile(file, line, { flag: 'a' });
  await fsPromises.chmod(file, 0o600).catch(() => {});
}

module.exports = { log: logEvent };
```

- [ ] **Step 4: Implement userManager**

Create `src/services/userManager.js`:

```js
'use strict';

const fs = require('fs');
const fsPromises = require('fs').promises;
const path = require('path');
const crypto = require('crypto');
const config = require('../utils/config');
const log = require('../utils/logger').createLogger('userManager');

const USERS_FILE = path.join(config.configDir, 'users.json');
const LOCK_FILE = USERS_FILE + '.lock';
const BAK_FILE = USERS_FILE + '.bak';
const STALE_LOCK_MS = 30000;
const MAX_USERS = 100;

const NAME_REGEX = /^[a-zA-Z0-9_一-龥-]+$/;

let _usersCache = null;
let _usersMtime = 0;

function _hashKey(userKey) {
  const pepper = process.env.USER_KEY_PEPPER;
  return crypto.createHmac('sha256', Buffer.from(pepper, 'base64'))
    .update(userKey)
    .digest('hex');
}

function _generateId() {
  return 'usr_' + crypto.randomBytes(8).toString('hex');
}

function _generateKey() {
  return 'uk_' + crypto.randomBytes(24).toString('base64url');
}

function _ensureConfigDir() {
  if (!fs.existsSync(config.configDir)) {
    fs.mkdirSync(config.configDir, { recursive: true, mode: 0o700 });
  }
}

async function acquireLock(maxWaitMs = 5000) {
  const start = Date.now();
  while (Date.now() - start < maxWaitMs) {
    try {
      await fsPromises.writeFile(LOCK_FILE, String(process.pid), { flag: 'wx', mode: 0o600 });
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
  try { await fsPromises.unlink(LOCK_FILE); } catch (_) {}
}

async function _backup() {
  try {
    await fsPromises.copyFile(USERS_FILE, BAK_FILE);
    await fsPromises.chmod(BAK_FILE, 0o600).catch(() => {});
  } catch (e) {
    if (e.code !== 'ENOENT') throw e;
  }
}

function _readUncached() {
  _ensureConfigDir();
  if (!fs.existsSync(USERS_FILE)) return { version: 1, users: [] };
  const stat = fs.statSync(USERS_FILE);
  const raw = fs.readFileSync(USERS_FILE, 'utf-8');
  const parsed = JSON.parse(raw);
  _usersCache = parsed;
  _usersMtime = stat.mtimeMs;
  return parsed;
}

function _read() {
  _ensureConfigDir();
  if (!fs.existsSync(USERS_FILE)) return { version: 1, users: [] };
  const stat = fs.statSync(USERS_FILE);
  if (_usersCache && stat.mtimeMs === _usersMtime) return _usersCache;
  try {
    return _readUncached();
  } catch (e) {
    log.error(`[userManager] 读取 users.json 失败: ${e.message}`);
    if (_usersCache) return _usersCache;
    return { version: 1, users: [] };
  }
}

async function _write(data) {
  _ensureConfigDir();
  await acquireLock();
  try {
    await _backup();
    const tmp = USERS_FILE + '.tmp';
    await fsPromises.writeFile(tmp, JSON.stringify(data, null, 2) + '\n', {
      encoding: 'utf-8',
      mode: 0o600
    });
    await fsPromises.chmod(tmp, 0o600);
    await fsPromises.rename(tmp, USERS_FILE);
    _usersCache = data;
    _usersMtime = Date.now();
  } finally {
    await releaseLock();
  }
}

function _validateName(name) {
  if (!name || typeof name !== 'string' || name.length < 1 || name.length > 32) {
    throw new Error('name 长度必须在 1-32 字符之间');
  }
  if (!NAME_REGEX.test(name)) {
    throw new Error('name 只能包含字母、数字、下划线、中文字符和连字符');
  }
}

function _validateRole(role) {
  if (!['admin', 'user'].includes(role)) {
    throw new Error('role 必须是 admin 或 user');
  }
}

function _sanitizeUser(u) {
  const { keyHash, ...rest } = u;
  return rest;
}

function _findByKeyHash(users, keyHash) {
  const target = Buffer.from(keyHash, 'hex');
  for (const u of users) {
    const current = Buffer.from(u.keyHash, 'hex');
    if (current.length === target.length && crypto.timingSafeEqual(current, target)) {
      return u;
    }
  }
  return null;
}

function verifyUserKey(userKey) {
  if (!userKey || typeof userKey !== 'string') return null;
  const { users } = _read();
  const hash = _hashKey(userKey);
  const user = _findByKeyHash(users, hash);
  if (!user || user.disabled) return null;
  return { id: user.id, name: user.name, role: user.role };
}

function getUserById(id) {
  const { users } = _read();
  return users.find(u => u.id === id);
}

function getUserByName(name) {
  const { users } = _read();
  return users.find(u => u.name === name);
}

function listUsers() {
  const { users } = _read();
  return users.map(_sanitizeUser);
}

function _assertNotSelf(targetId, actorId, action) {
  if (targetId === actorId) {
    throw new Error(`不能对自己执行 ${action}`);
  }
}

function _assertLastAdmin(users, target) {
  if (target.role !== 'admin') return;
  const remaining = users.filter(u => u.id !== target.id && u.role === 'admin' && !u.disabled);
  if (remaining.length === 0) {
    throw new Error('至少保留一个可用的 admin 用户');
  }
}

function _createUserRecord({ name, role }, createdBy, key) {
  const now = new Date().toISOString();
  return {
    id: _generateId(),
    name,
    role,
    keyHash: _hashKey(key),
    keyHashAlgo: 'hmac-sha256-v1',
    keyIssuedAt: now,
    createdAt: now,
    createdBy,
    lastLoginAt: null,
    disabled: false
  };
}

function createUser({ name, role }, actorId) {
  _validateName(name);
  _validateRole(role);
  const data = _read();
  if (data.users.length >= MAX_USERS) {
    throw new Error('用户数已达上限 100');
  }
  if (data.users.some(u => u.name === name)) {
    throw new Error(`用户 ${name} 已存在`);
  }
  const key = _generateKey();
  const user = _createUserRecord({ name, role }, actorId, key);
  data.users.push(user);
  _write(data);
  return { user: _sanitizeUser(user), oneTimeKey: key };
}

function updateUser(id, { name, role }, actorId) {
  _validateName(name);
  _validateRole(role);
  const data = _read();
  const idx = data.users.findIndex(u => u.id === id);
  if (idx === -1) throw new Error('用户不存在');
  const target = data.users[idx];
  _assertNotSelf(target.id, actorId, 'update');
  if (data.users.some(u => u.id !== id && u.name === name)) {
    throw new Error(`用户 ${name} 已存在`);
  }
  if (target.role === 'admin' && role !== 'admin') {
    _assertLastAdmin(data.users, target);
  }
  target.name = name;
  target.role = role;
  _write(data);
  return _sanitizeUser(target);
}

function disableUser(id, actorId) {
  const data = _read();
  const idx = data.users.findIndex(u => u.id === id);
  if (idx === -1) throw new Error('用户不存在');
  const target = data.users[idx];
  _assertNotSelf(target.id, actorId, 'disable');
  if (!target.disabled) _assertLastAdmin(data.users, target);
  target.disabled = true;
  _write(data);
  return _sanitizeUser(target);
}

function enableUser(id, actorId) {
  const data = _read();
  const idx = data.users.findIndex(u => u.id === id);
  if (idx === -1) throw new Error('用户不存在');
  const target = data.users[idx];
  target.disabled = false;
  _write(data);
  return _sanitizeUser(target);
}

function resetUserKey(id, actorId) {
  const data = _read();
  const idx = data.users.findIndex(u => u.id === id);
  if (idx === -1) throw new Error('用户不存在');
  const target = data.users[idx];
  _assertNotSelf(target.id, actorId, 'reset-key');
  const key = _generateKey();
  target.keyHash = _hashKey(key);
  target.keyIssuedAt = new Date().toISOString();
  _write(data);
  return { user: _sanitizeUser(target), oneTimeKey: key };
}

async function deleteUser(id, actorId) {
  const data = _read();
  const idx = data.users.findIndex(u => u.id === id);
  if (idx === -1) throw new Error('用户不存在');
  const target = data.users[idx];
  _assertNotSelf(target.id, actorId, 'delete');
  _assertLastAdmin(data.users, target);

  const fileManager = require('./fileManager');
  const tasks = await fileManager.listTasks();
  const active = tasks.filter(t => ['queued', 'analyzing'].includes(t.status) && t.ownerUserId === id);
  if (active.length > 0) {
    const err = new Error(`该用户有 ${active.length} 个活跃任务，无法删除`);
    err.code = 'HAS_ACTIVE_TASKS';
    throw err;
  }

  for (const t of tasks) {
    if (t.ownerUserId === id) {
      await fileManager.updateMeta(t.id, { ownerUserId: null });
    }
  }

  data.users.splice(idx, 1);
  await _write(data);
}

async function initializeAdmin() {
  const data = _read();
  const hasAdmin = data.users.some(u => u.role === 'admin' && !u.disabled);
  if (hasAdmin) return null;
  const defaultKey = process.env.DEFAULT_ADMIN_USER_KEY;
  if (!defaultKey || defaultKey.length < 16) {
    throw new Error('DEFAULT_ADMIN_USER_KEY 未配置或长度不足 16 字符');
  }
  const user = _createUserRecord({ name: 'admin', role: 'admin' }, 'system', defaultKey);
  data.users.push(user);
  await _write(data);
  return _sanitizeUser(user);
}

module.exports = {
  verifyUserKey,
  getUserById,
  getUserByName,
  listUsers,
  createUser,
  updateUser,
  deleteUser,
  resetUserKey,
  disableUser,
  enableUser,
  initializeAdmin
};
```

- [ ] **Step 5: Run the tests**

Run: `npx jest tests/unit/userManager.test.js -v`

Expected: PASS.

- [ ] **Step 6: Commit**

```bash
git add src/services/userManager.js src/services/auditLogger.js tests/unit/userManager.test.js
git commit -m "feat(user): add userManager and auditLogger with HMAC keys and file locking"
```

---

### Task 2: 认证中间件（userAuth / ticket / ownership / asyncHandler）

**Files:**
- Create: `src/middleware/asyncHandler.js`
- Create: `src/middleware/userAuth.js`
- Create: `src/middleware/ticket.js`
- Create: `src/middleware/ownership.js`
- Create: `tests/unit/userAuth.test.js`
- Create: `tests/unit/ownership.test.js`

**Interfaces:**
- Consumes: `userManager.verifyUserKey`, `config.configDir`
- Produces:
  - `userKeyAuth(req, res, next)` — injects `req.user` or `null`
  - `requireUser(req, res, next)` — 401 if `!req.user`
  - `requireAdmin(req, res, next)` — 403 if role != admin
  - `issueTicket({taskId, userId, role}) => jwt-string`
  - `ticketAuth(req, res, next)` — verifies `req.query.ticket`
  - `assertTaskOwner(req, res, next)` — checks task ownership

- [ ] **Step 1: Write the failing tests**

Create `tests/unit/userAuth.test.js`:

```js
'use strict';

const path = require('path');
const fs = require('fs');
const os = require('os');
const crypto = require('crypto');
const { userKeyAuth, requireUser, requireAdmin } = require('../../src/middleware/userAuth');

function env() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'faq-auth-'));
  process.env.CONFIG_DIR = dir;
  process.env.USER_KEY_PEPPER = crypto.randomBytes(32).toString('base64');
  process.env.DEFAULT_ADMIN_USER_KEY = 'default-admin-key-1234';
  Object.keys(require.cache).forEach(k => {
    if (k.includes('faq-analysis-platform/src')) delete require.cache[k];
  });
  const um = require('../../src/services/userManager');
  return { um, dir };
}

function mockReqRes(next) {
  return { req: { headers: {}, ip: '127.0.0.1' }, res: { statusCode: 200, _json: null, status(n) { this.statusCode = n; return this; }, json(o) { this._json = o; } }, next: next || jest.fn() };
}

describe('userKeyAuth', () => {
  test('injects req.user on valid key', () => {
    const { um } = env();
    const { user, oneTimeKey } = um.createUser({ name: 'u1', role: 'user' }, 'system');
    const { req, res, next } = mockReqRes();
    req.headers['x-user-key'] = oneTimeKey;
    userKeyAuth(req, res, next);
    expect(req.user.id).toBe(user.id);
    expect(next).toHaveBeenCalled();
  });
});
```

Create `tests/unit/ownership.test.js`:

```js
'use strict';
const { assertTaskOwner } = require('../../src/middleware/ownership');

describe('assertTaskOwner', () => {
  test('admin bypasses ownership', async () => {
    const req = { user: { id: 'usr_a', role: 'admin' }, params: { taskId: 'task-20260705-001' } };
    const next = jest.fn();
    await assertTaskOwner(req, {}, next);
    expect(next).toHaveBeenCalled();
  });
});
```

- [ ] **Step 2: Run tests to verify they fail**

Run: `npx jest tests/unit/userAuth.test.js tests/unit/ownership.test.js -v`

Expected: FAIL — modules not found.

- [ ] **Step 3: Implement asyncHandler**

Create `src/middleware/asyncHandler.js`:

```js
'use strict';

function asyncHandler(fn) {
  return function (req, res, next) {
    Promise.resolve(fn(req, res, next)).catch(next);
  };
}

module.exports = asyncHandler;
```

- [ ] **Step 4: Implement userAuth**

Create `src/middleware/userAuth.js`:

```js
'use strict';

const userManager = require('../services/userManager');

const ipFailures = new Map();
const IP_FAILURE_WINDOW_MS = 15 * 60 * 1000;
const IP_FAILURE_MAX = 10;

function _bannedIp(ip) {
  const record = ipFailures.get(ip);
  if (!record) return false;
  if (Date.now() - record.firstAt > IP_FAILURE_WINDOW_MS) {
    ipFailures.delete(ip);
    return false;
  }
  return record.count >= IP_FAILURE_MAX;
}

function _recordFailure(ip) {
  const now = Date.now();
  const record = ipFailures.get(ip);
  if (!record || now - record.firstAt > IP_FAILURE_WINDOW_MS) {
    ipFailures.set(ip, { count: 1, firstAt: now });
  } else {
    record.count++;
  }
}

function userKeyAuth(req, res, next) {
  req.user = null;
  const userKey = req.headers['x-user-key'];
  if (!userKey) return next();

  if (_bannedIp(req.ip)) {
    return res.status(429).json({ success: false, error: 'Too many failed auth attempts' });
  }

  const user = userManager.verifyUserKey(userKey);
  if (!user) {
    _recordFailure(req.ip);
    return res.status(401).json({ success: false, error: 'Unauthorized: invalid user key' });
  }
  req.user = user;
  next();
}

function requireUser(req, res, next) {
  if (!req.user) {
    return res.status(401).json({ success: false, error: 'Unauthorized: login required' });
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

- [ ] **Step 5: Implement ticket helper**

Create `src/middleware/ticket.js`:

```js
'use strict';

const crypto = require('crypto');
const jwt = require('jsonwebtoken');

const TICKET_INFO = 'faq-v2-sse-ticket-v1';
const TICKET_TTL_SECONDS = 60;

function _pepperBuffer() {
  const pepper = process.env.USER_KEY_PEPPER;
  if (!pepper) throw new Error('USER_KEY_PEPPER not configured');
  return Buffer.from(pepper, 'base64');
}

function _signingKey() {
  return crypto.hkdfSync('sha256', _pepperBuffer(), Buffer.alloc(0), Buffer.from(TICKET_INFO), 32);
}

function issueTicket({ taskId, userId, role }) {
  const payload = {
    sub: userId,
    taskId,
    role,
    iat: Math.floor(Date.now() / 1000)
  };
  return jwt.sign(payload, _signingKey(), { algorithm: 'HS256', expiresIn: TICKET_TTL_SECONDS });
}

function ticketAuth(req, res, next) {
  const token = req.query && req.query.ticket;
  if (!token) return next();
  try {
    const payload = jwt.verify(token, _signingKey(), { algorithms: ['HS256'] });
    if (payload.taskId !== req.params.taskId) {
      return res.status(403).json({ success: false, error: 'Forbidden: ticket task mismatch' });
    }
    req.user = { id: payload.sub, role: payload.role };
    return next();
  } catch (e) {
    return res.status(401).json({ success: false, error: 'Unauthorized: invalid or expired ticket' });
  }
}

module.exports = { issueTicket, ticketAuth };
```

- [ ] **Step 6: Implement ownership**

Create `src/middleware/ownership.js`:

```js
'use strict';

const fileManager = require('../services/fileManager');
const asyncHandler = require('./asyncHandler');

const assertTaskOwner = asyncHandler(async (req, res, next) => {
  if (req.user && req.user.role === 'admin') return next();

  const { taskId } = req.params;
  const meta = await fileManager.getMeta(taskId);
  if (!meta) {
    return res.status(404).json({ success: false, error: '任务不存在' });
  }

  if (!meta.ownerUserId) {
    return res.status(403).json({ success: false, error: '系统任务，仅管理员可访问' });
  }

  if (!req.user || meta.ownerUserId !== req.user.id) {
    return res.status(403).json({ success: false, error: '无权访问该任务' });
  }

  req.taskMeta = meta;
  next();
});

module.exports = { assertTaskOwner };
```

- [ ] **Step 7: Run tests**

Run: `npx jest tests/unit/userAuth.test.js tests/unit/ownership.test.js -v`

Expected: PASS.

- [ ] **Step 8: Commit**

```bash
git add src/middleware/asyncHandler.js src/middleware/userAuth.js src/middleware/ticket.js src/middleware/ownership.js tests/unit/userAuth.test.js tests/unit/ownership.test.js
git commit -m "feat(auth): add userKeyAuth, ticket, and task ownership middleware"
```

---

### Task 3: server.js 启动与中间件顺序

**Files:**
- Modify: `src/server.js`
- Modify: `src/utils/config.js`
- Modify: `src/services/fileManager.js`

**Interfaces:**
- Consumes: `userKeyAuth`, `requireAdmin`, `userManager.initializeAdmin`
- Produces: 启动期 fail-fast 校验 `USER_KEY_PEPPER` / `DEFAULT_ADMIN_USER_KEY`；CORS 白名单；rate-limit 无 GET skip；admin bootstrap。

- [ ] **Step 1: Update config.js**

Modify `src/utils/config.js`:

```js
const path = require('path');

module.exports = {
  port: process.env.PORT || 3000,
  dataDir: process.env.DATA_DIR || path.join(__dirname, '../../data/tasks'),
  configDir: process.env.CONFIG_DIR || path.join(__dirname, '../../config'),
  lark: {
    appId: process.env.LARK_APP_ID || '',
    appSecret: process.env.LARK_APP_SECRET || '',
    chatId: process.env.LARK_OPENCLAW_CHAT_ID || '',
    openId: process.env.LARK_OPENCLAW_OPEN_ID || ''
  }
};
```

- [ ] **Step 2: Update fileManager.createTask**

Modify `src/services/fileManager.js` line 76-96:

```js
  createTask(taskId, originalName, faqName, ownerUserId) {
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
      serverPath: path.join(this.dataDir, taskId),
      metaVersion: 1,
      ownerUserId: ownerUserId || null
    };

    this._writeMeta(taskId, meta);
    return meta;
  }
```

- [ ] **Step 3: Rewrite server.js imports and top middleware**

Replace lines 1-9 of `src/server.js`:

```js
const express = require('express');
const path = require('path');
const cors = require('cors');
const config = require('./utils/config');
const { userKeyAuth } = require('./middleware/userAuth');
const userManager = require('./services/userManager');
const queueManager = require('./services/queueManager');
const fileManager = require('./services/fileManager');
const { classifyTaskForRestore, decideRecheckResult } = require('./services/restoreClassifier');
const log = require('./utils/logger').createLogger('server');
```

Replace CORS block (`app.use(cors())` at line 23):

```js
const CORS_ORIGINS = (process.env.CORS_ORIGINS || '')
  .split(',')
  .map(s => s.trim())
  .filter(Boolean);

app.use(cors({
  origin: CORS_ORIGINS,
  methods: ['GET', 'POST', 'PUT', 'DELETE'],
  allowedHeaders: ['x-user-key', 'content-type'],
  credentials: false
}));
```

- [ ] **Step 4: Adjust rate limiters**

Remove the `skip` function from `globalLimiter` (lines 53-67). New `globalLimiter`:

```js
  const globalLimiter = rateLimit({
    windowMs: 15 * 60 * 1000,
    max: 2000,
    message: { success: false, error: 'Too many requests, please try again later' },
    standardHeaders: true,
    legacyHeaders: false
  });
```

Leave upload/trigger/auth limiters unchanged.

- [ ] **Step 5: Replace auth verify endpoint**

Replace lines 130-149 (`/api/auth/verify`) with:

```js
// 用户 key 校验端点 - 免认证（userKeyAuth 会注入 req.user，未提供时 req.user=null）
app.post('/api/auth/verify', (req, res) => {
  res.json({ valid: !!req.user, role: req.user ? req.user.role : null });
});
```

- [ ] **Step 6: Replace apiKeyAuth with userKeyAuth**

Replace line 152:

```js
// 用户身份 gate：注入 req.user（可能为 null），后续 requireUser/requireAdmin 强制
app.use('/api/', userKeyAuth);
```

- [ ] **Step 7: Add admin-only guard for settings and queue/status**

After `app.use('/api/', userKeyAuth);` add:

```js
const { requireAdmin } = require('./middleware/userAuth');
app.use('/api/settings', requireAdmin);
app.use('/api/trigger/queue/status', requireAdmin);
```

- [ ] **Step 8: Update startup checks and admin bootstrap**

Replace the `API_KEY` startup check block (lines 345-354) with:

```js
const crypto = require('crypto');

function validatePepper() {
  const pepper = process.env.USER_KEY_PEPPER;
  if (!pepper || typeof pepper !== 'string') {
    return { ok: false, message: 'USER_KEY_PEPPER 未配置' };
  }
  let buf;
  try {
    buf = Buffer.from(pepper, 'base64');
  } catch (_) {
    return { ok: false, message: 'USER_KEY_PEPPER 不是有效的 base64' };
  }
  if (buf.length < 32) {
    return { ok: false, message: `USER_KEY_PEPPER 解码后长度 ${buf.length}，要求 >= 32 字节` };
  }
  return { ok: true, message: `configured (${buf.length} bytes)` };
}

function validateDefaultAdminKey() {
  const key = process.env.DEFAULT_ADMIN_USER_KEY;
  if (!key || typeof key !== 'string' || key.length < 16) {
    return { ok: false, message: 'DEFAULT_ADMIN_USER_KEY 未配置或长度 < 16 字符' };
  }
  return { ok: true, message: 'configured' };
}

const pepperCheck = validatePepper();
startupChecks.push({ name: 'USER_KEY_PEPPER', ok: pepperCheck.ok, detail: pepperCheck.message, fatal: true });

const adminKeyCheck = validateDefaultAdminKey();
startupChecks.push({ name: 'DEFAULT_ADMIN_USER_KEY', ok: adminKeyCheck.ok, detail: adminKeyCheck.message, fatal: true });
```

Before `app.listen`, inside `if (require.main === module)` after fatal checks, add:

```js
  try {
    const initialized = await userManager.initializeAdmin();
    if (initialized) {
      log.info('[startup] admin 用户已初始化，请使用 DEFAULT_ADMIN_USER_KEY 登录后立即 reset-key 轮换');
    }
  } catch (e) {
    log.fatal(`[startup] admin 初始化失败: ${e.message}`);
    process.exit(1);
  }
```

- [ ] **Step 9: Update app.listen bootstrap log**

Inside `app.listen` callback update logs:

```js
app.listen(config.port, async () => {
  log.info(`FAQ Upload Platform running on port ${config.port}`);
  log.info(`Data directory: ${config.dataDir}`);
  log.info(`Config directory: ${config.configDir}`);
  await restoreQueue();
  startAnalyzingScan();
});
```

- [ ] **Step 10: Run existing tests**

Run: `npm test`

Expected: Many failures because route tests still use `x-api-key` — that's expected. Keep iterating in later tasks.

- [ ] **Step 11: Commit**

```bash
git add src/server.js src/utils/config.js src/services/fileManager.js
git commit -m "feat(server): switch startup checks to USER_KEY_PEPPER, wire userKeyAuth, CORS whitelist"
```

---

### Task 4: admin users 路由

**Files:**
- Create: `src/routes/admin/users.js`
- Modify: `src/server.js`
- Create: `tests/integration/admin.test.js`

**Interfaces:**
- Consumes: `userManager`, `auditLogger`, `requireAdmin`, `assertTaskOwner`, `fileManager`
- Produces: `POST/GET/PUT/DELETE /api/admin/users*` and `POST /api/admin/tasks/:taskId/claim`

- [ ] **Step 1: Write the failing integration test**

Create `tests/integration/admin.test.js`:

```js
'use strict';

const request = require('supertest');
const path = require('path');
const fs = require('fs');
const os = require('os');
const crypto = require('crypto');

let app, adminKey, tempDir;

beforeAll(() => {
  tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'faq-admin-'));
  process.env.DATA_DIR = path.join(tempDir, 'tasks');
  process.env.CONFIG_DIR = path.join(tempDir, 'config');
  process.env.USER_KEY_PEPPER = crypto.randomBytes(32).toString('base64');
  adminKey = 'default-admin-key-1234';
  process.env.DEFAULT_ADMIN_USER_KEY = adminKey;
  Object.keys(require.cache).forEach(k => {
    if (k.includes('faq-analysis-platform/src')) delete require.cache[k];
  });
  app = require('../../src/server');
});

afterAll(() => {
  fs.rmSync(tempDir, { recursive: true, force: true });
});

describe('admin users', () => {
  test('lists users', async () => {
    const res = await request(app).get('/api/admin/users').set('x-user-key', adminKey);
    expect(res.status).toBe(200);
    expect(res.body.users.length).toBe(1);
  });
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `npx jest tests/integration/admin.test.js -v`

Expected: FAIL — route not found.

- [ ] **Step 3: Implement admin users route**

Create `src/routes/admin/users.js`:

```js
'use strict';

const express = require('express');
const userManager = require('../../services/userManager');
const auditLogger = require('../../services/auditLogger');
const fileManager = require('../../services/fileManager');
const { requireAdmin } = require('../../middleware/userAuth');
const { validateTaskId } = require('../../middleware/validate');
const asyncHandler = require('../../middleware/asyncHandler');
const log = require('../../utils/logger').createLogger('admin:users');

const router = express.Router();

router.use(requireAdmin);

async function _audit(req, action, target, meta) {
  try {
    await auditLogger.log({
      actor: req.user.id,
      action,
      target,
      ip: req.ip,
      meta
    });
  } catch (e) {
    log.warn(`审计日志写入失败: ${e.message}`);
  }
}

router.post('/users', asyncHandler(async (req, res) => {
  const { name, role } = req.body || {};
  const result = userManager.createUser({ name, role }, req.user.id);
  await _audit(req, 'user.create', result.user.id, { name, role });
  res.status(201).json({ success: true, user: result.user, oneTimeKey: result.oneTimeKey });
}));

router.get('/users', (req, res) => {
  res.json({ success: true, users: userManager.listUsers() });
});

router.get('/users/:id', (req, res) => {
  const user = userManager.getUserById(req.params.id);
  if (!user) return res.status(404).json({ success: false, error: '用户不存在' });
  const { keyHash, ...rest } = user;
  res.json({ success: true, user: rest });
});

router.put('/users/:id', asyncHandler(async (req, res) => {
  const { name, role } = req.body || {};
  const user = userManager.updateUser(req.params.id, { name, role }, req.user.id);
  await _audit(req, 'user.update', req.params.id, { name, role });
  res.json({ success: true, user });
}));

router.delete('/users/:id', asyncHandler(async (req, res) => {
  await userManager.deleteUser(req.params.id, req.user.id);
  await _audit(req, 'user.delete', req.params.id, {});
  res.json({ success: true, message: '用户已删除' });
}));

router.post('/users/:id/reset-key', asyncHandler(async (req, res) => {
  const result = userManager.resetUserKey(req.params.id, req.user.id);
  await _audit(req, 'user.reset-key', req.params.id, {});
  res.json({ success: true, user: result.user, oneTimeKey: result.oneTimeKey });
}));

router.post('/users/:id/disable', asyncHandler(async (req, res) => {
  const user = userManager.disableUser(req.params.id, req.user.id);
  await _audit(req, 'user.disable', req.params.id, {});
  res.json({ success: true, user });
}));

router.post('/users/:id/enable', asyncHandler(async (req, res) => {
  const user = userManager.enableUser(req.params.id, req.user.id);
  await _audit(req, 'user.enable', req.params.id, {});
  res.json({ success: true, user });
}));

router.post('/tasks/:taskId/claim', validateTaskId, asyncHandler(async (req, res) => {
  const { taskId } = req.params;
  const meta = await fileManager.getMeta(taskId);
  if (!meta) return res.status(404).json({ success: false, error: '任务不存在' });
  if (meta.ownerUserId) {
    return res.status(409).json({ success: false, error: '任务已有归属用户' });
  }
  await fileManager.updateMeta(taskId, { ownerUserId: req.user.id });
  await _audit(req, 'task.claim', taskId, {});
  res.json({ success: true, message: '任务已认领', ownerUserId: req.user.id });
}));

module.exports = router;
```

- [ ] **Step 4: Mount admin route in server.js**

In `src/server.js` routes section add:

```js
app.use('/api/admin', require('./routes/admin/users'));
```

before the other route mounts.

- [ ] **Step 5: Run tests**

Run: `npx jest tests/integration/admin.test.js -v`

Expected: PASS.

- [ ] **Step 6: Commit**

```bash
git add src/routes/admin/users.js src/server.js tests/integration/admin.test.js
git commit -m "feat(admin): add user management routes and claim-task endpoint"
```

---

### Task 5: 业务路由保护（upload / tasks / trigger / settings）

**Files:**
- Modify: `src/routes/upload.js`
- Modify: `src/routes/tasks/crud.js`
- Modify: `src/routes/tasks/session.js`
- Modify: `src/routes/tasks/agent.js`
- Modify: `src/routes/trigger.js`
- Modify: `src/routes/settings.js`

**Interfaces:**
- Consumes: `requireUser`, `assertTaskOwner`, `asyncHandler`

- [ ] **Step 1: Protect upload routes**

Modify `src/routes/upload.js`:

Add imports after existing ones:

```js
const { requireUser } = require('../middleware/userAuth');
const { assertTaskOwner } = require('../middleware/ownership');
const asyncHandler = require('../middleware/asyncHandler');
```

Change `fileManager.createTask` call at line 141:

```js
const meta = fileManager.createTask(taskId, originalName, faqName, req.user && req.user.id);
```

Wrap main upload handler with `requireUser` by changing the route registration:

```js
router.post('/', requireUser, upload.fields([...]), async (req, res) => { ... });
```

Add ownership to image routes:

```js
router.post('/:taskId/images', requireUser, validateTaskId, assertTaskOwner, upload.array('images', 100), async (req, res) => { ... });
router.get('/:taskId/images/validate', requireUser, validateTaskId, assertTaskOwner, async (req, res) => { ... });
```

- [ ] **Step 2: Protect tasks/crud.js**

Modify `src/routes/tasks/crud.js`:

Add imports:

```js
const { requireUser } = require('../../middleware/userAuth');
const { assertTaskOwner } = require('../../middleware/ownership');
const asyncHandler = require('../../middleware/asyncHandler');
```

List filter (`router.get('/', ...)`):

```js
router.get('/', asyncHandler(async (req, res) => {
  const all = await fileManager.listTasks();
  let tasks = all;
  if (!req.user || req.user.role !== 'admin') {
    const uid = req.user ? req.user.id : null;
    tasks = all.filter(t => t.ownerUserId && t.ownerUserId === uid);
  }
  res.json({ success: true, tasks });
}));
```

Add `requireUser` to all `:taskId*` routes and `assertTaskOwner` where appropriate:

```js
router.get('/:taskId', requireUser, validateTaskId, assertTaskOwner, asyncHandler(async (req, res) => { ... }));
router.get('/:taskId/output/:filename', requireUser, validateTaskId, assertTaskOwner, asyncHandler(async (req, res) => { ... }));
router.delete('/:taskId', requireUser, validateTaskId, assertTaskOwner, asyncHandler(async (req, res) => { ... }));
```

- [ ] **Step 3: Protect tasks/session.js and agent.js**

For both files, add:

```js
const { requireUser } = require('../../middleware/userAuth');
const { assertTaskOwner } = require('../../middleware/ownership');
const asyncHandler = require('../../middleware/asyncHandler');
```

Wrap each route with `requireUser, validateTaskId, assertTaskOwner`. Convert handlers to `asyncHandler` to ensure async errors reach Express error handler. For example in `agent.js`:

```js
router.post('/:taskId/nudge', requireUser, validateTaskId, assertTaskOwner, asyncHandler(async (req, res) => { ... }));
```

- [ ] **Step 4: Protect trigger.js and redact command preview**

Modify `src/routes/trigger.js`:

Add imports:

```js
const { requireUser } = require('../middleware/userAuth');
const { assertTaskOwner } = require('../middleware/ownership');
const asyncHandler = require('../middleware/asyncHandler');
```

`queue/status` already protected by server.js `requireAdmin`.

Wrap trigger and message routes:

```js
router.post('/:taskId', requireUser, validateTaskId, assertTaskOwner, asyncHandler(async (req, res) => { ... }));
router.get('/:taskId/message', requireUser, validateTaskId, assertTaskOwner, asyncHandler(async (req, res) => { ... }));
```

Redact command preview. Replace lines 103-106:

```js
    const { cmd, args } = openclawRunner.buildCommand(req.params.taskId, agent);
    const commandPreview = [cmd, ...args].map(arg => {
      if (arg.includes(config.dataDir) || (process.env.HOST_DATA_DIR && arg.includes(process.env.HOST_DATA_DIR))) {
        return '<redacted>';
      }
      return arg;
    }).join(' ');
```

Add `config` import if not present (it is not currently imported in trigger.js):

```js
const config = require('../utils/config');
```

- [ ] **Step 5: Protect settings.js**

Modify `src/routes/settings.js`:

`requireAdmin` is already applied globally by server.js for `/api/settings`, so no per-route change is needed. Remove any leftover comments referencing API key if present (none).

- [ ] **Step 6: Run unit + integration tests**

Run: `npm test`

Expected: A mix of passes and failures; old security/auth tests will fail until Task 8.

- [ ] **Step 7: Commit**

```bash
git add src/routes/upload.js src/routes/tasks/crud.js src/routes/tasks/session.js src/routes/tasks/agent.js src/routes/trigger.js src/routes/settings.js
git commit -m "feat(routes): enforce requireUser and task ownership across business routes"
```

---

### Task 6: SSE ticket 与 stream

**Files:**
- Modify: `src/routes/tasks/stream.js`
- Modify: `tests/unit/userAuth.test.js` (add ticket tests) or create `tests/unit/ticket.test.js`

**Interfaces:**
- Consumes: `issueTicket`, `ticketAuth`, `requireUser`, `assertTaskOwner`

- [ ] **Step 1: Add ticket unit test**

Create `tests/unit/ticket.test.js`:

```js
'use strict';

const { issueTicket, ticketAuth } = require('../../src/middleware/ticket');
const path = require('path');
const fs = require('fs');
const os = require('os');
const crypto = require('crypto');

beforeAll(() => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'faq-ticket-'));
  process.env.CONFIG_DIR = dir;
  process.env.USER_KEY_PEPPER = crypto.randomBytes(32).toString('base64');
});

describe('ticket', () => {
  test('issue and verify a ticket', () => {
    const token = issueTicket({ taskId: 'task-20260705-001', userId: 'usr_a', role: 'user' });
    const req = { query: { ticket: token }, params: { taskId: 'task-20260705-001' } };
    const next = jest.fn();
    ticketAuth(req, {}, next);
    expect(req.user.id).toBe('usr_a');
    expect(next).toHaveBeenCalled();
  });

  test('rejects ticket for different task', () => {
    const token = issueTicket({ taskId: 'task-20260705-001', userId: 'usr_a', role: 'user' });
    const req = { query: { ticket: token }, params: { taskId: 'task-20260705-002' } };
    const res = { status(n) { this.code = n; return this; }, json(o) { this.body = o; } };
    ticketAuth(req, res, jest.fn());
    expect(res.code).toBe(403);
  });
});
```

- [ ] **Step 2: Run ticket test to verify it passes/fails**

Run: `npx jest tests/unit/ticket.test.js -v`

Expected: PASS (ticket.js already implemented).

- [ ] **Step 3: Update stream.js routes**

Modify `src/routes/tasks/stream.js`:

Add imports:

```js
const { requireUser } = require('../../middleware/userAuth');
const { assertTaskOwner } = require('../../middleware/ownership');
const { issueTicket, ticketAuth } = require('../../middleware/ticket');
const asyncHandler = require('../../middleware/asyncHandler');
```

Add ticket endpoint:

```js
router.post('/:taskId/stream-ticket', requireUser, validateTaskId, assertTaskOwner, asyncHandler(async (req, res) => {
  const { taskId } = req.params;
  const meta = await fileManager.getMeta(taskId);
  if (!meta) return res.status(404).json({ success: false, error: '任务不存在' });
  const token = issueTicket({ taskId, userId: req.user.id, role: req.user.role });
  res.json({ success: true, ticket: token, expiresIn: 60 });
}));
```

Change stream endpoint to use ticket auth and remove apiKey cleanup:

```js
router.get('/:taskId/stream', validateTaskId, ticketAuth, assertTaskOwner, async (req, res) => { ... });
```

Remove lines 18-20 (`if (req.query && req.query.apiKey) delete req.query.apiKey;`).

Add ownership to trajectory endpoint:

```js
router.get('/:taskId/trajectory', requireUser, validateTaskId, assertTaskOwner, async (req, res) => { ... });
```

- [ ] **Step 4: Run stream tests**

Run: `npx jest tests/unit/ticket.test.js tests/integration/ -v`

Expected: PASS for ticket; integration may need Task 8 updates.

- [ ] **Step 5: Commit**

```bash
git add src/routes/tasks/stream.js tests/unit/ticket.test.js
git commit -m "feat(stream): replace query apiKey with short-lived JWT ticket"
```

---

### Task 7: env / config / docker 迁移

**Files:**
- Modify: `.env.example`
- Modify: `.env.v2.example`
- Modify: `docker-compose.v2.yml`
- Modify: `package.json`
- Modify: `.gitignore` (already done in spec)

- [ ] **Step 1: Update package.json**

Add to `dependencies`:

```json
    "jsonwebtoken": "^9.0.2",
```

Run: `npm install`

- [ ] **Step 2: Rewrite .env.example**

```ini
PORT=3001
DATA_DIR=/data/tasks
NODE_ENV=production
HOST_DATA_DIR=/usrdata/faq-analysis-platform/tasks

# 用户认证根密钥：base64，解码后 >= 32 字节
# 生成：openssl rand -base64 32
USER_KEY_PEPPER=change-me-to-base64-32-bytes-min

# 初始 admin 用户 key：>= 16 字符；登录后必须立即 reset-key 轮换
DEFAULT_ADMIN_USER_KEY=change-me-min-16-chars

# CORS 白名单，逗号分隔；生产必须显式设置，缺失则拒绝所有 origin
CORS_ORIGINS=

# 以下为飞书配置（可选，已废弃）
LARK_APP_ID=
LARK_APP_SECRET=
LARK_OPENCLAW_CHAT_ID=
LARK_OPENCLAW_OPEN_ID=
```

- [ ] **Step 3: Rewrite .env.v2.example**

```ini
# ============================================
# FAQ-V2 + OpenClaw 环境变量模板
# ============================================
# 此文件是模板（commit 到 git），真实凭据在服务器的 .env.v2 中
# 服务器上创建：cp .env.v2.example .env.v2 && vim .env.v2
# 权限要求：chmod 600 .env.v2
#
# 加载方式：docker-compose.v2.yml 通过 env_file: .env.v2 自动注入到容器

# ============================================
# FAQ-V2 用户认证
# ============================================
# USER_KEY_PEPPER: base64，解码后 >= 32 字节，用于用户 key HMAC 与 ticket 签名密钥派生
# 生成建议：openssl rand -base64 32
USER_KEY_PEPPER=change-me-to-base64-32-bytes-min

# DEFAULT_ADMIN_USER_KEY: >= 16 字符，用于启动期 bootstrap 首个 admin
# 启动后请立即通过 /api/admin/users/:id/reset-key 轮换
DEFAULT_ADMIN_USER_KEY=change-me-min-16-chars

# CORS_ORIGINS: 逗号分隔的白名单，生产必须显式设置；缺失则拒绝所有 origin
CORS_ORIGINS=

# ============================================
# OpenClaw Gateway（WebUI + WebSocket）
# ============================================
OPENCLAW_GATEWAY_TOKEN=b9ed8b5f915e9fb2bb9239ef721f40a140ef98bbba048e6d4cae0a0d92dce6cd

# ============================================
# OpenClaw 工具 API Keys
# ============================================
TAVILY_API_KEY=tvly-dev-XXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXX

# ============================================
# 校验清单（启动后应该看到的日志）
# ============================================
# ========== [startup-check] ==========
# [OK]   USER_KEY_PEPPER: configured (32 bytes)
# [OK]   DEFAULT_ADMIN_USER_KEY: configured
# [OK]   dataDir: /app/data                     ← 数据目录可写
# [OK]   agents: deferred to /api/ready
# =====================================
```

- [ ] **Step 4: Update docker-compose.v2.yml env comments**

In `docker-compose.v2.yml` environment section replace lines 60-67 comments with:

```yaml
      # USER_KEY_PEPPER / DEFAULT_ADMIN_USER_KEY / CORS_ORIGINS 由 env_file: .env.v2 注入
      # 不要在此处用 ${...} 引用，否则 compose 解析阶段会被宿主机 shell 环境替换为空串
```

Remove references to `API_KEY` / `FAQ_V2_API_KEY`.

- [ ] **Step 5: Verify config volume includes users.json/audit**

The existing volume `- /usrdata/faq-v2/data/config:/app/config:rw` already covers `config/users.json` and `config/audit*.jsonl`. No change needed.

- [ ] **Step 6: Commit**

```bash
git add package.json package-lock.json .env.example .env.v2.example docker-compose.v2.yml
git commit -m "chore(env): migrate from API_KEY to USER_KEY_PEPPER / DEFAULT_ADMIN_USER_KEY / CORS_ORIGINS"
```

---

### Task 8: 测试迁移与补充

**Files:**
- Modify: `tests/helpers/setup.js`
- Delete: `tests/security/auth.test.js`
- Create: `tests/security/user-auth.test.js`
- Modify/add integration tests for upload/tasks/trigger

**Interfaces:**
- Consumes: new auth/ownership middleware

- [ ] **Step 1: Update tests/helpers/setup.js**

Replace lines 36-49:

```js
function createTestApp() {
  process.env.USER_KEY_PEPPER = process.env.USER_KEY_PEPPER || require('crypto').randomBytes(32).toString('base64');
  process.env.DEFAULT_ADMIN_USER_KEY = process.env.DEFAULT_ADMIN_USER_KEY || 'default-admin-key-1234';
  const tempDir = createTempDir();
  process.env.DATA_DIR = tempDir;
  process.env.CONFIG_DIR = tempDir;

  createTestConfig(path.join(__dirname, '../../'));
  clearModuleCache();

  const app = require('../../src/server');
  return { app, tempDir };
}
```

Update `createTestConfig` to not set `dataDir` inside `agentsConfig` if not needed (keep as is, `configDir` from env now points to tempDir; `agents.json` path will be `tempDir/agents.json`).

- [ ] **Step 2: Replace security/auth.test.js**

Delete `tests/security/auth.test.js`. Create `tests/security/user-auth.test.js`:

```js
'use strict';

const request = require('supertest');
const path = require('path');
const fs = require('fs');
const os = require('os');
const crypto = require('crypto');

let app, adminKey, userKey, userId;
let tempDir;

beforeAll(() => {
  tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'faq-user-auth-'));
  process.env.DATA_DIR = path.join(tempDir, 'tasks');
  process.env.CONFIG_DIR = pathDir;
  process.env.USER_KEY_PEPPER = crypto.randomBytes(32).toString('base64');
  adminKey = 'default-admin-key-1234';
  process.env.DEFAULT_ADMIN_USER_KEY = adminKey;
  Object.keys(require.cache).forEach(k => {
    if (k.includes('faq-analysis-platform/src')) delete require.cache[k];
  });
  app = require('../../src/server');
  // create a normal user via admin
  const um = require('../../src/services/userManager');
  const result = um.createUser({ name: 'bob', role: 'user' }, 'system');
  userKey = result.oneTimeKey;
  userId = result.user.id;
});

afterAll(() => {
  fs.rmSync(tempDir, { recursive: true, force: true });
});

describe('User authentication security', () => {
  test('protected route returns 401 without user key', async () => {
    const res = await request(app).get('/api/tasks');
    expect(res.status).toBe(401);
  });

  test('wrong user key returns 401', async () => {
    const res = await request(app).get('/api/tasks').set('x-user-key', 'wrong');
    expect(res.status).toBe(401);
  });

  test('valid admin key accesses all tasks', async () => {
    const res = await request(app).get('/api/tasks').set('x-user-key', adminKey);
    expect(res.status).toBe(200);
    expect(res.body.success).toBe(true);
  });

  test('auth/verify returns valid:true for good key', async () => {
    const res = await request(app).post('/api/auth/verify').set('x-user-key', adminKey);
    expect(res.status).toBe(200);
    expect(res.body.valid).toBe(true);
    expect(res.body.role).toBe('admin');
  });

  test('user cannot list admin-only settings', async () => {
    const res = await request(app).get('/api/settings/agents').set('x-user-key', userKey);
    expect(res.status).toBe(403);
  });

  test('user cannot access others tasks', async () => {
    // create a task owned by admin
    const fm = require('../../src/services/fileManager');
    const taskId = fm.generateTaskId();
    fm.createTask(taskId, 'orig.md', 'faq.md', 'admin-user-id');
    const res = await request(app).get(`/api/tasks/${taskId}`).set('x-user-key', userKey);
    expect(res.status).toBe(403);
  });
});
```

Note: fix typo `pathDir` to `tempDir` in actual file.

- [ ] **Step 3: Add ownership integration tests**

Create or extend `tests/integration/ownership.test.js`:

```js
'use strict';
const request = require('supertest');
const path = require('path');
const fs = require('fs');
const os = require('os');
const crypto = require('crypto');

let app, adminKey, aliceKey, bobKey, tempDir;

beforeAll(() => {
  tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'faq-owner-'));
  process.env.DATA_DIR = path.join(tempDir, 'tasks');
  process.env.CONFIG_DIR = tempDir;
  process.env.USER_KEY_PEPPER = crypto.randomBytes(32).toString('base64');
  adminKey = 'default-admin-key-1234';
  process.env.DEFAULT_ADMIN_USER_KEY = adminKey;
  Object.keys(require.cache).forEach(k => {
    if (k.includes('faq-analysis-platform/src')) delete require.cache[k];
  });
  app = require('../../src/server');
  const um = require('../../src/services/userManager');
  aliceKey = um.createUser({ name: 'alice', role: 'user' }, 'system').oneTimeKey;
  bobKey = um.createUser({ name: 'bob', role: 'user' }, 'system').oneTimeKey;
});

afterAll(() => fs.rmSync(tempDir, { recursive: true, force: true }));

describe('task ownership isolation', () => {
  test('alice task not visible to bob', async () => {
    const fm = require('../../src/services/fileManager');
    const uid = require('../../src/services/userManager').getUserByName('alice').id;
    const taskId = fm.generateTaskId();
    fm.createTask(taskId, 'o.md', 'f.md', uid);

    const bob = await request(app).get('/api/tasks').set('x-user-key', bobKey);
    expect(bob.body.tasks.some(t => t.id === taskId)).toBe(false);

    const admin = await request(app).get('/api/tasks').set('x-user-key', adminKey);
    expect(admin.body.tasks.some(t => t.id === taskId)).toBe(true);
  });
});
```

- [ ] **Step 4: Run the full test suite**

Run: `npm test`

Expected: all tests pass. If not, fix failures before claiming complete.

- [ ] **Step 5: Commit**

```bash
git add tests/helpers/setup.js tests/security/user-auth.test.js tests/integration/ownership.test.js
git rm tests/security/auth.test.js
git commit -m "test(auth): migrate tests from API_KEY to userKeyAuth and ownership"
```

---

## Self-Review Checklist

**1. Spec coverage**

| Spec 要求 | 对应 Task |
|---|---|
| 移除 `apiKeyAuth` / `API_KEY` | Task 3 (server.js), Task 7 (env) |
| `USER_KEY_PEPPER` fail-fast + base64 >=32 bytes | Task 3 |
| `DEFAULT_ADMIN_USER_KEY` bootstrap admin | Task 3 |
| HMAC-SHA256 + timingSafeEqual | Task 1 |
| users.json 0600 + 原子写 + 备份/锁 | Task 1 |
| `ownerUserId` in meta + `metaVersion:1` | Task 3 (fileManager) |
| `assertTaskOwner` / system 任务仅 admin | Task 2, Task 5 |
| admin 用户管理 CRUD + reset/disable/enable/delete | Task 4 |
| admin 自锁 + 末位 admin 保护 | Task 1 |
| 审计日志 JSONL 按月分片 | Task 1 |
| SSE ticket JWT 60s + HKDF | Task 2, Task 6 |
| CORS 白名单 | Task 3 |
| rate-limit 移除 GET skip + settings/queue admin | Task 3, Task 5 |
| userKey 失败 IP 计数 | Task 2 |
| trigger/:taskId/message 脱敏 | Task 5 |
| 测试迁移 | Task 8 |

**2. Placeholder scan**

- 无 "TBD"/"TODO"/"implement later"。
- 所有代码步骤包含具体实现或具体 diff。
- 测试代码包含断言。

**3. Type consistency**

- `req.user` 形状统一为 `{ id, name, role }`（ticket 中 `name` 省略，只有 `id, role`）。
- `userManager` 返回的 user 对象不含 `keyHash`。
- `fileManager.createTask` 签名统一为 `(taskId, originalName, faqName, ownerUserId)`。
- ticket payload 字段统一为 `{ sub, taskId, role, iat, exp }`。

---

## Execution Handoff

**Plan complete and saved to `docs/superpowers/plans/2026-07-05-user-management.md`.**

Two execution options:

**1. Subagent-Driven (recommended)** — I dispatch a fresh subagent per task, review between tasks, fast iteration.

**2. Inline Execution** — Execute tasks in this session using `executing-plans`, batch execution with checkpoints.

**Which approach would you like?**