// FAQ文档对比分析平台 - Alpine.js 应用
document.addEventListener('alpine:init', () => {
  Alpine.data('faqApp', () => ({
    // 认证状态
    apiKey: localStorage.getItem('faq-api-key') || '',
    authenticated: false,
    authError: '',
    authLoading: false,

    // 视图状态
    currentView: 'upload', // 'upload' | 'tasks' | 'settings'
    // 主题：auto | light | dark（真正的 DOM 切换由 head 内联脚本 window.__applyTheme 完成）
    theme: localStorage.getItem('faq-theme') || 'auto',
    // 统一确认弹窗（替代原生 alert/confirm）
    modal: {
      open: false, title: '', message: '',
      confirmText: '确定', cancelText: '取消',
      destructive: false, showCancel: true, dismissible: true,
    },
    _modalResolve: null,
    toasts: [],
    _toastSeq: 0,
    tasks: [],
    currentTask: null,
    outputContent: '',
    outputFiles: [],
    scoreSummary: null,

    // ===== 实时会话（SSE 聊天）状态 =====
    // chatMessages 单条结构: { role:'agent'|'user'|'system'|'tool', roleLabel, avatar, time, html, key }
    chatMessages: [],
    chatInput: '',
    chatSending: false,
    sseStatus: 'disconnected', // 'connecting'|'connected'|'disconnected'|'error'
    _sseInstance: null,
    _sseTaskId: null,
    _seenEventKeys: null, // Set 去重 trajectory 事件

    docViewerOpen: false,
    docViewerTitle: '',
    docViewerContent: '',
    docViewerLoading: false,
    selectedTaskId: null,
    detailTab: 'result',
    taskListCollapsed: false,
    loading: false,
    moreFilesOpen: false,
    diagnosticsOpen: false,
    nowTick: Date.now(),
    lastRefreshedAt: null,
    retrying: false,

    // 上传文件
    originalFile: null,
    faqFile: null,
    originalSelectedAt: null,
    faqSelectedAt: null,
    originalLocalRefs: [],
    faqLocalRefs: [],

    // 原始文档图片
    originalImageFiles: [],
    originalDirectoryFiles: [],
    originalDirPacking: false,
    originalDirPackingStatus: '',

    // FAQ文档图片
    faqImageFiles: [],
    faqDirectoryFiles: [],
    faqDirPacking: false,
    faqDirPackingStatus: '',

    // 上传进度
    uploadStatus: '',

    // 拖拽状态
    dragover: { original: false, faq: false },

    // Agent 相关
    agents: [],
    selectedAgent: '',
    // 批量任务列表
    batchTasks: [],
    batchAgent: '',
    batchAnalyzing: false,
    batchPhase: '',
    settingsAgents: [],
    piMonitor: { running: [], recent: [], polling: false, warn: false, failStreak: 0 },
    _piMonitorTimer: null,
    showAddForm: false,
    newAgent: { id: '', name: '', model: '', thinking: 'high', timeout: 600, default: false },

    // 初始化
    init() {
      if (this.apiKey) {
        this.verifyApiKey();
      }
      setInterval(() => { this.nowTick = Date.now(); }, 1000);
    },

    // 带认证的 fetch 包装，对网络层错误做指数退避重试
    async apiFetch(url, options = {}, retryOptions = { retries: 3, baseDelay: 1000 }) {
      const headers = {
        ...(options.headers || {})
      };
      if (this.apiKey) {
        headers['X-API-Key'] = this.apiKey;
      }

      let lastError;
      for (let i = 0; i <= retryOptions.retries; i++) {
        try {
          const res = await fetch(url, { ...options, headers });

          if (res.status === 401) {
            this.apiKey = '';
            this.authenticated = false;
            localStorage.removeItem('faq-api-key');
            throw new Error('认证失败，请重新输入 API Key');
          }

          return res;
        } catch (e) {
          lastError = e;
          const isNetworkError = e.name === 'TypeError' || e.message.includes('Failed to fetch') || e.message.includes('NetworkError');
          if (!isNetworkError || i === retryOptions.retries) {
            throw e;
          }
          await new Promise(resolve => setTimeout(resolve, retryOptions.baseDelay * Math.pow(2, i)));
        }
      }
      throw lastError;
    },

    // 验证 API Key
    async verifyApiKey() {
      this.authLoading = true;
      this.authError = '';
      try {
        const res = await fetch('/api/auth/verify', {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'X-API-Key': this.apiKey
          }
        });
        const data = await res.json();
        if (data.valid) {
          localStorage.setItem('faq-api-key', this.apiKey);
          this.authenticated = true;
          this.loadTasks();
          this.loadAgents();
        } else {
          this.authError = 'API Key 无效，请检查后重试';
        }
      } catch (e) {
        this.authError = '验证失败: ' + e.message;
      } finally {
        this.authLoading = false;
      }
    },

    // 登出
    logout() {
      this.apiKey = '';
      this.authenticated = false;
      localStorage.removeItem('faq-api-key');
    },

    setTheme(t) {
      this.theme = t;
      if (window.__applyTheme) window.__applyTheme(t);
    },

    _openModal(opts) {
      return new Promise((resolve) => {
        if (this._modalResolve) { this._modalResolve(false); }
        this.modal = {
          open: true,
          title: opts.title || '',
          message: opts.message || '',
          confirmText: opts.confirmText || '确定',
          cancelText: opts.cancelText || '取消',
          destructive: !!opts.destructive,
          showCancel: opts.showCancel !== false,
          // 破坏性确认不允许 ESC/遮罩关闭（防误触）
          dismissible: !opts.destructive,
        };
        this._modalResolve = resolve;
      });
    },

    appAlert(message, title = '提示') {
      return this._openModal({ title, message, showCancel: false });
    },

    appConfirm(message, { title = '请确认', destructive = false, confirmText = '确定' } = {}) {
      return this._openModal({ title, message, destructive, confirmText });
    },

    closeModal(result) {
      this.modal.open = false;
      if (this._modalResolve) {
        this._modalResolve(result);
        this._modalResolve = null;
      }
    },

    // 加载任务列表
    async loadTasks() {
      try {
        const res = await this.apiFetch('/api/tasks');
        const data = await res.json();
        if (data.success) {
          this.tasks = data.tasks || [];
          this.lastRefreshedAt = Date.now();
        }
      } catch (e) {
        console.error('加载任务列表失败:', e);
      }
    },

    // 重置上传表单
    resetUploadForm() {
      this.originalFile = null;
      this.faqFile = null;
      this.originalSelectedAt = null;
      this.faqSelectedAt = null;
      this.originalLocalRefs = [];
      this.faqLocalRefs = [];
      this.originalImageFiles = [];
      this.originalDirectoryFiles = [];
      this.originalDirPacking = false;
      this.originalDirPackingStatus = '';
      this.faqImageFiles = [];
      this.faqDirectoryFiles = [];
      this.faqDirPacking = false;
      this.faqDirPackingStatus = '';
      this.uploadStatus = '';
      // 同步清空 DOM input.value（双重保险）
      // 防止任务创建后用户选相同文件名时 change 事件不触发
      if (this.$refs.originalInput) this.$refs.originalInput.value = '';
      if (this.$refs.faqInput) this.$refs.faqInput.value = '';
    },

    // 触发分析
    async triggerAnalysis(taskId) {
      try {
        const res = await this.apiFetch(`/api/trigger/${taskId}`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ agentId: this.selectedAgent || undefined })
        });

        // 处理 429 队列已满
        if (res.status === 429) {
          const data = await res.json();
          this.appAlert(data.error || '该 Agent 队列已满，请稍后再试', '队列已满');
          return;
        }

        const data = await res.json();
        if (data.success) {
          await this.loadTasks();
          if (this.selectedTaskId === taskId) {
            await this.selectTask(taskId);
          }

          // 展示队列/开始提示
          if (data.status === 'queued') {
            const position = typeof data.position === 'number' ? data.position : 0;
            if (position > 0) {
              // 有其他任务在前面排队
              const msg = `任务已加入队列，当前排在第 ${position + 1} 位，请耐心等待`;
              this._showToast(msg, 'info');
            } else {
              // 排在第一位，即将执行
              this._showToast('任务已加入队列，即将开始分析', 'info');
            }
          } else {
            this._showToast('任务已开始分析', 'success');
          }

          if (data.warning) {
            this.appAlert(data.warning + (data.manualMessage ? '\n\n手动消息：\n' + data.manualMessage : ''), '注意');
          }
          // 开始轮询状态
          this.startPolling(taskId);
        } else {
          this.appAlert('触发分析失败: ' + (data.error || '未知错误'));
        }
      } catch (e) {
        this.appAlert('触发失败: ' + e.message);
      }
    },

    // 单文件本地图片引用扫描（选中即扫，就地提示）
    async _scanLocalRefs(file) {
      try {
        const mdRegex = /!\[[^\]]*\]\(([^)]+)\)/g;
        const htmlRegex = /<img[^>]+src=["']([^"']+)["'][^>]*>/gi;
        const refs = [];
        const text = await file.text();
        let match;
        while ((match = mdRegex.exec(text)) !== null) {
          if (!/^https?:\/\//i.test(match[1].trim())) refs.push(match[1].trim());
        }
        while ((match = htmlRegex.exec(text)) !== null) {
          if (!/^https?:\/\//i.test(match[1].trim())) refs.push(match[1].trim());
        }
        return [...new Set(refs)];
      } catch (e) {
        // 读文件失败时兜底返回空数组，避免 refs 残留旧值
        return [];
      }
    },

    clearSelectedFile(type) {
      if (type === 'original') {
        this.originalFile = null;
        this.originalSelectedAt = null;
        this.originalLocalRefs = [];
      } else {
        this.faqFile = null;
        this.faqSelectedAt = null;
        this.faqLocalRefs = [];
      }
    },

    // 将当前上传表单的内容加入批量任务队列
    async addToBatch() {
      // 缺少原始文件或 FAQ 文件时直接返回，不加入队列
      if (!this.originalFile || !this.faqFile) return;

      // 复用选中时已扫描的本地图片引用结果
      const uniqueRefs = [...new Set([...this.originalLocalRefs, ...this.faqLocalRefs])];
      const imageRefs = { hasLocalRefs: uniqueRefs.length > 0, localRefs: uniqueRefs, count: uniqueRefs.length };

      // 构造批量任务项，快照当前表单状态
      const taskItem = {
        id: (typeof crypto !== 'undefined' && crypto.randomUUID)
          ? crypto.randomUUID()
          : Date.now() + '-' + Math.random().toString(36).slice(2),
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

      // 推入批量任务队列
      this.batchTasks.push(taskItem);

      // 若尚未设置批量分析使用的 Agent，则用当前选中的 Agent 初始化
      if (!this.batchAgent) {
        this.batchAgent = this.selectedAgent || '';
      }

      // 重置上传表单，便于继续添加下一个任务
      this.resetUploadForm();
    },

    // 批量上传图片到指定任务（支持目录压缩包标记）
    async _uploadImages(taskId, imageFiles) {
      const imgForm = new FormData();
      for (const f of imageFiles) {
        imgForm.append('images', f);
      }
      // 单文件且为目录上传压缩包时，标记后端按目录结构解压
      if (imageFiles.length === 1 && imageFiles[0].name === '__directory_upload__.zip') {
        imgForm.append('isDirectoryZip', 'true');
      }
      const res = await this.apiFetch(`/api/upload/${taskId}/images`, {
        method: 'POST', body: imgForm
      });
      const data = await res.json();
      if (!data.success) throw new Error(data.error || '图片上传失败');
    },

    // 上传单个批量任务（原始文档 + FAQ 文档 + 各自图片）
    async _uploadSingleTask(task) {
      const formData = new FormData();
      formData.append('original', task.originalFile);
      formData.append('faq', task.faqFile);
      const res = await this.apiFetch('/api/upload', { method: 'POST', body: formData });
      const data = await res.json();
      if (!data.success) throw new Error(data.error || '上传失败');
      const taskId = data.task.id;

      // 按需上传原始文档关联图片
      if (task.originalImageFiles.length > 0) {
        task.uploadProgress = '正在上传原始文档图片...';
        await this._uploadImages(taskId, task.originalImageFiles);
      }
      // 按需上传 FAQ 文档关联图片
      if (task.faqImageFiles.length > 0) {
        task.uploadProgress = '正在上传FAQ文档图片...';
        await this._uploadImages(taskId, task.faqImageFiles);
      }
      return taskId;
    },

    // 触发单个任务分析（含 429 队列满标记，供策略 A 重试判断）
    async _triggerSingleTask(taskId) {
      const res = await this.apiFetch(`/api/trigger/${taskId}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ agentId: this.batchAgent || undefined })
      });

      // 429 表示 Agent 队列已满，标记后由调用方决定重试策略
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

    // 批量分析主流程：上传 -> 触发，遇 429 队列满则停止后续触发（策略A）
    async startBatchAnalysis() {
      if (this.batchTasks.length === 0) return;
      if (!this.batchAgent) { this._showToast('请选择分析 Agent', 'warning'); return; }

      this.batchAnalyzing = true;
      this.batchPhase = 'uploading';

      try {
        // 阶段一：逐个上传文档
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
          this.appAlert('所有任务上传失败，请检查后重试', '批量上传失败');
          return;
        }

        // 阶段二：逐个触发分析，复用 BatchAnalyzer 纯函数（策略A：遇429立即停止）
        this.batchPhase = 'triggering';
        const stats = await window.BatchAnalyzer.runBatchTriggerLoop(
          uploadedTasks,
          (taskId) => this._triggerSingleTask(taskId)
        );

        // 汇总结果并提示
        const msg = window.BatchAnalyzer.summarizeBatchResult(stats);
        const hasIssue = stats.failed > 0 || stats.queueFull > 0;
        this._showToast(msg, hasIssue ? 'warning' : 'success');

        await this.loadTasks();
        this.currentView = 'tasks';
        this.batchTasks = [];
      } finally {
        this.batchAnalyzing = false;
        this.batchPhase = '';
      }
    },

    // 从批量列表移除指定任务
    removeFromBatch(index) {
      this.batchTasks.splice(index, 1);
    },

    // 取消批量分析：标记未完成任务为失败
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

    // 统一 Toast：右上角堆叠胶囊，自动消退；error 停留更久，未知类型回退 info
    _showToast(message, type = 'info', duration) {
      const safeType = ['success', 'info', 'warning', 'error'].includes(type) ? type : 'info';
      const ms = Number.isFinite(duration) ? duration : (safeType === 'error' ? 6000 : 4000);
      const id = ++this._toastSeq;
      this.toasts.push({ id, type: safeType, message, leaving: false });
      setTimeout(() => {
        const t = this.toasts.find(t => t.id === id);
        if (t) t.leaving = true;
        setTimeout(() => {
          this.toasts = this.toasts.filter(t => t.id !== id);
        }, 200);
      }, ms);
    },

    // 删除任务
    async deleteTask(taskId) {
      if (!(await this.appConfirm('删除后无法恢复。', { title: '删除此任务？', destructive: true, confirmText: '删除' }))) return;
      try {
        const res = await this.apiFetch(`/api/tasks/${taskId}`, { method: 'DELETE' });
        const data = await res.json();
        if (data.success) {
          if (this.selectedTaskId === taskId) {
            this.selectedTaskId = null;
            this.currentTask = null;
          }
          await this.loadTasks();
        } else {
          this.appAlert('删除失败: ' + (data.error || '未知错误'));
        }
      } catch (e) {
        this.appAlert('删除失败: ' + e.message);
      }
    },

    // 轮询检查状态（仅用于 UI 实时刷新，不再基于后端状态自动停止）
    // 注意：系统不再自动检测完成/失败，状态变更完全由用户决策，因此轮询需要手动管理
    _pollHandles: {},
    startPolling(taskId) {
      // 避免重复启动同一个 task 的轮询
      if (this._pollHandles[taskId]) return;
      // 注意：原实现每次轮询都调 loadTasks() 刷全列表，会放大请求数量。
      // 当前任务详情已包含 status/failCategory 等关键字段，无需额外刷列表；
      // 列表数据仅在用户主动切视图时刷新（见 selectView/loadTasks 调用方）。
      const poll = setInterval(async () => {
        try {
          const res = await this.apiFetch(`/api/tasks/${taskId}`);
          const data = await res.json();
          if (!data.task) return;
          // 仅当用户正在看这个任务时同步当前任务详情
          if (this.selectedTaskId === taskId) {
            this.currentTask = data.task;
          }
          this.lastRefreshedAt = Date.now();
          // 列表里这个 task 的关键字段就地更新（避免请求全列表）
          // 关键 bug 修复：list 中 task 的 ID 字段是 .id，不是 .taskId（meta.json 字段名是 id）
          // 此前用 t.taskId 永远找不到，导致 list 永远显示旧的 analyzing 状态
          const idx = this.tasks ? this.tasks.findIndex(t => t.id === taskId) : -1;
          if (idx >= 0) {
            this.tasks[idx] = Object.assign({}, this.tasks[idx], {
              status: data.task.status,
              failCategory: data.task.failCategory,
              failReason: data.task.failReason,
              completedAt: data.task.completedAt,
              duration: data.task.duration,
              triggeredAt: data.task.triggeredAt,
              queuedAt: data.task.queuedAt,
              queuePosition: data.task.queuePosition
            });
          }
          // 终态命中时停止轮询，并自动刷新输出内容
          if (data.task.status && data.task.status !== 'analyzing' && data.task.status !== 'queued') {
            this.stopPolling(taskId);
            try { await this.loadTasks(); } catch (_) { /* 列表刷新失败不阻塞 */ }

            // 如果用户正在看这个任务，自动重新加载输出内容
            if (this.selectedTaskId === taskId && data.task.status === 'completed') {
              try {
                const outputRes = await this.apiFetch(`/api/tasks/${taskId}`);
                const outputData = await outputRes.json();
                if (this.selectedTaskId === taskId) {
                  this.outputFiles = (outputData.output && outputData.output.files) || [];
                  this.scoreSummary = outputData.scoreSummary || null;
                  if (this.outputFiles.length > 0) {
                    const fileRes = await this.apiFetch(`/api/tasks/${taskId}/output/${this.outputFiles[0]}`);
                    const fileData = await fileRes.json();
                    if (this.selectedTaskId === taskId) {
                      this.outputContent = fileData.content || '';
                    }
                  }
                }
              } catch (_) { /* 输出加载失败不阻塞 */ }
            }
          }
        } catch (e) {
          console.error('轮询失败:', e);
        }
      }, 10000);
      this._pollHandles[taskId] = poll;
    },
    stopPolling(taskId) {
      if (this._pollHandles[taskId]) {
        clearInterval(this._pollHandles[taskId]);
        delete this._pollHandles[taskId];
      }
    },
    stopAllPolling() {
      Object.keys(this._pollHandles).forEach(id => this.stopPolling(id));
    },

    // 选中任务并加载详情
    _selectSeq: 0,  // 请求序列号，防止快速切换任务时的竞态条件
    async selectTask(taskId) {
      this.closeSse();
      this.moreFilesOpen = false;
      this.diagnosticsOpen = false;

      const seq = ++this._selectSeq;
      this.selectedTaskId = taskId;
      this.detailTab = 'result';
      this.chatMessages = [];
      this._seenEventKeys = new Set();

      try {
        const res = await this.apiFetch('/api/tasks/' + taskId);
        const data = await res.json();

        if (this._selectSeq !== seq) return;

        this.currentTask = data.task;
        this.outputFiles = (data.output && data.output.files) || [];
        this.scoreSummary = data.scoreSummary || null;
        this.lastRefreshedAt = Date.now();

        // 仅当 selectedAgent 仍是默认值时预选失败/需处理任务的 agent，避免覆盖用户手动选择
        const defaultAgentId = (this.agents.find(a => a.default) || this.agents[0] || {}).id;
        if (this.currentTask
            && (this.currentTask.status === 'failed' || this.currentTask.status === 'aborted'
                || this.displayStatus(this.currentTask) === 'needs_attention')
            && this.currentTask.agentId && this.agents.some(a => a.id === this.currentTask.agentId)
            && (!this.selectedAgent || this.selectedAgent === defaultAgentId)) {
          this.selectedAgent = this.currentTask.agentId;
        }

        if (this.outputFiles.length > 0) {
          const fileRes = await this.apiFetch('/api/tasks/' + taskId + '/output/' + this.outputFiles[0]);
          const fileData = await fileRes.json();

          if (this._selectSeq !== seq) return;

          this.outputContent = fileData.content || '';
        } else {
          this.outputContent = '';
        }

        if (this.currentTask && (this.currentTask.status === 'analyzing' || this.currentTask.status === 'queued')) {
          this.startPolling(taskId);
        }
      } catch (e) {
        console.error('加载任务详情失败:', e);
      }
    },

    // 切换到实时会话 Tab：开启 SSE
    switchToSessionTab() {
      this.detailTab = 'session';
      if (this.currentTask) {
        this.openSse(this.currentTask.id);
      }
    },

    // 切换到分析结果 Tab：如果任务已完成但内容为空，自动重新加载
    async switchToResultTab() {
      this.detailTab = 'result';
      const task = this.currentTask;
      if (task && task.status === 'completed' && !this.outputContent && this.selectedTaskId) {
        try {
          const res = await this.apiFetch(`/api/tasks/${this.selectedTaskId}`);
          const data = await res.json();
          if (this.detailTab === 'result' && this.selectedTaskId === task.id) {
            this.outputFiles = (data.output && data.output.files) || [];
            this.scoreSummary = data.scoreSummary || null;
            if (this.outputFiles.length > 0) {
              const fileRes = await this.apiFetch(`/api/tasks/${this.selectedTaskId}/output/${this.outputFiles[0]}`);
              const fileData = await fileRes.json();
              if (this.detailTab === 'result' && this.selectedTaskId === task.id) {
                this.outputContent = fileData.content || '';
              }
            }
          }
        } catch (_) { /* 加载失败不阻塞 */ }
      }
    },

    // ============ SSE 实时会话核心 ============

    // 打开 SSE 连接（同 taskId 已连接则跳过）
    openSse(taskId) {
      if (!taskId) return;
      if (this._sseInstance && this._sseTaskId === taskId) return;
      this.closeSse();

      this._sseTaskId = taskId;
      this.sseStatus = 'connecting';

      // EventSource 不支持自定义 header；后端为同源访问，
      // 浏览器若已通过 cookie/X-API-Key 鉴权，可在 URL query 上带 apiKey 兜底
      const url = `/api/tasks/${taskId}/stream` + (this.apiKey ? `?apiKey=${encodeURIComponent(this.apiKey)}` : '');
      let es;
      try {
        es = new EventSource(url);
      } catch (e) {
        this.sseStatus = 'error';
        return;
      }
      this._sseInstance = es;

      es.addEventListener('connected', () => {
        this.sseStatus = 'connected';
      });

      es.addEventListener('trajectory', (e) => {
        try {
          const evt = JSON.parse(e.data);
          this.handleTrajectoryEvent(evt);
        } catch (_) { /* 容错 */ }
      });

      es.addEventListener('warning', (e) => {
        try {
          const w = JSON.parse(e.data);
          this.appendChatMessage({
            role: 'system',
            roleLabel: '系统',
            avatar: 'i',
            html: this.escapeHtml(w.message || '提示'),
            key: 'warn-' + Date.now()
          });
        } catch (_) { /* ignore */ }
      });

      es.addEventListener('terminal', () => {
        // 后端终态后仅保留心跳，不再有新事件，主动断开避免 live-dot 恒绿误导
        this.closeSse();
      });

      es.onerror = () => {
        // 浏览器会自动重连；此处仅更新视觉状态
        this.sseStatus = 'error';
      };
    },

    // 关闭 SSE 连接
    closeSse() {
      if (this._sseInstance) {
        try { this._sseInstance.close(); } catch (_) {}
        this._sseInstance = null;
      }
      this._sseTaskId = null;
      this.sseStatus = 'disconnected';
    },

    sseStatusText() {
      switch (this.sseStatus) {
        case 'connecting': return '连接中';
        case 'connected':  return '实时';
        case 'error':      return '重连中';
        default:           return '已断开';
      }
    },

    // 把 trajectory 事件映射到聊天消息
    // 关键映射策略：
    //   - message 事件 → 按 role 直接展示（user / assistant / tool）
    //   - model.completed.assistantTexts → assistant 消息（兼容老 schema）
    //   - prompt.submitted.userMessage  → user 消息
    //   - session/session.started/.ended/model_change/thinking_level_change → system
    //   - 其他类型默默忽略，避免噪声
    handleTrajectoryEvent(evt) {
      if (!evt || !evt.type) return;
      // 事件去重（trajectory 在 watcher 重启或多 attempt 时可能重发）
      const key = this.computeEventKey(evt);
      if (this._seenEventKeys && this._seenEventKeys.has(key)) return;
      if (this._seenEventKeys) this._seenEventKeys.add(key);

      const ts = evt.ts || evt.timestamp || (evt.message && evt.message.timestamp);
      const time = ts ? this.formatTime(ts) : '';

      // ---- v3 message 事件：role/content ----
      if (evt.type === 'message' && evt.message) {
        const role = evt.message.role || 'assistant';
        const html = this.flattenContentToHtml(evt.message.content);
        if (!html) return;
        this.appendChatMessage({
          role: role === 'user' ? 'user' : (role === 'tool' ? 'tool' : 'agent'),
          roleLabel: role === 'user' ? '我' : (role === 'tool' ? '工具' : 'Agent'),
          avatar: role === 'user' ? '我' : (role === 'tool' ? 'T' : 'A'),
          time, html, key
        });
        return;
      }

      // ---- 老 schema：prompt.submitted ----
      if (evt.type === 'prompt.submitted') {
        const txt = (evt.data && evt.data.userMessage) || '';
        if (!txt) return;
        this.appendChatMessage({
          role: 'user', roleLabel: '我', avatar: '我', time,
          html: this.escapeHtml(txt), key
        });
        return;
      }

      // ---- 老 schema：model.completed.assistantTexts ----
      if (evt.type === 'model.completed') {
        const txts = (evt.data && evt.data.assistantTexts) || [];
        if (txts.length === 0) return;
        for (const t of txts) {
          if (!t) continue;
          this.appendChatMessage({
            role: 'agent', roleLabel: 'Agent', avatar: 'A', time,
            html: this.escapeHtml(t), key: key + ':' + this.chatMessages.length
          });
        }
        return;
      }

      // ---- 系统事件（轻量提示）----
      if (evt.type === 'session' || evt.type === 'session.started') {
        this.appendChatMessage({
          role: 'system', roleLabel: '会话', avatar: 'S', time,
          html: '会话开始', key
        });
        return;
      }
      if (evt.type === 'session.ended') {
        const status = (evt.data && evt.data.status) || 'ended';
        this.appendChatMessage({
          role: 'system', roleLabel: '会话', avatar: 'S', time,
          html: '会话结束（' + this.escapeHtml(status) + '）', key
        });
        return;
      }
      if (evt.type === 'model_change') {
        this.appendChatMessage({
          role: 'system', roleLabel: '模型', avatar: 'M', time,
          html: '模型切换：' + this.escapeHtml((evt.provider || '') + '/' + (evt.modelId || '?')),
          key
        });
        return;
      }
      // 其他事件不展示，避免噪声
    },

    // 生成事件去重 key（优先 v3 字段，回退到老字段）
    computeEventKey(evt) {
      // v3: messageId / id；老 schema: seq+sourceSeq+ts
      if (evt.id) return 'id:' + evt.id;
      if (evt.message && evt.message.id) return 'mid:' + evt.message.id;
      if (evt.seq != null) return 'seq:' + evt.seq + ':' + (evt.sourceSeq || 0) + ':' + (evt.ts || '');
      // 兜底：type + ts
      return (evt.type || '') + ':' + (evt.ts || evt.timestamp || Math.random());
    },

    appendChatMessage(msg) {
      this.chatMessages.push(msg);
      // 自动滚动到底部
      this.$nextTick(() => {
        const box = this.$refs.chatMessages;
        if (box) box.scrollTop = box.scrollHeight;
      });
    },

    // 把 v3 message.content（数组或字符串）压平为 HTML 片段
    flattenContentToHtml(content) {
      if (!content) return '';
      if (typeof content === 'string') return this.escapeHtml(content);
      if (!Array.isArray(content)) return this.escapeHtml(JSON.stringify(content).slice(0, 500));
      const parts = [];
      for (const c of content) {
        if (!c || typeof c !== 'object') continue;
        if (c.type === 'text' && c.text) {
          parts.push(this.escapeHtml(c.text));
        } else if (c.type === 'thinking' && c.thinking) {
          parts.push('<div class="chat-thinking">💭 ' + this.escapeHtml(c.thinking) + '</div>');
        } else if (c.type === 'toolCall') {
          const tn = c.toolName || c.name || 'tool';
          const args = c.input ? this.escapeHtml(JSON.stringify(c.input).slice(0, 300)) : '';
          parts.push('<div class="chat-tool">🔧 <code>' + this.escapeHtml(tn) + '</code>(' + args + ')</div>');
        } else if (c.type === 'toolResult') {
          const r = (c.content || c.text || '').toString().slice(0, 600);
          parts.push('<div class="chat-tool-result">✅ <pre>' + this.escapeHtml(r) + '</pre></div>');
        } else if (c.text) {
          parts.push(this.escapeHtml(c.text));
        }
      }
      return parts.join('');
    },

    escapeHtml(s) {
      if (s == null) return '';
      return String(s)
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;');
    },

    formatTime(ts) {
      try {
        const d = typeof ts === 'number' ? new Date(ts) : new Date(ts);
        if (isNaN(d.getTime())) return '';
        return d.toLocaleTimeString('zh-CN', { hour12: false });
      } catch (_) { return ''; }
    },

    canSendMessage() {
      // needs_attention 意味着进程已退出，不应可发消息，故基于展示派生状态判断
      return !!(this.currentTask && this.displayStatus(this.currentTask) === 'analyzing');
    },

    // 输入框回车：Shift+Enter 换行，单 Enter 发送
    onChatEnter(event) {
      if (event && event.shiftKey) {
        // 手动插入换行（因为 .prevent 已经阻止默认行为）
        const ta = this.$refs.chatInputArea;
        if (ta) {
          const start = ta.selectionStart;
          const end = ta.selectionEnd;
          const v = this.chatInput;
          this.chatInput = v.slice(0, start) + '\n' + v.slice(end);
          this.$nextTick(() => { ta.selectionStart = ta.selectionEnd = start + 1; });
        }
        return;
      }
      this.sendChatMessage();
    },

    // 用户发送消息：写入聊天流（乐观渲染）+ POST /messages
    async sendChatMessage() {
      if (!this.canSendMessage()) return;
      const text = (this.chatInput || '').trim();
      if (!text) return;
      if (!this.currentTask) return;

      // 乐观渲染：立刻把用户消息写入聊天窗
      this.appendChatMessage({
        role: 'user', roleLabel: '我', avatar: '我',
        time: this.formatTime(Date.now()),
        html: this.escapeHtml(text),
        key: 'local:' + Date.now()
      });
      const taskId = this.currentTask.id;
      this.chatInput = '';
      this.chatSending = true;
      try {
        const res = await this.apiFetch(`/api/tasks/${taskId}/messages`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ message: text })
        });
        const data = await res.json();
        if (!data.success) {
          this.appendChatMessage({
            role: 'system', roleLabel: '系统', avatar: '!',
            time: this.formatTime(Date.now()),
            html: '发送失败：' + this.escapeHtml(data.error || '未知错误'),
            key: 'err:' + Date.now()
          });
        }
      } catch (e) {
        this.appendChatMessage({
          role: 'system', roleLabel: '系统', avatar: '!',
          time: this.formatTime(Date.now()),
          html: '发送失败：' + this.escapeHtml(e.message),
          key: 'err:' + Date.now()
        });
      } finally {
        this.chatSending = false;
      }
    },

    // 放弃任务：标记为 aborted
    async abortTask() {
      if (!this.currentTask) return;
      if (!(await this.appConfirm('将向 OpenClaw 子进程发送 SIGTERM 终止。', { title: '放弃此任务？', destructive: true, confirmText: '放弃任务' }))) return;
      try {
        const res = await this.apiFetch(`/api/tasks/${this.currentTask.id}/abort`, { method: 'POST' });
        const data = await res.json();
        if (data.success) {
          const detail = data.childKilled
            ? '任务已放弃（子进程已终止）'
            : `任务已放弃（${data.detail || '子进程未运行'}）`;
          this._showToast(detail, 'success');
          this.closeSse();
          await this.loadTasks();
          await this.selectTask(this.currentTask.id);
        } else {
          this._showToast('放弃失败: ' + (data.error || '未知错误'), 'error');
        }
      } catch (e) {
        this._showToast('放弃失败: ' + e.message, 'error');
      }
    },

    // 一键重试：先放弃当前进程，成功后重新触发；放弃失败则中止并提示
    async retryAnalysis(taskId) {
      if (this.retrying) return;
      const ok = await this.appConfirm(
        '将先终止当前分析进程，然后重新触发分析。任务数据不会丢失。',
        { title: '重试分析？', confirmText: '重试' }
      );
      if (!ok) return;
      this.retrying = true;
      try {
        try {
          const res = await this.apiFetch(`/api/tasks/${taskId}/abort`, { method: 'POST' });
          const data = await res.json();
          if (!data.success) {
            // 后端 409 响应体只有 warning/detail 无 error 字段，需逐级兜底
            const reason = data.error || data.warning || data.detail || '未知错误';
            this.appAlert('放弃请求未完全成功：' + reason + '，请稍后在任务页重试', '重试未完成');
            return;
          }
        } catch (e) {
          this.appAlert('放弃当前进程失败：' + e.message + '，已中止重试', '重试失败');
          return;
        }
        // 重试会生成新 sessionKey，旧 SSE 绑定旧会话，必须断开由切 Tab 重开
        this.closeSse();
        await this.triggerAnalysis(taskId);
      } finally {
        this.retrying = false;
      }
    },

    // 查看结果（兼容旧代码调用）
    async viewResult(taskId) {
      this.currentView = 'tasks';
      await this.selectTask(taskId);
    },

    // 在线查看文档
    async openDocViewer(taskId, filename) {
      this.docViewerTitle = filename;
      this.docViewerContent = '';
      this.docViewerLoading = true;
      this.docViewerOpen = true;
      document.body.style.overflow = 'hidden';
      try {
        const res = await this.apiFetch(`/api/tasks/${taskId}/output/${filename}`);
        const data = await res.json();
        this.docViewerContent = data.content || '文档内容为空';
      } catch (e) {
        this.docViewerContent = '加载失败: ' + e.message;
      } finally {
        this.docViewerLoading = false;
      }
    },

    closeDocViewer() {
      this.docViewerOpen = false;
      document.body.style.overflow = '';
    },

    // 下载输出文件
    async downloadFile(taskId, filename) {
      try {
        const res = await fetch(`/api/tasks/${taskId}/output/${filename}?download=1`, {
          headers: { 'X-API-Key': this.apiKey }
        });
        if (!res.ok) throw new Error('Download failed');
        const blob = await res.blob();
        const url = URL.createObjectURL(blob);
        const a = document.createElement('a');
        a.href = url;
        a.download = filename;
        document.body.appendChild(a);
        a.click();
        document.body.removeChild(a);
        URL.revokeObjectURL(url);
      } catch (e) {
        this._showToast('下载失败: ' + e.message, 'error');
      }
    },

    // 文件选择处理
    async handleFileSelect(event, type) {
      const file = event.target.files[0];
      // 先重置 input.value，确保下次选"相同文件"也能触发 change 事件
      event.target.value = '';
      if (!file) return;
      if (type === 'original') {
        this.originalFile = file;
        this.originalSelectedAt = Date.now();
        const refs = await this._scanLocalRefs(file);
        // 扫描期间文件可能被换选/移除，仅在仍是当前文件时回填
        if (this.originalFile === file) this.originalLocalRefs = refs;
      } else if (type === 'faq') {
        this.faqFile = file;
        this.faqSelectedAt = Date.now();
        const refs = await this._scanLocalRefs(file);
        if (this.faqFile === file) this.faqLocalRefs = refs;
      }
    },

    // 文件拖拽处理
    async handleDrop(event, type) {
      event.preventDefault();
      this.dragover[type] = false;
      const file = event.dataTransfer.files[0];
      if (!file) return;
      if (type === 'original') {
        this.originalFile = file;
        this.originalSelectedAt = Date.now();
        const refs = await this._scanLocalRefs(file);
        // 扫描期间文件可能被换选/移除，仅在仍是当前文件时回填
        if (this.originalFile === file) this.originalLocalRefs = refs;
      } else if (type === 'faq') {
        this.faqFile = file;
        this.faqSelectedAt = Date.now();
        const refs = await this._scanLocalRefs(file);
        if (this.faqFile === file) this.faqLocalRefs = refs;
      }
    },

    handleDragOver(event, type) {
      event.preventDefault();
      this.dragover[type] = true;
    },

    handleDragLeave(type) {
      this.dragover[type] = false;
    },

    // 处理目录选择
    async handleDirectorySelect(event, type) {
      const files = Array.from(event.target.files);
      if (files.length === 0) return;

      // 过滤图片文件
      const IMAGE_EXTENSIONS = /\.(jpg|jpeg|png|gif|bmp|webp)$/i;
      const imageFiles = files.filter(f => IMAGE_EXTENSIONS.test(f.name));

      if (imageFiles.length === 0) {
        this._showToast('所选目录中没有找到图片文件', 'warning');
        return;
      }

      // 安全限制
      const MAX_FILES = 500;
      const MAX_TOTAL_SIZE = 200 * 1024 * 1024; // 200MB

      if (imageFiles.length > MAX_FILES) {
        this.appAlert(`目录中图片文件过多（${imageFiles.length}个），最多支持${MAX_FILES}个`);
        return;
      }

      const totalSize = imageFiles.reduce((sum, f) => sum + f.size, 0);
      if (totalSize > MAX_TOTAL_SIZE) {
        this.appAlert(`目录总大小超过限制（${(totalSize / 1024 / 1024).toFixed(1)}MB），最多支持200MB`);
        return;
      }

      // 设置对应类型的打包状态
      const packingKey = type === 'original' ? 'originalDirPacking' : 'faqDirPacking';
      const statusKey = type === 'original' ? 'originalDirPackingStatus' : 'faqDirPackingStatus';
      const filesKey = type === 'original' ? 'originalImageFiles' : 'faqImageFiles';
      const dirFilesKey = type === 'original' ? 'originalDirectoryFiles' : 'faqDirectoryFiles';

      this[packingKey] = true;
      this[statusKey] = `正在打包 ${imageFiles.length} 个图片文件...`;

      try {
        const zip = new JSZip();

        for (const file of imageFiles) {
          // webkitRelativePath: "images/subfolder/pic.jpg"
          // 保留完整相对路径
          const relativePath = file.webkitRelativePath;
          this[statusKey] = `正在打包: ${relativePath}`;
          const content = await file.arrayBuffer();
          zip.file(relativePath, content);
        }

        this[statusKey] = '正在生成 ZIP 文件...';
        const zipBlob = await zip.generateAsync({ type: 'blob', compression: 'DEFLATE', compressionOptions: { level: 3 } });

        // 创建一个虚拟 File 对象
        const zipFile = new File([zipBlob], '__directory_upload__.zip', { type: 'application/zip' });

        // 存储到对应的状态变量
        this[filesKey] = [zipFile];
        this[dirFilesKey] = imageFiles.map(f => f.webkitRelativePath);

        this[statusKey] = `打包完成！${imageFiles.length} 个文件 → ${(zipBlob.size / 1024 / 1024).toFixed(1)}MB`;
      } catch (err) {
        this.appAlert('目录打包失败: ' + err.message);
        console.error('Directory packing error:', err);
      } finally {
        setTimeout(() => {
          this[packingKey] = false;
        }, 2000);
      }

      // 重置 input
      event.target.value = '';
    },

    // 移除原始文档图片
    removeOriginalImage(index) {
      this.originalImageFiles.splice(index, 1);
      this.originalDirectoryFiles = [];
    },

    // 移除FAQ文档图片
    removeFaqImage(index) {
      this.faqImageFiles.splice(index, 1);
      this.faqDirectoryFiles = [];
    },

    // 格式化日期
    formatDate(iso) {
      if (!iso) return '-';
      return new Date(iso).toLocaleString('zh-CN', {
        year: 'numeric',
        month: '2-digit',
        day: '2-digit',
        hour: '2-digit',
        minute: '2-digit'
      });
    },

    // 格式化时长（秒 → "X分Y秒" / "X小时Y分"）
    formatDuration(sec) {
      if (sec == null || isNaN(sec)) return '-';
      sec = Math.max(0, Math.floor(sec));
      const h = Math.floor(sec / 3600);
      const m = Math.floor((sec % 3600) / 60);
      const s = sec % 60;
      if (h > 0) return `${h}小时${m}分`;
      if (m > 0) return `${m}分${s}秒`;
      return `${s}秒`;
    },

    // ===== 实时会话相关方法已迁移到 SSE 章节（见 switchToSessionTab/openSse 等） =====
    // 历史遗留的"获取 Agent 信息""催促 Agent"功能已下线：
    //   - fetchAgentInfo / continueTask: 不再需要，状态条直接显示在聊天界面
    //   - openNudgeDialog / sendNudge: 由通用消息输入框替代
    //   - 旧版 fetchSession: 由 SSE 实时流替代

    // 加载 trajectory 事件流（保留：仅供历史回放查看，非实时）
    trajectoryEvents: [],
    trajectoryLoading: false,
    trajectoryFull: false,
    showTrajectoryModal: false,
    async loadTrajectory(full = false) {
      if (!this.currentTask) return;
      this.trajectoryLoading = true;
      try {
        const url = `/api/tasks/${this.currentTask.id}/trajectory${full ? '?full=1' : ''}`;
        const res = await this.apiFetch(url);
        const data = await res.json();
        if (data.success) {
          this.trajectoryEvents = data.events || [];
          this.trajectoryFull = full;
          this.showTrajectoryModal = true;
          if (this.trajectoryEvents.length === 0) {
            this._showToast(data.message || 'trajectory 暂无事件', 'info');
          }
        } else {
          this._showToast('加载会话失败: ' + (data.error || '未知错误'), 'error');
        }
      } catch (e) {
        this._showToast('加载会话失败: ' + e.message, 'error');
      } finally {
        this.trajectoryLoading = false;
      }
    },

    // 格式化 trajectory 事件用于人类阅读
    formatTrajectoryEvent(evt) {
      if (!evt || !evt.type) return '';
      // v3 schema 用 .timestamp; 老 trajectory.jsonl schema 用 .ts; 兜底 detail.timestamp
      const tsRaw = evt.ts || evt.timestamp || (evt.message && evt.message.timestamp) || null;
      let tsStr = '';
      if (tsRaw) {
        try {
          const d = typeof tsRaw === 'number' ? new Date(tsRaw) : new Date(tsRaw);
          if (!isNaN(d.getTime())) tsStr = d.toLocaleTimeString('zh-CN');
        } catch (_) { /* ignore */ }
      }
      const head = `[${tsStr}] ${evt.type}`;

      // 把 v3 schema content 数组化简为可读文字
      const flattenContent = (content) => {
        if (!content) return '';
        if (typeof content === 'string') return content;
        if (!Array.isArray(content)) return JSON.stringify(content).slice(0, 500);
        const parts = [];
        for (const c of content) {
          if (!c || typeof c !== 'object') continue;
          if (c.type === 'text' && c.text) parts.push(c.text);
          else if (c.type === 'thinking' && c.thinking) parts.push('💭 ' + c.thinking);
          else if (c.type === 'toolCall') {
            const tn = c.toolName || c.name || 'tool';
            const args = c.input ? JSON.stringify(c.input).slice(0, 300) : '';
            parts.push(`🔧 ${tn}(${args})`);
          } else if (c.type === 'toolResult') {
            const r = (c.content || c.text || '').toString().slice(0, 400);
            parts.push(`✅ ${r}`);
          } else if (c.text) {
            parts.push(c.text);
          }
        }
        return parts.join('\n').slice(0, 800);
      };

      try {
        // ---- OpenClaw v3 schema ----
        if (evt.type === 'session') {
          const v = evt.version ? ` v${evt.version}` : '';
          return `${head}${v}  cwd=${evt.cwd || '?'}  id=${(evt.id || '').slice(0, 8)}`;
        }
        if (evt.type === 'model_change') {
          return `${head}  ${evt.provider || ''}/${evt.modelId || '?'}`;
        }
        if (evt.type === 'thinking_level_change') {
          return `${head}  level=${evt.thinkingLevel || '?'}`;
        }
        if (evt.type === 'custom') {
          const ct = evt.customType || '';
          const detail = evt.data ? JSON.stringify(evt.data).slice(0, 200) : '';
          return `${head}  ${ct}  ${detail}`;
        }
        if (evt.type === 'message') {
          const role = (evt.message && evt.message.role) || '?';
          const body = flattenContent(evt.message && evt.message.content);
          return `${head}  [${role}]\n  ${body || '(empty)'}`;
        }

        // ---- 老 trajectory schema（向后兼容）----
        if (evt.type === 'session.started') return `${head}  开始会话`;
        if (evt.type === 'session.ended') {
          const status = evt.data && evt.data.status;
          const term = evt.data && evt.data.terminalError;
          return `${head}  ${status || ''}${term ? ` / ${term}` : ''}`;
        }
        if (evt.type === 'model.completed') {
          const msgs = (evt.data && evt.data.messagesSnapshot) || [];
          const lastAsst = [...msgs].reverse().find(m => m && m.role === 'assistant');
          const stop = lastAsst && lastAsst.stopReason;
          const txts = (evt.data && evt.data.assistantTexts) || [];
          const preview = (txts[0] || '').slice(0, 200);
          return `${head}  stopReason=${stop || '?'}\n  ${preview ? '➤ ' + preview : '(no assistant text)'}`;
        }
        if (evt.type === 'prompt.submitted') {
          const msg = (evt.data && evt.data.userMessage) || '';
          return `${head}  ${msg.slice(0, 200)}`;
        }
        if (evt.type === 'context.compiled') {
          const tools = (evt.data && evt.data.tools) || [];
          const imgs = (evt.data && evt.data.imagesCount) || 0;
          return `${head}  tools=${Array.isArray(tools) ? tools.length : 0}  images=${imgs}`;
        }
        if (evt.type === 'trace.metadata' || evt.type === 'trace.artifacts') {
          return head;
        }

        // ---- 未知类型：尽力打印一些 ----
        const summary = JSON.stringify({ ...evt, type: undefined }).slice(0, 300);
        return `${head}  ${summary}`;
      } catch (e) {
        return head;
      }
    },

    // 展示状态派生（纯函数在 taskDisplay.js，绝不回写后端状态）
    displayStatus(task) {
      return window.TaskDisplay.deriveDisplayStatus(task);
    },

    displayBadgeClass(task) {
      const map = {
        pending: 'badge-pending',
        queued: 'badge-queued',
        analyzing: 'badge-analyzing',
        needs_attention: 'badge-attention',
        completed: 'badge-completed',
        failed: 'badge-failed',
        aborted: 'badge-aborted',
      };
      return map[this.displayStatus(task)] || 'badge-pending';
    },

    displayStatusText(task) {
      const ds = this.displayStatus(task);
      let text = window.TaskDisplay.displayStatusMeta(ds).label;
      if (ds === 'queued') {
        const pos = window.TaskDisplay.resolveQueuePosition(task, this.tasks);
        if (typeof pos === 'number') text += ` (第${pos + 1}位)`;
      }
      if (ds === 'analyzing') {
        const el = window.TaskDisplay.formatElapsed(task && task.triggeredAt, this.nowTick);
        if (el) text += ' · ' + el;
      }
      return text;
    },

    // 渲染Markdown内容
    renderMarkdown(content) {
      if (typeof marked !== 'undefined' && marked.parse) {
        return marked.parse(content);
      }
      // 降级：简单文本显示
      return content;
    },

    // 智能渲染：根据文件名 / 内容类型选择 JSON 美化 或 Markdown 渲染
    // JSON 文件用语法高亮的 <pre> 块呈现；Markdown 文件走 marked.parse
    // filename 缺省时回退到 markdown 渲染（保留旧行为）
    renderDocContent(content, filename) {
      const isJson = (filename && /\.json$/i.test(filename))
        || (typeof content === 'string'
            && content.trim().length > 0
            && (content.trim()[0] === '{' || content.trim()[0] === '['));
      if (isJson) {
        let pretty = content;
        try {
          // 已经是字符串的情况下，先 parse 再 stringify 以美化
          pretty = JSON.stringify(JSON.parse(content), null, 2);
        } catch (_e) {
          // 解析失败保留原文（仍以 pre 显示等宽字体）
        }
        const escaped = String(pretty)
          .replace(/&/g, '&amp;')
          .replace(/</g, '&lt;')
          .replace(/>/g, '&gt;');
        // 简单 JSON 语法高亮（key / string / number / boolean / null）
        const highlighted = escaped.replace(
          /(&quot;[^&]*?&quot;)(\s*:)?|\b(true|false|null)\b|(-?\d+(?:\.\d+)?)/g,
          (_m, str, colon, bool, num) => {
            if (str) {
              const cls = colon ? 'json-key' : 'json-string';
              return '<span class="' + cls + '">' + str + '</span>' + (colon || '');
            }
            if (bool) return '<span class="json-bool">' + bool + '</span>';
            if (num) return '<span class="json-num">' + num + '</span>';
            return _m;
          }
        );
        return '<pre class="json-viewer">' + highlighted + '</pre>';
      }
      return this.renderMarkdown(content);
    },

    scorePercent(score) {
      const s = this.scoreSummary;
      if (!s || !s.total_questions) return 0;
      const dist = s.score_distribution;
      const key = 'score_' + score;
      return Math.round(((dist[key] || 0) / s.total_questions) * 100);
    },

    scoreColor(score) {
      return { 1: 'var(--success)', 2: 'var(--warning)', 3: 'var(--danger)' }[score] || 'var(--gray-500)';
    },

    scoreLabel(score) {
      return { 1: '完全一致', 2: '部分偏差', 3: '严重错误' }[score] || '';
    },

    scoreDonutDasharray(score) {
      const pct = this.scorePercent(score);
      const circumference = 2 * Math.PI * 42;
      const filled = (pct / 100) * circumference;
      return filled + ' ' + (circumference - filled);
    },

    // 切换视图
    switchView(view) {
      this.currentView = view;
      if (view === 'tasks') {
        this.loadTasks();
        // 自动选中第一个任务
        this.$nextTick(() => {
          if (this.tasks.length > 0 && !this.selectedTaskId) {
            this.selectTask(this.tasks[0].id);
          }
        });
      }
      if (view === 'settings') {
        this.loadSettingsAgents();
        this.loadPiMonitor();
      } else {
        clearTimeout(this._piMonitorTimer);
        this.piMonitor.polling = false;
      }
    },

    // 添加更多任务：滚回选择区并脉冲高亮（同屏时滚动无位移，高亮保证有可见反馈）
    focusUploadColumns() {
      const el = document.querySelector('.upload-columns');
      if (!el) return;
      el.scrollIntoView({ behavior: 'smooth', block: 'start' });
      el.classList.remove('upload-columns--pulse');
      void el.offsetWidth;
      el.classList.add('upload-columns--pulse');
      setTimeout(() => el.classList.remove('upload-columns--pulse'), 1300);
    },

    // 加载 Agent 列表
    async loadAgents() {
      try {
        const res = await this.apiFetch('/api/settings/agents');
        const data = await res.json();
        if (data.success) {
          this.agents = data.agents || [];
          // 注意：selectTask 的 failed/aborted agent 预选依赖 agents 已就绪，此处仅设默认值，勿在其后覆盖 selectedAgent
          const defaultAgent = this.agents.find(a => a.default) || this.agents[0];
          if (defaultAgent) {
            this.selectedAgent = defaultAgent.id;
            // 同步给批量分析所用的 agent，避免 select 视图已选但 model 仍为空导致按钮 disabled
            if (!this.batchAgent) this.batchAgent = defaultAgent.id;
          }
        }
      } catch (e) {
        console.error('加载Agent列表失败:', e);
      }
    },

    // 加载设置页 Agent 列表（用于编辑）
    async loadSettingsAgents() {
      try {
        const res = await this.apiFetch('/api/settings/agents');
        const data = await res.json();
        if (data.success) this.settingsAgents = JSON.parse(JSON.stringify(data.agents));
      } catch (e) {
        console.error('加载设置失败:', e);
      }
    },

    async loadPiMonitor() {
      try {
        const res = await this.apiFetch('/api/settings/pi-monitor');
        const data = await res.json();
        if (data.success) {
          this.piMonitor.running = data.running || [];
          this.piMonitor.recent = data.recent || [];
          this.piMonitor.failStreak = 0;
          this.piMonitor.warn = false;
        }
      } catch (e) {
        this.piMonitor.failStreak++;
        if (this.piMonitor.failStreak >= 3) this.piMonitor.warn = true;
      }
      this._piMonitorTick();
    },

    // 有运行任务且停留在 settings 视图时 4s 轮询，否则停止
    _piMonitorTick() {
      clearTimeout(this._piMonitorTimer);
      const active = this.currentView === 'settings' && this.piMonitor.running.length > 0;
      this.piMonitor.polling = active;
      if (active) this._piMonitorTimer = setTimeout(() => this.loadPiMonitor(), 4000);
    },

    async piMonitorNudge(taskId) {
      const res = await this.apiFetch(`/api/tasks/${taskId}/nudge`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ message: '请尽快完成分析并产出三个输出文件' })
      });
      const data = await res.json().catch(() => ({}));
      this._showToast(data.success ? '催促已发送' : (data.error || '催促失败'), data.success ? 'success' : 'error');
      this.loadPiMonitor();
    },

    async piMonitorAbort(taskId) {
      if (!confirm(`确认放弃任务 ${taskId}？`)) return;
      const res = await this.apiFetch(`/api/tasks/${taskId}/abort`, { method: 'POST' });
      const data = await res.json().catch(() => ({}));
      this._showToast(data.success ? '任务已放弃' : (data.error || '放弃失败'), data.success ? 'success' : 'error');
      this.loadPiMonitor();
    },

    async piMonitorRetry(taskId) {
      const res = await this.apiFetch(`/api/trigger/${taskId}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({})
      });
      const data = await res.json().catch(() => ({}));
      this._showToast(data.success ? '已重新触发' : (data.error || '触发失败'), data.success ? 'success' : 'error');
      this.loadPiMonitor();
    },

    // 保存 Agent 配置
    async saveAgents() {
      try {
        const res = await this.apiFetch('/api/settings/agents', {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ agents: this.settingsAgents })
        });
        const data = await res.json();
        if (data.success) {
          this.agents = data.agents;
          const defaultAgent = this.agents.find(a => a.default) || this.agents[0];
          if (defaultAgent) this.selectedAgent = defaultAgent.id;
          this._showToast('配置保存成功', 'success');
        } else {
          this.appAlert('保存失败: ' + data.error);
        }
      } catch (e) {
        this.appAlert('保存失败: ' + e.message);
      }
    },

    // 添加 Agent
    addNewAgent() {
      if (!this.newAgent.id || !this.newAgent.name || !this.newAgent.model) {
        this._showToast('请填写 ID、名称和模型', 'warning');
        return;
      }
      this.settingsAgents.push({ ...this.newAgent });
      this.newAgent = { id: '', name: '', model: '', thinking: 'high', timeout: 600, default: false };
      this.showAddForm = false;
    },

    // 删除 Agent
    removeAgent(index) {
      if (this.settingsAgents.length <= 1) {
        this._showToast('至少保留一个 Agent', 'warning');
        return;
      }
      this.settingsAgents.splice(index, 1);
    },

    // 设置默认 Agent
    setDefaultAgent(index) {
      this.settingsAgents.forEach((a, i) => a.default = (i === index));
    }
  }));
});
