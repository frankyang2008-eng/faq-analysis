# 批量任务分析功能设计方案（方案 B 改进版）

## 一、设计目标

在现有单任务向导基础上，最小化改动实现批量任务能力：
- 用户可逐个添加任务项（走完现有向导），形成批量列表
- 整体展示所有待分析任务，用户确认后批量上传+触发
- **自然包含单任务能力**（列表 1 项时即单任务）
- 后端零改动，全部复用现有 API

## 二、并发控制约束（关键背景）

系统有三层并发限制，批量设计必须遵守：

| 层 | 参数 | 值 | 作用 |
|----|------|-----|------|
| 应用层 | `MAX_CONCURRENT` | 3 | 全局最多 3 个任务同时运行 |
| 应用层 | `MAX_PER_AGENT` | 1 | 同一 Agent 同时只跑 1 个任务 |
| 应用层 | `MAX_QUEUE_PER_AGENT` | 3 | 同一 Agent 最多排 3 个（running+queued），第 4 个返回 429 |
| CLI 层 | `openclaw.json maxConcurrent` | 5 | OpenClaw Gateway 自身并发上限 |

**批量统一 Agent 的硬限制**：同一 Agent 最多同时处理 4 个任务（1 running + 3 queued），第 5 个被 429 拒绝。

## 三、整体流程

```
现有向导（不改）
  Step1: 选 original (+可选图片目录)
  Step2: 选 faq (+可选图片目录)
    ↓ 向导完成
addToBatch()
  1. 前端读取文件内容，检测图片引用（复用后端正则）
  2. 将 File 对象 + 元信息打包为任务项，加入 batchTasks
  3. 重置向导（清空选择，回到 Step1）
  4. 显示批量预览面板
    ↓ 用户可继续添加，或确认分析
批量预览面板
  - 展示所有任务项（文件名、大小、图片数、引用警告）
  - Agent 选择（批量统一）
  - [+ 添加更多任务]  [开始分析 (N)]
    ↓ 用户点击"开始分析"
startBatchAnalysis()
  阶段1: 逐个上传（串行）
    for each task: POST /api/upload + POST /api/upload/:taskId/images
  阶段2: 全部上传成功后，逐个触发（串行）
    for each uploaded task: POST /api/trigger/:taskId
    遇 429 立即停止后续触发（策略A）
  阶段3: 汇总结果，跳转任务列表
```

## 四、状态设计

### 4.1 新增状态变量

```javascript
// 批量任务列表
batchTasks: [],
// 每项结构:
// {
//   id: crypto.randomUUID(),
//   originalFile: File,
//   faqFile: File,
//   originalImageFiles: [],
//   faqImageFiles: [],
//   originalDirectoryName: '',
//   faqDirectoryName: '',
//   imageRefs: { hasLocalRefs, localRefs, count },
//   status: 'pending'|'uploading'|'uploaded'|'triggered'|'failed'|'queue_full',
//   error: '',
//   taskId: '',
//   uploadProgress: '',
// }

batchAgent: '',
batchAnalyzing: false,
batchPhase: '',  // 'uploading'|'triggering'|''
```

## 五、核心方法设计

### 5.1 addToBatch — 向导完成，加入批量列表

```javascript
async addToBatch() {
  if (!this.originalFile || !this.faqFile) return;

  const imageRefs = await this._detectImageRefsFrontend(
    this.originalFile, this.faqFile
  );

  const taskItem = {
    id: crypto.randomUUID(),
    originalFile: this.originalFile,
    faqFile: this.faqFile,
    originalImageFiles: [...this.originalImageFiles],
    faqImageFiles: [...this.faqImageFiles],
    originalDirectoryName: this.originalDirectoryFiles.length > 0
      ? this.originalDirectoryFiles[0].split('/')[0] : '',
    faqDirectoryName: this.faqDirectoryFiles.length > 0
      ? this.faqDirectoryFiles[0].split('/')[0] : '',
    imageRefs,
    status: 'pending',
    error: '',
    taskId: '',
  };

  this.batchTasks.push(taskItem);
  this.resetUploadForm();
}
```

### 5.2 _detectImageRefsFrontend — 前端图片引用检测

复用后端 fileManager.parseImageRefs 的正则逻辑：

```javascript
async _detectImageRefsFrontend(originalFile, faqFile) {
  const mdRegex = /!\[[^\]]*\]\(([^)]+)\)/g;
  const htmlRegex = /<img[^>]+src=["']([^"']+)["'][^>]*>/gi;
  const localRefs = [];

  for (const file of [originalFile, faqFile]) {
    const text = await file.text();
    let match;
    while ((match = mdRegex.exec(text)) !== null) {
      if (!/^https?:\/\//i.test(match[1].trim())) localRefs.push(match[1].trim());
    }
    while ((match = htmlRegex.exec(text)) !== null) {
      if (!/^https?:\/\//i.test(match[1].trim())) localRefs.push(match[1].trim());
    }
  }

  const uniqueRefs = [...new Set(localRefs)];
  return {
    hasLocalRefs: uniqueRefs.length > 0,
    localRefs: uniqueRefs,
    count: uniqueRefs.length,
  };
}
```

### 5.3 startBatchAnalysis — 批量分析主流程（含策略A）

```javascript
async startBatchAnalysis() {
  if (this.batchTasks.length === 0) return;
  if (!this.batchAgent) { alert('请选择分析 Agent'); return; }

  this.batchAnalyzing = true;
  this.batchPhase = 'uploading';

  try {
    // 阶段1: 逐个上传（串行）
    for (const task of this.batchTasks) {
      if (task.status === 'failed') continue;
      task.status = 'uploading';
      task.uploadProgress = '正在上传文档...';
      try {
        const taskId = await this._uploadSingleTask(task);
        task.taskId = taskId;
        task.status = 'uploaded';
      } catch (e) {
        task.status = 'failed';
        task.error = e.message;
      }
    }

    const uploadedTasks = this.batchTasks.filter(t => t.status === 'uploaded');
    if (uploadedTasks.length === 0) {
      alert('所有任务上传失败，请检查后重试');
      return;
    }

    // 阶段2: 逐个触发（串行，遇 429 立即停止）
    this.batchPhase = 'triggering';
    let queueFullHit = false;

    for (const task of uploadedTasks) {
      if (queueFullHit) {
        // 策略A：429 后剩余任务标记为 queue_full，不再尝试
        task.status = 'queue_full';
        task.error = 'Agent 队列已满，未触发';
        continue;
      }

      try {
        await this._triggerSingleTask(task.taskId);
        task.status = 'triggered';
      } catch (e) {
        if (e.isQueueFull) {
          // 策略A：遇到 429 立即停止后续触发
          queueFullHit = true;
          task.status = 'queue_full';
          task.error = 'Agent 队列已满，未触发';
        } else {
          task.status = 'failed';
          task.error = e.message;
        }
      }
    }

    // 阶段3: 汇总结果，跳转任务列表
    const succeeded = this.batchTasks.filter(t => t.status === 'triggered');
    const failed = this.batchTasks.filter(t => t.status === 'failed');
    const queueFull = this.batchTasks.filter(t => t.status === 'queue_full');

    let msg = `${succeeded.length} 个任务已开始分析`;
    if (queueFull.length > 0) {
      msg += `，${queueFull.length} 个因 Agent 队列已满未触发（可在任务列表手动触发）`;
    }
    if (failed.length > 0) {
      msg += `，${failed.length} 个失败`;
    }
    this._showToast(msg, (failed.length > 0 || queueFull.length > 0) ? 'warning' : 'success');

    await this.loadTasks();
    this.currentView = 'tasks';
    this.batchTasks = [];
  } finally {
    this.batchAnalyzing = false;
    this.batchPhase = '';
  }
}
```

### 5.4 _triggerSingleTask — 单任务触发（区分 429）

```javascript
async _triggerSingleTask(taskId) {
  const res = await this.apiFetch(`/api/trigger/${taskId}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ agentId: this.batchAgent || undefined })
  });

  if (res.status === 429) {
    const data = await res.json();
    const err = new Error(data.error || 'Agent 队列已满');
    err.isQueueFull = true;  // 标记为队列满，触发策略A
    throw err;
  }

  const data = await res.json();
  if (!data.success) {
    throw new Error(data.error || '触发失败');
  }
}
```

### 5.5 _uploadSingleTask — 单任务上传（从现有 createTask 提取）

```javascript
async _uploadSingleTask(task) {
  const formData = new FormData();
  formData.append('original', task.originalFile);
  formData.append('faq', task.faqFile);
  const res = await this.apiFetch('/api/upload', { method: 'POST', body: formData });
  const data = await res.json();
  if (!data.success) throw new Error(data.error || '上传失败');
  const taskId = data.task.id;

  if (task.originalImageFiles.length > 0) {
    task.uploadProgress = '正在上传原始文档图片...';
    await this._uploadImages(taskId, task.originalImageFiles);
  }
  if (task.faqImageFiles.length > 0) {
    task.uploadProgress = '正在上传FAQ文档图片...';
    await this._uploadImages(taskId, task.faqImageFiles);
  }
  return taskId;
}
```

## 六、异常处理设计

### 6.1 异常场景全覆盖

| # | 异常场景 | 检测时机 | 处理方式 | 用户感知 |
|---|---------|----------|----------|----------|
| 1 | 文件类型不合法 | 向导完成时（前端） | 拒绝添加 | alert 提示 |
| 2 | 图片引用缺失 | 向导完成时（前端检测） | 任务项标黄警告，不阻止添加 | 预览面板可见 |
| 3 | 上传失败（网络/500） | 上传阶段 | 标记 failed，继续其他任务 | 该项标红 |
| 4 | 磁盘空间不足（507） | 上传阶段 | 标记 failed | 该项标红 |
| 5 | 触发 429 队列满 | 触发阶段 | **策略A：立即停止后续触发**，剩余标记 queue_full | 汇总提示 |
| 6 | 触发 400 任务已在分析 | 触发阶段 | 标记 failed | 该项标红 |
| 7 | 用户取消批量分析 | 任意阶段 | 已上传/触发的保留 | 保留结果 |
| 8 | 文件过大（413） | 上传阶段 | 标记 failed | 该项标红 |
| 9 | Agent 不存在 | 触发阶段 | 服务端自动降级（现有逻辑） | toast 提示 |
| 10 | 批量列表为空 | 点击时 | 按钮禁用 | 按钮灰色 |

### 6.2 策略A：429 处理详解

```
触发阶段遇到 429:
  ├─ 当前任务标记 queue_full
  ├─ 设置 queueFullHit = true
  ├─ 后续所有 uploaded 任务标记 queue_full（不再尝试触发）
  └─ 汇总提示: "N 个已开始分析，M 个因队列满未触发（可手动触发）"

用户后续操作:
  - 跳转任务列表后，queue_full 的任务已上传但未触发
  - 用户可在任务列表手动点击"触发分析"
  - 或等待正在运行的任务完成后，队列有空位再触发
```

### 6.3 部分失败汇总

```
批量分析完成后:
  ├─ 全部成功 → toast "N 个任务已全部开始分析" → 跳转任务列表
  ├─ 部分 429  → toast "M 个已分析，N 个队列满未触发（可手动触发）" → 跳转
  ├─ 部分失败 → toast "M 个已分析，N 个失败" → 跳转
  └─ 全部失败 → 不跳转 → alert "所有任务上传失败"
```

## 七、交互设计

### 7.1 批量预览面板

```
┌─────────────────────────────────────────────────────────────┐
│  批量任务列表 (3)                                            │
│                                                             │
│  ┌─────────────────────────────────────────────────────┐    │
│  │ #1  产品A.md (2.1MB) + FAQ_A.md (156KB)             │    │
│  │     📁 images/ 12张图片    ✅ 就绪                   │    │
│  │                                          [删除]      │    │
│  └─────────────────────────────────────────────────────┘    │
│  ┌─────────────────────────────────────────────────────┐    │
│  │ #2  产品B.md (1.8MB) + FAQ_B.md (98KB)              │    │
│  │     ⚠️ 检测到3个图片引用未上传    ✅ 就绪            │    │
│  │                                          [删除]      │    │
│  └─────────────────────────────────────────────────────┘    │
│                                                             │
│  分析 Agent:  [ minimax-m3 ▼ ]                              │
│  ℹ️ 同一 Agent 最多同时处理 4 个任务（1运行+3排队）          │
│                                                             │
│  [+ 添加更多任务]              [ 开始分析 (3) ]              │
└─────────────────────────────────────────────────────────────┘
```

### 7.2 批量分析进度面板

```
┌─────────────────────────────────────────────────────────────┐
│  批量分析进行中...  上传: 2/3  触发: 1/3                     │
│  ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━ 67%                    │
│                                                             │
│  ✅ #1 产品A    已触发 (task-20260619-001)                   │
│  ✅ #2 产品B    已上传，等待触发                              │
│  🔄 #3 产品C    正在上传文档...                              │
│                                                             │
│  [取消（保留已完成）]                                         │
└─────────────────────────────────────────────────────────────┘
```

### 7.3 任务项状态标识

| status | 图标 | 含义 |
|--------|------|------|
| pending | ✅ 就绪 | 等待上传 |
| uploading | 🔄 | 上传中 |
| uploaded | ✅ 已上传 | 等待触发 |
| triggered | ✅ 已触发 | 已进入队列 |
| failed | ❌ | 失败 |
| queue_full | ⏸️ | 队列满未触发 |

## 八、改动范围

### 后端：零改动

全部复用现有 API：
- `POST /api/upload`
- `POST /api/upload/:taskId/images`
- `POST /api/trigger/:taskId`

### 前端改动

| 文件 | 改动 | 量 |
|------|------|-----|
| `public/js/app.js` | 新增 batchTasks 状态 + 6 个方法 | ~220 行 |
| `public/js/app.js` | createTask 逻辑提取为 _uploadSingleTask | 重构 |
| `public/index.html` | 新增批量预览面板 + 进度面板 UI | ~160 行 |
| `public/index.html` | 向导完成按钮文案改为"添加任务" | 极小 |

### 不改动

- 向导流程（Step1/Step2 完全不变）
- 后端所有接口
- 任务列表视图、任务详情、SSE、会话等

## 九、边界情况

| 边界情况 | 处理 |
|---------|------|
| 列表仅 1 项 | 正常流程，"开始分析 (1)" = 单任务 |
| 关闭页面 | batchTasks 仅会话内，丢失（符合设计） |
| 分析中刷新 | 已上传/触发的在服务端保留，前端列表丢失 |
| 图片目录打包中点添加 | 禁用添加按钮，等待打包完成 |
| 向导未选完点添加 | 按钮禁用 |
| 超过 4 个任务同 Agent | 前 4 个正常，第 5 个触发时 429，策略A停止 |
