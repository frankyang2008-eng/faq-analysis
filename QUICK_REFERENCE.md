# 安全问题快速参考

## 19 个已发现的安全问题

### High Risk (8)

| ID | 问题 | 位置 | 修复时间 |
|----|------|------|--------|
| 1.1 | network_mode: host 隔离不足 | docker-compose.yml:15 | 15 min |
| 1.2 | 端口 3001 无认证 | src/server.js | 2-3 h |
| 2.1 | 文件类型无验证 | src/routes/upload.js:25-28 | 30 min |
| 2.2 | ZIP 炸弹无防护 | src/services/fileManager.js:80-89 | 45 min |
| 2.3 | **路径遍历漏洞** | src/services/fileManager.js:106-110 | 10 min |
| 2.4 | DELETE 无权限控制 | src/routes/tasks.js:86 | 30 min |
| 2.5 | Agent 配置可修改 | src/routes/settings.js:26 | 30 min |
| 4.1 | 容器以 root 运行 | Dockerfile | 20 min |
| 4.2 | /root/.openclaw 权限 | docker-compose.yml:9 | 15 min |
| 5.1 | **axios 23 个漏洞** | package.json | 2 h |

### Medium Risk (6)

| ID | 问题 | 位置 | 修复时间 |
|----|------|------|--------|
| 2.6 | 任务数据无隔离 | src/routes/tasks.js:7 | 1 h |
| 3.1 | 命令注入风险 | src/services/openclawRunner.js:35 | 1 h |
| 4.3 | 挂载目录权限 | docker-compose.yml:5-6 | 30 min |
| 5.2 | uuid 漏洞 | package.json | 30 min |
| 7.1 | 无速率限制 | src/server.js | 45 min |
| 7.2 | 无磁盘容量检查 | src/routes/upload.js | 1 h |

### Low Risk (5)

| ID | 问题 | 位置 | 修复时间 |
|----|------|------|--------|
| 6.2 | 图片验证 API 信息泄露 | src/routes/upload.js:134-146 | 20 min |
| 8.1 | 错误消息泄露 | src/routes/*.js | 30 min |
| 8.2 | 日志信息泄露 | src/services/openclawRunner.js | 30 min |
| 9.1 | Agent 配置无验证 | src/services/configManager.js:65 | 30 min |
| 10.1 | EXPOSE 端口不匹配 | Dockerfile:19 | 5 min |

---

## P0 修复清单 (紧急)

必须立即修复 - 可导致数据泄露或系统被控制

- [ ] **路径遍历** - `src/services/fileManager.js`
  ```javascript
  // 添加 path.resolve() 和 startsWith() 检查
  ```

- [ ] **API 认证** - `src/middleware/auth.js` (新建)
  ```javascript
  // 创建 JWT 认证中间件
  ```

- [ ] **ZIP 防护** - `src/services/fileManager.js`
  ```javascript
  // 添加大小和深度限制
  ```

- [ ] **axios 升级** - `package.json`
  ```bash
  npm install axios@1.6.0 uuid@14.0.0
  ```

- [ ] **容器用户** - `Dockerfile`
  ```dockerfile
  USER appuser
  ```

---

## 验证测试

### 路径遍历测试
```bash
curl "http://localhost:3001/api/tasks/task-20260605-001/output/../../../etc/passwd"
# 应返回: {"error":"Access denied: file outside allowed directory"}
# 否则: 漏洞仍存在
```

### 认证测试
```bash
curl http://localhost:3001/api/tasks
# 应返回: 401 Unauthorized
# 否则: 认证未实施
```

### ZIP 大小测试
```bash
# 创建 ZIP 炸弹
dd if=/dev/zero | zip big.zip - | head -c 1M > bomb.zip
# 尝试上传
curl -F "images=@bomb.zip" http://localhost:3001/api/upload/task-x/images
# 应返回: 错误消息，不解压
```

---

## 文件修改清单

### 必须修改的文件

1. **src/services/fileManager.js**
   - 行 106-110: 修复路径遍历
   - 行 80-89: 添加 ZIP 防护

2. **src/routes/tasks.js**
   - 行 86: 添加权限控制

3. **src/routes/settings.js**
   - 行 26: 添加认证检查

4. **src/server.js**
   - 添加认证中间件
   - 添加速率限制

5. **Dockerfile**
   - 行 19 后: 添加 USER appuser
   - 行 14 后: 修改权限

6. **docker-compose.yml**
   - 行 15: 删除 network_mode: host
   - 行 9: 改为 faq-openclaw:/home/appuser/.openclaw
   - 添加 ports: ["3001:3001"]

7. **package.json**
   - 升级 axios, uuid, @larksuiteoapi/node-sdk

### 新增文件

- `src/middleware/auth.js` - JWT 认证
- `src/utils/fileValidator.js` - 文件验证
- `src/utils/diskManager.js` - 磁盘检查
- `src/utils/errorHandler.js` - 错误处理

---

## npm audit 结果

### 当前状态
```
3 vulnerabilities (1 MODERATE, 2 HIGH)
- axios: 23 个漏洞 (HIGH)
- uuid: 1 个漏洞 (MODERATE)
- @larksuiteoapi/node-sdk: 依赖 axios
```

### 修复后预期
```
0 vulnerabilities
npm audit passed
```

### 升级命令
```bash
npm install axios@1.6.0 uuid@14.0.0 @larksuiteoapi/node-sdk@1.30.0
npm audit
```

---

## 修复建议的 Docker 配置

```yaml
services:
  faq-platform:
    build: .
    ports:
      - "3001:3001"
    volumes:
      - /usrdata/faq-analysis-platform/tasks:/data/tasks
      - ./config:/app/config
      - /usr/lib/node_modules/openclaw:/usr/lib/node_modules/openclaw:ro
      - faq-openclaw:/home/appuser/.openclaw
    environment:
      - PORT=3001
      - DATA_DIR=/data/tasks
      - NODE_ENV=production
      - HOST_DATA_DIR=/usrdata/faq-analysis-platform/tasks
      - JWT_SECRET=${JWT_SECRET}
    restart: unless-stopped
    networks:
      - faq-network
    deploy:
      resources:
        limits:
          cpus: '2'
          memory: 2G

networks:
  faq-network:
    driver: bridge

volumes:
  faq-openclaw:
```

---

## 时间表

| 时间 | 任务 | 优先级 |
|------|------|--------|
| 今天 | 修复路径遍历、ZIP 防护、容器用户 | P0 |
| 明天 | 添加认证、升级依赖 | P0 |
| 本周 | 添加速率限制、权限控制 | P1 |
| 本月 | 数据隔离、错误处理、磁盘检查 | P2 |

---

## 关键指标

**当前安全分数:** 2/10 (较弱)  
**修复后预期:** 8/10 (较强)

**关键数据:**
- 代码行数审查: 917 行
- 发现问题: 19 个
- 其中严重: 8 个
- 预计修复时间: 14-18 小时
- 建议周期: 1 周

