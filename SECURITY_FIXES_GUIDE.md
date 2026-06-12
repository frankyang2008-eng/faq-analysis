# FAQ 分析平台 - 安全修复指南

## 概述

本指南提供了针对安全评估中发现的所有问题的具体修复步骤和代码示例。

---

## P0 级别修复 (立即执行)

### P0.1 修复路径遍历漏洞

**文件:** `src/services/fileManager.js`

**当前代码:**
```javascript
getOutputContent(taskId, filename) {
  const filePath = path.join(this.dataDir, taskId, 'output', filename);
  if (!fs.existsSync(filePath)) return null;
  return fs.readFileSync(filePath, 'utf-8');
}
```

**修复代码:**
```javascript
getOutputContent(taskId, filename) {
  // 验证 taskId 格式
  if (!this._isValidTaskId(taskId)) {
    throw new Error('Invalid taskId format');
  }
  
  // 基础目录
  const baseDir = path.resolve(this.dataDir, taskId, 'output');
  
  // 构造目标路径
  const filePath = path.resolve(baseDir, filename);
  
  // 确保 filePath 在 baseDir 内（防止路径遍历）
  if (!filePath.startsWith(baseDir + path.sep) && filePath !== baseDir) {
    throw new Error('Access denied: file outside allowed directory');
  }
  
  if (!fs.existsSync(filePath)) return null;
  return fs.readFileSync(filePath, 'utf-8');
}

_isValidTaskId(taskId) {
  // taskId 格式: task-YYYYMMDD-NNN
  return /^task-\d{8}-\d{3}$/.test(taskId);
}
```

---

### P0.2 添加 API 认证和授权

**创建认证中间件:** `src/middleware/auth.js`

```javascript
const jwt = require('jsonwebtoken');

const SECRET_KEY = process.env.JWT_SECRET || 'your-secret-key-change-in-production';

function generateToken(userId) {
  return jwt.sign({ userId }, SECRET_KEY, { expiresIn: '24h' });
}

function authMiddleware(req, res, next) {
  const token = req.headers['authorization']?.split(' ')[1];
  
  if (!token) {
    return res.status(401).json({ error: 'Unauthorized: missing token' });
  }
  
  try {
    const decoded = jwt.verify(token, SECRET_KEY);
    req.user = decoded;
    next();
  } catch (err) {
    return res.status(401).json({ error: 'Unauthorized: invalid token' });
  }
}

module.exports = { generateToken, authMiddleware };
```

**应用到 server.js:**
```javascript
const { authMiddleware } = require('./middleware/auth');

// 保护所有 API 端点
app.use('/api/', authMiddleware);
```

**注意:** 这是基础认证方案。生产环境应考虑：
- OAuth2 / OpenID Connect
- API Key 管理
- 审计日志
- 多因素认证

---

### P0.3 修复 ZIP 炸弹防护

**文件:** `src/services/fileManager.js`

**修复代码:**
```javascript
extractZip(zipPath, destDir, maxSizeMB = 500) {
  const MAX_SIZE = maxSizeMB * 1024 * 1024;
  const MAX_DEPTH = 10;
  const MAX_FILES = 10000;
  
  const zip = new AdmZip(zipPath);
  const entries = zip.getEntries();
  
  // 检查 1: 文件数量
  if (entries.length > MAX_FILES) {
    fs.unlinkSync(zipPath);
    throw new Error(`ZIP contains too many files: ${entries.length} > ${MAX_FILES}`);
  }
  
  // 检查 2: 总解压大小
  let totalSize = 0;
  
  for (const entry of entries) {
    if (entry.isDirectory) continue;
    
    // 检查路径遍历
    const entryName = entry.entryName.replace(/\\/g, '/');
    const depth = entryName.split('/').length;
    
    if (depth > MAX_DEPTH) {
      fs.unlinkSync(zipPath);
      throw new Error(`ZIP entry path too deep: ${entryName}`);
    }
    
    if (entryName.includes('..') || entryName.startsWith('/')) {
      fs.unlinkSync(zipPath);
      throw new Error(`Invalid path in ZIP: ${entryName}`);
    }
    
    totalSize += entry.header.size;
    if (totalSize > MAX_SIZE) {
      fs.unlinkSync(zipPath);
      throw new Error(`ZIP extraction exceeds limit: ${maxSizeMB}MB`);
    }
  }
  
  // 安全解压
  zip.extractAllTo(destDir, true);
  fs.unlinkSync(zipPath);
  
  // 计算图片数量
  return fs.readdirSync(destDir).filter(f =>
    /\.(jpg|jpeg|png|gif|bmp|webp)$/i.test(f) && fs.statSync(path.join(destDir, f)).isFile()
  ).length;
}
```

---

### P0.4 升级依赖库 (修复 axios 漏洞)

**执行命令:**
```bash
cd /Users/frankyang-mp2/Desktop/work/众鑫/施耐德/work/pre-poc-2/faq-upload-platform

# 1. 升级 axios
npm install axios@1.6.0 --save

# 2. 升级 uuid
npm install uuid@14.0.0 --save

# 3. 更新 @larksuiteoapi/node-sdk
npm install @larksuiteoapi/node-sdk@1.30.0 --save

# 4. 验证
npm audit
```

**package.json 更新:**
```json
{
  "dependencies": {
    "express": "^4.18.2",
    "multer": "^1.4.5-lts.1",
    "adm-zip": "^0.5.17",
    "@larksuiteoapi/node-sdk": "^1.30.0",
    "uuid": "^14.0.0",
    "cors": "^2.8.5",
    "express-rate-limit": "^7.1.0",
    "jsonwebtoken": "^9.0.0"
  }
}
```

---

### P0.5 设置非 root 用户运行容器

**文件:** `Dockerfile`

**修复代码:**
```dockerfile
FROM node:22-alpine

WORKDIR /app

# 创建应用用户组和用户
RUN addgroup -g 1000 appuser && \
    adduser -D -u 1000 -G appuser appuser

# 复制依赖文件
COPY package*.json ./

# 以 root 安装依赖（仅此步骤）
RUN npm install --production

# 复制应用代码
COPY . .

# 创建必要的目录并设置权限
RUN mkdir -p /data/tasks /app/config && \
    chown -R appuser:appuser /data/tasks /app/config /app && \
    chmod 750 /data/tasks /app/config

# 切换到应用用户
USER appuser

EXPOSE 3001

CMD ["node", "src/server.js"]
```

---

## P1 级别修复 (本周内完成)

### P1.1 移除 network_mode: host

**文件:** `docker-compose.yml`

**修复代码:**
```yaml
version: '3.8'

services:
  faq-platform:
    build: .
    ports:
      - "3001:3001"  # 明确暴露端口
    volumes:
      - /usrdata/faq-analysis-platform/tasks:/data/tasks
      - ./config:/app/config
      - /usr/lib/node_modules/openclaw:/usr/lib/node_modules/openclaw:ro
      - faq-openclaw:/home/appuser/.openclaw  # 为应用用户的目录
    environment:
      - PORT=3001
      - DATA_DIR=/data/tasks
      - NODE_ENV=production
      - HOST_DATA_DIR=/usrdata/faq-analysis-platform/tasks
      - JWT_SECRET=your-secret-key-change-in-production
    restart: unless-stopped
    # 移除 network_mode: host
    # 添加网络隔离
    networks:
      - faq-network
    # 资源限制
    deploy:
      resources:
        limits:
          cpus: '2'
          memory: 2G
        reservations:
          cpus: '1'
          memory: 1G

volumes:
  faq-openclaw:

networks:
  faq-network:
    driver: bridge
```

---

### P1.2 添加文件类型验证

**文件:** `src/utils/fileValidator.js`

```javascript
const path = require('path');

const ALLOWED_EXTENSIONS = ['.md', '.markdown'];
const ALLOWED_MIME_TYPES = ['text/markdown', 'text/plain', 'application/octet-stream'];
const MAX_FILE_SIZE = 50 * 1024 * 1024;  // 50MB

function validateMarkdownFile(file) {
  // 检查扩展名
  const ext = path.extname(file.originalname).toLowerCase();
  if (!ALLOWED_EXTENSIONS.includes(ext)) {
    throw new Error(`Invalid extension: ${ext}. Only .md files are allowed.`);
  }
  
  // 检查 MIME 类型
  if (!ALLOWED_MIME_TYPES.includes(file.mimetype)) {
    throw new Error(`Invalid MIME type: ${file.mimetype}`);
  }
  
  // 检查文件大小
  if (file.size > MAX_FILE_SIZE) {
    throw new Error(`File too large: ${file.size} bytes > ${MAX_FILE_SIZE} bytes`);
  }
  
  return true;
}

function validateImageFile(file) {
  const ALLOWED_IMAGE_EXTENSIONS = ['.jpg', '.jpeg', '.png', '.gif', '.bmp', '.webp'];
  const ALLOWED_IMAGE_MIMES = [
    'image/jpeg',
    'image/png',
    'image/gif',
    'image/bmp',
    'image/webp'
  ];
  
  const ext = path.extname(file.originalname).toLowerCase();
  if (!ALLOWED_IMAGE_EXTENSIONS.includes(ext)) {
    throw new Error(`Invalid image extension: ${ext}`);
  }
  
  if (!ALLOWED_IMAGE_MIMES.includes(file.mimetype)) {
    throw new Error(`Invalid image MIME type: ${file.mimetype}`);
  }
  
  return true;
}

module.exports = {
  validateMarkdownFile,
  validateImageFile,
  MAX_FILE_SIZE
};
```

**在 routes/upload.js 中使用:**
```javascript
const { validateMarkdownFile, validateImageFile } = require('../utils/fileValidator');

router.post('/', upload.fields([
  { name: 'original', maxCount: 1 },
  { name: 'faq', maxCount: 1 }
]), (req, res) => {
  try {
    if (!req.files || !req.files.original || !req.files.faq) {
      return res.status(400).json({ error: '请同时上传原始文档和FAQ文档' });
    }
    
    // 验证文件
    const originalFile = req.files.original[0];
    const faqFile = req.files.faq[0];
    
    try {
      validateMarkdownFile(originalFile);
      validateMarkdownFile(faqFile);
    } catch (validationErr) {
      return res.status(400).json({ error: validationErr.message });
    }
    
    // 继续处理...
  } catch (err) {
    console.error('Upload error:', err);
    res.status(500).json({ error: 'Upload failed' });
  }
});
```

---

### P1.3 添加速率限制

**文件:** `src/server.js`

```javascript
const express = require('express');
const rateLimit = require('express-rate-limit');
const path = require('path');
const cors = require('cors');
const config = require('./utils/config');

const app = express();

// CORS 配置
const corsOptions = {
  origin: process.env.ALLOWED_ORIGINS?.split(',') || ['http://localhost:3000'],
  credentials: true,
  methods: ['GET', 'POST', 'PUT', 'DELETE'],
  allowedHeaders: ['Content-Type', 'Authorization']
};
app.use(cors(corsOptions));

// Middleware
app.use(express.json());
app.use(express.static(path.join(__dirname, '../public')));

// 全局速率限制
const generalLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,  // 15 分钟
  max: 100,                   // 100 个请求
  message: 'Too many requests from this IP, please try again later',
  standardHeaders: true,      // 返回 RateLimit-* 标头
  legacyHeaders: false        // 禁用 X-RateLimit-* 标头
});

// 严格限制关键操作
const strictLimiter = rateLimit({
  windowMs: 1 * 60 * 1000,    // 1 分钟
  max: 5,                     // 5 个请求
  message: 'Too many requests, please try again later'
});

const uploadLimiter = rateLimit({
  windowMs: 1 * 60 * 1000,    // 1 分钟
  max: 10,                    // 10 个上传
  message: 'Upload limit exceeded'
});

// 应用限制器
app.use('/api/', generalLimiter);

// 特定端点的限制
const authMiddleware = require('./middleware/auth').authMiddleware;

// Routes
app.use('/api/upload', uploadLimiter, require('./routes/upload'));
app.use('/api/tasks', authMiddleware, require('./routes/tasks'));
app.use('/api/trigger', authMiddleware, strictLimiter, require('./routes/trigger'));
app.use('/api/settings', authMiddleware, require('./routes/settings'));

// Health check (不限制)
app.get('/api/health', (req, res) => {
  res.json({ status: 'ok', timestamp: new Date().toISOString() });
});

// 启动服务
app.listen(config.port, () => {
  console.log(`FAQ Upload Platform running on port ${config.port}`);
  console.log(`Data directory: ${config.dataDir}`);
});
```

---

### P1.4 移除 /root/.openclaw 的读写挂载

**文件:** `docker-compose.yml`

**当前配置:**
```yaml
volumes:
  - /root/.openclaw:/root/.openclaw  # 危险！
```

**修复配置:**
```yaml
version: '3.8'

services:
  faq-platform:
    # ...
    volumes:
      - /usrdata/faq-analysis-platform/tasks:/data/tasks
      - ./config:/app/config
      - /usr/lib/node_modules/openclaw:/usr/lib/node_modules/openclaw:ro
      - faq-openclaw:/home/appuser/.openclaw  # 为应用用户的独立目录

volumes:
  faq-openclaw:
    driver: local
```

**宿主机准备:**
```bash
# 创建卷存储位置
mkdir -p /var/lib/docker/volumes/faq-openclaw/_data

# 设置权限
chmod 750 /var/lib/docker/volumes/faq-openclaw/_data
```

---

## P2 级别修复 (本月内完成)

### P2.1 添加任务所有权验证

**创建用户/任务关联:** `src/services/taskOwnershipManager.js`

```javascript
const fs = require('fs');
const path = require('path');
const config = require('../utils/config');

class TaskOwnershipManager {
  constructor() {
    this.ownershipDir = path.join(config.dataDir, '.ownership');
    if (!fs.existsSync(this.ownershipDir)) {
      fs.mkdirSync(this.ownershipDir, { recursive: true });
    }
  }
  
  createTaskOwnership(taskId, userId) {
    const ownershipFile = path.join(this.ownershipDir, `${taskId}.json`);
    fs.writeFileSync(ownershipFile, JSON.stringify({
      taskId,
      userId,
      createdAt: new Date().toISOString()
    }, null, 2), 'utf-8');
  }
  
  getTaskOwner(taskId) {
    const ownershipFile = path.join(this.ownershipDir, `${taskId}.json`);
    if (!fs.existsSync(ownershipFile)) return null;
    
    const data = JSON.parse(fs.readFileSync(ownershipFile, 'utf-8'));
    return data.userId;
  }
  
  isTaskOwner(taskId, userId) {
    return this.getTaskOwner(taskId) === userId;
  }
  
  deleteTaskOwnership(taskId) {
    const ownershipFile = path.join(this.ownershipDir, `${taskId}.json`);
    if (fs.existsSync(ownershipFile)) {
      fs.unlinkSync(ownershipFile);
    }
  }
}

module.exports = new TaskOwnershipManager();
```

**在 routes/upload.js 中集成:**
```javascript
const taskOwnershipManager = require('../services/taskOwnershipManager');

router.post('/', uploadLimiter, authMiddleware, upload.fields([...]), (req, res) => {
  try {
    // ... 创建任务代码 ...
    const taskId = fileManager.generateTaskId();
    const meta = fileManager.createTask(taskId, originalName, faqName);
    
    // 记录所有权
    taskOwnershipManager.createTaskOwnership(taskId, req.user.userId);
    
    res.json({ success: true, task: meta, imageRefs });
  } catch (err) {
    console.error('Upload error:', err);
    res.status(500).json({ error: 'Upload failed' });
  }
});
```

---

### P2.2 添加命令注入防护

**文件:** `src/services/openclawRunner.js`

```javascript
function validateTaskId(taskId) {
  const TASK_ID_REGEX = /^task-\d{8}-\d{3}$/;
  if (!TASK_ID_REGEX.test(taskId)) {
    throw new Error('Invalid taskId format');
  }
  return true;
}

function validateAgentId(agentId) {
  const SAFE_PATTERN = /^[a-zA-Z0-9_-]+$/;
  if (!SAFE_PATTERN.test(agentId)) {
    throw new Error('Invalid agentId format');
  }
  return true;
}

function validateModel(model) {
  // 模型名称应该只包含字母数字、连字符和斜杠
  const SAFE_PATTERN = /^[a-zA-Z0-9_\-\/\.]+$/;
  if (!SAFE_PATTERN.test(model)) {
    throw new Error('Invalid model format');
  }
  return true;
}

function buildCommand(taskId, agentConfig) {
  // 验证所有输入
  validateTaskId(taskId);
  validateAgentId(agentConfig.id);
  validateModel(agentConfig.model);
  
  // 继续构建命令...
  // ...
}
```

---

### P2.3 错误处理和日志安全

**创建错误处理工具:** `src/utils/errorHandler.js`

```javascript
// 生产环境通用错误消息
const SAFE_ERROR_MESSAGES = {
  'EACCES': 'Permission denied',
  'ENOENT': 'File not found',
  'EISDIR': 'Is a directory',
  'EMFILE': 'Too many open files'
};

function getSafeErrorMessage(error) {
  // 开发环境返回详细错误
  if (process.env.NODE_ENV === 'development') {
    return error.message;
  }
  
  // 生产环境返回通用错误
  if (error.code && SAFE_ERROR_MESSAGES[error.code]) {
    return SAFE_ERROR_MESSAGES[error.code];
  }
  
  return 'An error occurred';
}

function logError(error, context = {}) {
  // 记录完整错误到日志系统
  console.error({
    timestamp: new Date().toISOString(),
    error: error.message,
    stack: error.stack,
    context,
    env: process.env.NODE_ENV
  });
}

module.exports = {
  getSafeErrorMessage,
  logError
};
```

---

### P2.4 磁盘容量检查

**文件:** `src/utils/diskManager.js`

```javascript
const fs = require('fs');
const path = require('path');

class DiskManager {
  constructor(maxTaskSizeMB = 1024) {
    this.maxTaskSize = maxTaskSizeMB * 1024 * 1024;
  }
  
  getDirectorySize(dir) {
    if (!fs.existsSync(dir)) return 0;
    
    let size = 0;
    const files = fs.readdirSync(dir);
    
    for (const file of files) {
      const filePath = path.join(dir, file);
      const stat = fs.statSync(filePath);
      
      if (stat.isDirectory()) {
        size += this.getDirectorySize(filePath);
      } else {
        size += stat.size;
      }
    }
    
    return size;
  }
  
  checkTaskQuota(taskDir) {
    const currentSize = this.getDirectorySize(taskDir);
    if (currentSize >= this.maxTaskSize) {
      throw new Error(`Task storage quota exceeded: ${currentSize} bytes >= ${this.maxTaskSize} bytes`);
    }
    return {
      used: currentSize,
      remaining: this.maxTaskSize - currentSize
    };
  }
}

module.exports = DiskManager;
```

---

## 验证清单

完成修复后，使用以下清单验证:

- [ ] 路径遍历漏洞已修复（测试 `GET /api/tasks/task-x/output/../../etc/passwd`）
- [ ] 所有 API 端点都需要认证令牌
- [ ] ZIP 文件大小限制生效
- [ ] axios 升级到安全版本 (`npm audit` 显示 0 漏洞)
- [ ] 容器以非 root 用户运行
- [ ] 移除了 `network_mode: host`
- [ ] 文件上传类型验证生效
- [ ] 速率限制运行正常
- [ ] 任务所有权验证有效
- [ ] 错误消息不泄露系统信息
- [ ] 日志安全（无敏感信息）

---

## 测试命令

```bash
# 1. 验证 npm audit
npm audit

# 2. 测试认证
curl -X GET http://localhost:3001/api/tasks  # 应该返回 401

# 3. 测试路径遍历防护
curl "http://localhost:3001/api/tasks/task-20260605-001/output/../../../etc/passwd"
# 应该返回 "Access denied: file outside allowed directory"

# 4. 测试速率限制
for i in {1..10}; do curl -X POST http://localhost:3001/api/trigger/task-20260605-001; done

# 5. 测试 Docker 配置
docker-compose config
# 确认 network_mode 不存在，有 ports 配置

# 6. 验证容器用户
docker-compose exec faq-platform whoami  # 应该返回 appuser
```

