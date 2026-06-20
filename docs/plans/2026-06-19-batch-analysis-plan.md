# 批量任务分析功能 Implementation Plan

> **For Claude:** REQUIRED SUB-SKILL: Use superpowers:executing-plans to implement this plan task-by-task.

**Goal:** 在现有单任务向导基础上实现批量任务分析，用户可逐个添加任务项形成批量列表，确认后批量上传+触发分析，遇 429 策略A停止。

**Architecture:** 纯前端方案，后端零改动。新增 batchTasks 状态数组管理批量列表，向导完成后调用 addToBatch 加入列表（前端检测图片引用），用户确认后 startBatchAnalysis 串行上传+串行触发。复用现有 /api/upload、/api/upload/:taskId/images、/api/trigger/:taskId 三个 API。

**Tech Stack:** Alpine.js（前端）、Jest（测试）、现有 Express API（后端不改）

---

### Task 1: 新增批量任务状态变量

**Files:**
- Modify: `public/js/app.js:37-79`（状态定义区域）

**Step 1: 在 selectedAgent 状态后新增批量状态**

在 `public/js/app.js` 的 `selectedAgent: '',`（约 L68）之后，`showAddForm` 之前，插入：

```javascript
    // 批量任务列表
    batchTasks: [],
    batchAgent: '',
    batchAnalyzing: false,
    batchPhase: '',
```

**Step 2: 验证语法正确**

Run: `node -c public/js/app.js`
Expected: 无输出（语法正确）

**Step 3: Commit**

```bash
git add public/js/app.js
git commit -m "feat(batch): 新增批量任务状态变量"
```

---

### Task 2: 实现前端图片引用检测方法

**Files:**
- Modify: `public/js/app.js`（在 `_showToast` 方法之前，约 L378）

**Step 1: 新增 _detectImageRefsFrontend 方法**

在 `_showToast(message, type = 'info')` 方法之前插入：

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
    },
```

**Step 2: 验证语法正确**

Run: `node -c public/js/app.js`
Expected: 无输出

**Step 3: Commit**

```bash
git add public/js/app.js
git commit -m "feat(batch): 实现前端图片引用检测方法"
```

---

### Task 3: 实现 addToBatch 方法

**Files:**
- Modify: `public/js/app.js`（在 `_detectImageRefsFrontend` 方法之后）

**Step 1: 新增 addToBatch 方法**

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
        uploadProgress: '',
      };

      this.batchTasks.push(taskItem);

      if (!this.batchAgent) {
        this.batchAgent = this.selectedAgent || '';
      }

      this.resetUploadForm();
    },
```

**Step 2: 验证语法正确**

Run: `node -c public/js/app.js`
Expected: 无输出

**Step 3: Commit**

```bash
git add public/js/app.js
git commit -m "feat(batch): 实现 addToBatch 方法"
```

---

### Task 4: 实现 _uploadImages 和 _uploadSingleTask 辅助方法

**Files:**
- Modify: `public/js/app.js`（在 addToBatch 方法之后）

**Step 1: 新增 _uploadImages 和 _uploadSingleTask 方法**

```javascript
    async _uploadImages(taskId, imageFiles) {
      const imgForm = new FormData();
      for (const f of imageFiles) {
        imgForm.append('images', f);
      }
      if (imageFiles.length === 1 && imageFiles[0].name === '__directory_upload__.zip') {
        imgForm.append('isDirectoryZip', 'true');
      }
      const res = await this.apiFetch(`/api/upload/${taskId}/images`, {
        method: 'POST', body: imgForm
      });
      const data = await res.json();
      if (!data.success) throw new Error(data.error || '图片上传失败');
    },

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
    },
```

**Step 2: 验证语法正确**

Run: `node -c public/js/app.js`
Expected: 无输出

**Step 3: Commit**

```bash
git add public/js/app.js
git commit -m "feat(batch): 实现 _uploadImages 和 _uploadSingleTask 辅助方法"
```

---

### Task 5: 实现 _triggerSingleTask 方法（含 429 标记）

**Files:**
- Modify: `public/js/app.js`（在 _uploadSingleTask 方法之后）

**Step 1: 新增 _triggerSingleTask 方法**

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
        err.isQueueFull = true;
        throw err;
      }

      const data = await res.json();
      if (!data.success) {
        throw new Error(data.error || '触发失败');
      }
    },
```

**Step 2: 验证语法正确**

Run: `node -c public/js/app.js`
Expected: 无输出

**Step 3: Commit**

```bash
git add public/js/app.js
git commit -m "feat(batch): 实现 _triggerSingleTask 方法（含429策略A标记）"
```

---

### Task 6: 实现 startBatchAnalysis 主流程（策略A）

**Files:**
- Modify: `public/js/app.js`（在 _triggerSingleTask 方法之后）

**Step 1: 新增 startBatchAnalysis 方法**

```javascript
    async startBatchAnalysis() {
      if (this.batchTasks.length === 0) return;
      if (!this.batchAgent) { alert('请选择分析 Agent'); return; }

      this.batchAnalyzing = true;
      this.batchPhase = 'uploading';

      try {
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

        this.batchPhase = 'triggering';
        let queueFullHit = false;

        for (const task of uploadedTasks) {
          if (queueFullHit) {
            task.status = 'queue_full';
            task.error = 'Agent 队列已满，未触发';
            continue;
          }

          try {
            await this._triggerSingleTask(task.taskId);
            task.status = 'triggered';
          } catch (e) {
            if (e.isQueueFull) {
              queueFullHit = true;
              task.status = 'queue_full';
              task.error = 'Agent 队列已满，未触发';
            } else {
              task.status = 'failed';
              task.error = e.message;
            }
          }
        }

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
    },
```

**Step 2: 验证语法正确**

Run: `node -c public/js/app.js`
Expected: 无输出

**Step 3: Commit**

```bash
git add public/js/app.js
git commit -m "feat(batch): 实现 startBatchAnalysis 主流程（策略A 429处理）"
```

---

### Task 7: 实现 removeFromBatch 和 cancelBatch 方法

**Files:**
- Modify: `public/js/app.js`（在 startBatchAnalysis 方法之后）

**Step 1: 新增 removeFromBatch 和 cancelBatch 方法**

```javascript
    removeFromBatch(index) {
      this.batchTasks.splice(index, 1);
    },

    cancelBatch() {
      this.batchAnalyzing = false;
      this.batchPhase = '';
      const unfinished = this.batchTasks.filter(t =>
        t.status === 'pending' || t.status === 'uploading'
      );
      for (const task of unfinished) {
        task.status = 'failed';
        task.error = '用户取消';
      }
    },
```

**Step 2: 验证语法正确**

Run: `node -c public/js/app.js`
Expected: 无输出

**Step 3: Commit**

```bash
git add public/js/app.js
git commit -m "feat(batch): 实现 removeFromBatch 和 cancelBatch 方法"
```

---

### Task 8: 修改向导完成按钮，新增批量预览面板 UI

**Files:**
- Modify: `public/index.html:334-355`（向导 Step2 footer 区域 + 向导容器结尾）

**Step 1: 修改向导 Step2 的完成按钮**

将 `public/index.html` 约 L342-350 的按钮从 `createTask()` 改为 `addToBatch()`：

```html
              <button @click="addToBatch()"
                      :disabled="loading || !originalFile || !faqFile"
                      class="btn-primary">
                <span x-show="loading" class="loader loader-sm loader-white"></span>
                <svg x-show="!loading" class="w-4 h-4" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                  <path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M12 4v16m8-8H4"/>
                </svg>
                <span x-text="loading ? uploadStatus || '正在添加...' : '添加到批量列表'"></span>
              </button>
```

**Step 2: 在向导容器结尾（L354 `</div>` 之后，L355 `</div>` 之前）新增批量预览面板**

在 `<!-- ==================== 任务管理 ==================== -->` 之前插入：

```html
      <!-- ==================== 批量任务预览 ==================== -->
      <div x-show="batchTasks.length > 0 && !batchAnalyzing" class="fade-in mt-6">
        <div class="wizard-card">
          <div class="wizard-card__header">
            <div class="wizard-card__badge">✓</div>
            <div>
              <h3 class="wizard-card__title">批量任务列表 (<span x-text="batchTasks.length"></span>)</h3>
              <p class="wizard-card__subtitle">确认无误后点击"开始分析"</p>
            </div>
          </div>

          <div class="space-y-3 mt-4">
            <template x-for="(task, index) in batchTasks" :key="task.id">
              <div class="file-item" style="padding: 12px 16px;">
                <div class="flex-1 min-w-0">
                  <div class="flex items-center gap-2">
                    <span class="font-medium" style="color: var(--apple-text-primary)" x-text="'#' + (index + 1)"></span>
                    <span class="text-sm truncate" x-text="task.originalFile.name"></span>
                    <span class="text-xs" style="color: var(--apple-text-tertiary)">+</span>
                    <span class="text-sm truncate" x-text="task.faqFile.name"></span>
                  </div>
                  <div class="flex items-center gap-3 mt-1">
                    <span class="text-xs" style="color: var(--apple-text-tertiary)"
                          x-text="(task.originalFile.size / 1024).toFixed(0) + 'KB + ' + (task.faqFile.size / 1024).toFixed(0) + 'KB'"></span>
                    <span x-show="task.originalImageFiles.length > 0 || task.faqImageFiles.length > 0"
                          class="text-xs" style="color: var(--apple-blue)">
                      📁 <span x-text="(task.originalImageFiles.length + task.faqImageFiles.length) + '张图片'"></span>
                    </span>
                    <span x-show="task.imageRefs.hasLocalRefs"
                          class="text-xs" style="color: var(--apple-orange)">
                      ⚠️ <span x-text="'检测到' + task.imageRefs.count + '个图片引用未上传'"></span>
                    </span>
                    <span class="text-xs" style="color: var(--apple-green)">✅ 就绪</span>
                  </div>
                </div>
                <button @click="removeFromBatch(index)" style="color: var(--apple-red)" class="ml-2 flex-shrink-0">
                  <svg class="w-4 h-4" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                    <path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M6 18L18 6M6 6l12 12"/>
                  </svg>
                </button>
              </div>
            </template>
          </div>

          <div class="mt-4 flex items-center gap-3">
            <span class="text-sm" style="color: var(--apple-text-secondary)">分析 Agent:</span>
            <select x-model="batchAgent" class="flex-1" style="max-width: 240px;">
              <template x-for="agent in agents" :key="agent.id">
                <option :value="agent.id" x-text="agent.name + ' (' + agent.model + ')'"></option>
              </template>
            </select>
          </div>
          <p class="text-xs mt-2" style="color: var(--apple-text-tertiary)">
            ℹ️ 同一 Agent 最多同时处理 4 个任务（1运行+3排队），超出会等待
          </p>

          <div class="wizard-footer mt-4">
            <div></div>
            <div class="wizard-footer__right">
              <button @click="currentView='upload'" class="btn-secondary">
                <svg class="w-4 h-4" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                  <path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M12 4v16m8-8H4"/>
                </svg>
                添加更多任务
              </button>
              <button @click="startBatchAnalysis()" :disabled="batchTasks.length === 0 || !batchAgent" class="btn-primary">
                <svg class="w-4 h-4" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                  <path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M13 10V3L4 14h7v7l9-11h-7z"/>
                </svg>
                开始分析 (<span x-text="batchTasks.length"></span>)
              </button>
            </div>
          </div>
        </div>
      </div>

      <!-- ==================== 批量分析进度 ==================== -->
      <div x-show="batchAnalyzing" class="fade-in mt-6">
        <div class="wizard-card">
          <div class="wizard-card__header">
            <div class="wizard-card__badge">
              <span x-show="batchPhase === 'uploading'" class="loader loader-sm"></span>
              <span x-show="batchPhase === 'triggering'" class="loader loader-sm"></span>
            </div>
            <div>
              <h3 class="wizard-card__title">
                批量分析进行中...
                <span class="text-sm font-normal" style="color: var(--apple-text-secondary)">
                  <span x-show="batchPhase === 'uploading'">
                    上传: <span x-text="batchTasks.filter(t => t.status === 'uploaded' || t.status === 'triggered' || t.status === 'failed').length"></span>/<span x-text="batchTasks.length"></span>
                  </span>
                  <span x-show="batchPhase === 'triggering'">
                    触发: <span x-text="batchTasks.filter(t => t.status === 'triggered').length"></span>/<span x-text="batchTasks.length"></span>
                  </span>
                </span>
              </h3>
            </div>
          </div>

          <div class="space-y-2 mt-4">
            <template x-for="(task, index) in batchTasks" :key="task.id">
              <div class="file-item" style="padding: 8px 16px;">
                <span class="text-sm font-medium" style="color: var(--apple-text-primary)" x-text="'#' + (index + 1)"></span>
                <span class="text-sm truncate flex-1" x-text="task.originalFile.name"></span>
                <span class="text-xs flex-shrink-0"
                      :style="task.status === 'triggered' ? 'color: var(--apple-green)' :
                              task.status === 'uploaded' ? 'color: var(--apple-blue)' :
                              task.status === 'uploading' ? 'color: var(--apple-blue)' :
                              task.status === 'queue_full' ? 'color: var(--apple-orange)' :
                              task.status === 'failed' ? 'color: var(--apple-red)' : 'color: var(--apple-text-tertiary)'"
                      x-text="task.status === 'triggered' ? '✅ 已触发' :
                              task.status === 'uploaded' ? '✅ 已上传' :
                              task.status === 'uploading' ? '🔄 ' + (task.uploadProgress || '上传中...') :
                              task.status === 'queue_full' ? '⏸️ 队列满' :
                              task.status === 'failed' ? '❌ ' + task.error :
                              '⏳ 等待'">
                </span>
              </div>
            </template>
          </div>

          <div class="wizard-footer mt-4" x-show="batchPhase === 'uploading'">
            <div></div>
            <button @click="cancelBatch()" class="btn-secondary" style="color: var(--apple-red)">
              取消（保留已完成）
            </button>
          </div>
        </div>
      </div>
```

**Step 3: 验证 HTML 无语法错误**

Run: `node -e "const fs=require('fs'); const html=fs.readFileSync('public/index.html','utf8'); console.log('HTML length:', html.length)"`
Expected: 输出 HTML length 数字

**Step 4: Commit**

```bash
git add public/index.html
git commit -m "feat(batch): 新增批量预览面板和进度面板 UI"
```

---

### Task 9: 运行现有测试确保无回归

**Files:**
- 无修改，仅验证

**Step 1: 运行全部测试**

Run: `npm test`
Expected: 282 个测试全部通过（与基线一致）

**Step 2: 如有失败，修复后重新运行**

**Step 3: Commit（如有修复）**

```bash
git add -A
git commit -m "fix(batch): 修复测试回归"
```

---

### Task 10: 手动验证批量功能

**Files:**
- 无修改，仅验证

**Step 1: 启动开发服务器**

Run: `npm run dev`
Expected: 服务器正常启动

**Step 2: 浏览器验证单任务流程（回归）**

1. 打开浏览器访问应用
2. 走完向导选 original + faq
3. 点击"添加到批量列表"
4. 批量列表显示 1 个任务
5. 点击"开始分析 (1)"
6. 验证任务正常上传+触发，跳转任务列表

**Step 3: 浏览器验证批量流程**

1. 回到上传页
2. 走完向导添加任务1
3. 点击"添加更多任务"，走完向导添加任务2
4. 批量列表显示 2 个任务
5. 选择 Agent
6. 点击"开始分析 (2)"
7. 验证进度面板显示，2 个任务依次上传+触发
8. 验证跳转任务列表，2 个任务都在

**Step 4: 浏览器验证 429 策略A**

1. 添加 5 个任务到批量列表
2. 统一选一个 Agent
3. 点击"开始分析 (5)"
4. 验证前 4 个触发成功，第 5 个标记"⏸️ 队列满"
5. 验证 toast 提示"4 个已开始分析，1 个因队列满未触发"

**Step 5: Commit 最终版本**

```bash
git add -A
git commit -m "feat(batch): 批量任务分析功能完成"
```
