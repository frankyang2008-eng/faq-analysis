# FAQ 文档对比分析平台

基于 AI 的 FAQ 文档质量审核与对比分析 Web 平台。上传原始技术文档和 FAQ 文档，系统自动进行逐条对比分析，验证 FAQ 的准确性、完整性和图片一致性。

## 功能特性

- **文档上传**：支持 Markdown 格式的原始文档和 FAQ 文档上传，支持关联图片
- **AI 驱动分析**：集成 OpenClaw Agent，自动执行文档对比分析
- **任务排队与并发控制**：
  - 全局最多 3 个 Agent 并发执行
  - 每个 Agent ID 同一时刻最多运行 1 个任务
  - 每个 Agent ID 最多排队 3 个任务（含运行中）
- **队列管理**：FIFO 调度，任务完成后自动调度下一个
- **结果展示**：分析报告 Markdown 渲染、修订版 FAQ 查看
- **服务重启恢复**：队列状态在服务重启后自动恢复

## 技术栈

- **后端**：Node.js + Express
- **前端**：Alpine.js + Tailwind CSS（单页应用）
- **容器化**：Docker + Docker Compose
- **AI 引擎**：OpenClaw Agent CLI

## 项目结构

```
├── src/
│   ├── server.js              # Express 服务入口
│   ├── routes/
│   │   ├── trigger.js         # 分析触发 + 队列状态 API
│   │   ├── tasks.js           # 任务查询路由
│   │   ├── upload.js          # 文档上传路由
│   │   └── settings.js        # Agent 配置管理
│   ├── services/
│   │   ├── queueManager.js    # 任务队列管理器（并发控制核心）
│   │   ├── openclawRunner.js  # OpenClaw Agent 执行器
│   │   ├── fileManager.js     # 文件系统管理
│   │   └── configManager.js   # 配置管理
│   ├── middleware/
│   │   ├── auth.js            # API Key 认证
│   │   └── validate.js        # 请求验证
│   └── utils/
│       └── config.js          # 环境配置
├── public/                    # 前端静态文件
│   ├── index.html
│   ├── js/app.js
│   └── css/style.css
├── config/                    # Agent 配置
├── tests/                     # 测试套件
├── Dockerfile
├── docker-compose.yml
└── package.json
```

## 快速开始

### 环境要求

- Node.js >= 18
- Docker & Docker Compose（生产部署）
- OpenClaw CLI（需提前安装并配置）

### 本地开发

```bash
# 安装依赖
npm install

# 配置环境变量
cp .env.example .env
cp config/agents.json.example config/agents.json
# 编辑 .env 和 config/agents.json 填入实际配置

# 启动开发服务
npm run dev
```

### Docker 部署

```bash
# 配置环境变量
export API_KEY=your-secure-api-key

# 构建并启动
docker compose up -d --build

# 查看日志
docker compose logs -f
```

## 环境变量

| 变量 | 说明 | 默认值 |
|------|------|--------|
| `PORT` | 服务端口 | 3000 |
| `DATA_DIR` | 任务数据目录 | ./data/tasks |
| `NODE_ENV` | 运行环境 | development |
| `API_KEY` | API 认证密钥 | - |
| `HOST_DATA_DIR` | Docker 宿主机数据目录 | - |

## API 接口

| 方法 | 路径 | 说明 |
|------|------|------|
| GET | `/api/tasks` | 获取任务列表 |
| GET | `/api/tasks/:id` | 获取任务详情 |
| POST | `/api/upload` | 上传文档 |
| POST | `/api/trigger/:id` | 触发分析 |
| GET | `/api/trigger/queue/status` | 队列状态 |

## 任务状态流转

```
pending → queued → analyzing → completed
                            → failed
```

## 测试

```bash
# 运行所有测试
npm test

# 运行单元测试
npm run test:unit

# 运行安全测试
npm run test:security

# 生成覆盖率报告
npm run test:coverage
```

## License

Private - All rights reserved.
