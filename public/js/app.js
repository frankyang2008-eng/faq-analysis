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
    tasks: [],
    currentTask: null,
    outputContent: '',
    outputFiles: [],

    // Agent 信息弹窗状态
    showAgentInfoModal: false,
    agentInfo: null,
    agentInfoLoading: false,

    // 催促弹窗状态
    showNudgeModal: false,
    nudgeCandidates: [],
    selectedNudgeIdx: null,
    customNudgeMessage: '',
    nudgeSending: false,
    docViewerOpen: false,
    docViewerTitle: '',
    docViewerContent: '',
    docViewerLoading: false,
    selectedTaskId: null,
    detailTab: 'result',
    sessionEvents: [],
    sessionLoading: false,
    sessionMessage: '',
    taskListCollapsed: false,
    loading: false,

    // 上传文件
    originalFile: null,
    faqFile: null,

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

    // 图片引用检测状态
    imageRefsDetected: false,
    detectedImageRefs: null,
    currentTaskId: null,
    imageValidationResult: null,
    imageValidating: false,

    // 拖拽状态
    dragover: { original: false, faq: false },

    // Agent 相关
    agents: [],
    selectedAgent: '',
    settingsAgents: [],
    showAddForm: false,
    newAgent: { id: '', name: '', model: '', thinking: 'high', timeout: 600, default: false },

    // 向导状态
    currentStep: 1,
    totalSteps: 2,
    stepConfig: [
      { num: 1, title: '上传原始文档', subtitle: '技术参考文档（.md 格式）' },
      { num: 2, title: '上传FAQ文档', subtitle: '待分析的FAQ文档（.md 格式）' },
    ],

    // 初始化
    init() {
      if (this.apiKey) {
        this.verifyApiKey();
      }
    },

    // 带认证的 fetch 包装
    async apiFetch(url, options = {}) {
      const headers = {
        ...(options.headers || {})
      };
      if (this.apiKey) {
        headers['X-API-Key'] = this.apiKey;
      }

      const res = await fetch(url, { ...options, headers });

      if (res.status === 401) {
        this.apiKey = '';
        this.authenticated = false;
        localStorage.removeItem('faq-api-key');
        throw new Error('认证失败，请重新输入 API Key');
      }

      return res;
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

    // 加载任务列表
    async loadTasks() {
      try {
        const res = await this.apiFetch('/api/tasks');
        const data = await res.json();
        if (data.success) {
          this.tasks = data.tasks || [];
        }
      } catch (e) {
        console.error('加载任务列表失败:', e);
      }
    },

    // 创建任务并上传文档
    async createTask() {
      if (!this.originalFile || !this.faqFile) {
        alert('请选择原始文档和FAQ文档');
        return;
      }

      this.loading = true;
      this.uploadStatus = '正在上传文档...';
      try {
        // 1. 上传文档
        const formData = new FormData();
        formData.append('original', this.originalFile);
        formData.append('faq', this.faqFile);

        const res = await this.apiFetch('/api/upload', { method: 'POST', body: formData });
        const data = await res.json();

        if (!data.success) throw new Error(data.error || '上传失败');

        const taskId = data.task.id;

        // 2. 上传原始文档图片（如有）
        if (this.originalImageFiles.length > 0) {
          this.uploadStatus = '正在上传原始文档图片...';
          const imgForm = new FormData();
          for (const f of this.originalImageFiles) {
            imgForm.append('images', f);
          }
          if (this.originalImageFiles.length === 1 && this.originalImageFiles[0].name === '__directory_upload__.zip') {
            imgForm.append('isDirectoryZip', 'true');
          }
          await this.apiFetch(`/api/upload/${taskId}/images`, { method: 'POST', body: imgForm });
        }

        // 3. 上传FAQ文档图片（如有）
        if (this.faqImageFiles.length > 0) {
          this.uploadStatus = '正在上传FAQ文档图片...';
          const imgForm = new FormData();
          for (const f of this.faqImageFiles) {
            imgForm.append('images', f);
          }
          if (this.faqImageFiles.length === 1 && this.faqImageFiles[0].name === '__directory_upload__.zip') {
            imgForm.append('isDirectoryZip', 'true');
          }
          await this.apiFetch(`/api/upload/${taskId}/images`, { method: 'POST', body: imgForm });
        }

        // 4. 检查图片引用
        if (data.imageRefs && data.imageRefs.hasLocalRefs &&
            this.originalImageFiles.length === 0 && this.faqImageFiles.length === 0) {
          // 有图片引用但未上传图片 → 提示用户
          this.imageRefsDetected = true;
          this.detectedImageRefs = data.imageRefs;
          this.currentTaskId = taskId;
          this.uploadStatus = '';
          this.loading = false;
          return;
        }

        // 5. 完成
        this.uploadStatus = '任务创建成功！';
        this.resetUploadForm();
        await this.loadTasks();
        this.currentView = 'tasks';
      } catch (e) {
        alert('上传失败: ' + e.message);
      } finally {
        this.loading = false;
        this.uploadStatus = '';
      }
    },

    // 重置上传表单
    resetUploadForm() {
      this.originalFile = null;
      this.faqFile = null;
      this.originalImageFiles = [];
      this.originalDirectoryFiles = [];
      this.originalDirPacking = false;
      this.originalDirPackingStatus = '';
      this.faqImageFiles = [];
      this.faqDirectoryFiles = [];
      this.faqDirPacking = false;
      this.faqDirPackingStatus = '';
      this.uploadStatus = '';
      this.imageRefsDetected = false;
      this.detectedImageRefs = null;
      this.currentTaskId = null;
      this.imageValidationResult = null;
      this.currentStep = 1;
      // 同步清空 DOM input.value（双重保险）
      // 防止任务创建后用户选相同文件名时 change 事件不触发
      if (this.$refs.originalInput) this.$refs.originalInput.value = '';
      if (this.$refs.faqInput) this.$refs.faqInput.value = '';
    },

    // 上传图片并验证（图片检测后使用）
    async uploadImagesForTask() {
      if (!this.currentTaskId) {
        alert('请选择图片文件');
        return;
      }
      const imageFiles = this.originalImageFiles.length > 0 ? this.originalImageFiles : this.faqImageFiles;
      if (imageFiles.length === 0) {
        alert('请选择图片文件');
        return;
      }

      this.loading = true;
      try {
        const imgForm = new FormData();
        for (const f of imageFiles) {
          imgForm.append('images', f);
        }

        // 如果是目录上传（文件名为 __directory_upload__.zip），标记为目录 ZIP
        if (imageFiles.length === 1 && imageFiles[0].name === '__directory_upload__.zip') {
          imgForm.append('isDirectoryZip', 'true');
        }

        const res = await this.apiFetch(`/api/upload/${this.currentTaskId}/images`, {
          method: 'POST',
          body: imgForm
        });
        const data = await res.json();
        if (data.success) {
          // 上传后自动验证
          await this.validateImages();
        } else {
          alert('图片上传失败: ' + (data.error || '未知错误'));
        }
      } catch (e) {
        alert('上传失败: ' + e.message);
      } finally {
        this.loading = false;
      }
    },

    // 验证图片完整性
    async validateImages() {
      if (!this.currentTaskId) return;
      this.imageValidating = true;
      try {
        const res = await this.apiFetch(`/api/upload/${this.currentTaskId}/images/validate`);
        const data = await res.json();
        this.imageValidationResult = data;
      } catch (e) {
        alert('验证失败: ' + e.message);
      } finally {
        this.imageValidating = false;
      }
    },

    // 完成任务创建（图片验证通过后）
    async finishTaskCreation() {
      this.resetUploadForm();
      await this.loadTasks();
      this.currentView = 'tasks';
    },

    // 跳过图片引用警告
    async skipImageWarning() {
      this.imageRefsDetected = false;
      this.resetUploadForm();
      await this.loadTasks();
      this.currentView = 'tasks';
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
          alert('⚠️ ' + (data.error || '该 Agent 队列已满，请稍后再试'));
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
            alert(data.warning + (data.manualMessage ? '\n\n手动消息：\n' + data.manualMessage : ''));
          }
          // 开始轮询状态
          this.startPolling(taskId);
        } else {
          alert('触发分析失败: ' + (data.error || '未知错误'));
        }
      } catch (e) {
        alert('触发失败: ' + e.message);
      }
    },

    // 简易 Toast 提示（非阻断式）
    _showToast(message, type = 'info') {
      const colors = {
        info: { bg: 'rgba(0, 122, 255, 0.9)', icon: 'ℹ️' },
        success: { bg: 'rgba(52, 199, 89, 0.9)', icon: '✅' },
        warning: { bg: 'rgba(255, 149, 0, 0.9)', icon: '⚠️' }
      };
      const style = colors[type] || colors.info;
      const toast = document.createElement('div');
      toast.style.cssText = `
        position: fixed; bottom: 24px; left: 50%; transform: translateX(-50%);
        background: ${style.bg}; color: #fff; padding: 10px 20px; border-radius: 12px;
        font-size: 13px; font-weight: 500; z-index: 9999; white-space: nowrap;
        box-shadow: 0 4px 20px rgba(0,0,0,0.15); backdrop-filter: blur(10px);
        transition: opacity 0.3s ease;
      `;
      toast.textContent = style.icon + ' ' + message;
      document.body.appendChild(toast);
      setTimeout(() => {
        toast.style.opacity = '0';
        setTimeout(() => toast.remove(), 300);
      }, 3500);
    },

    // 删除任务
    async deleteTask(taskId) {
      if (!confirm('确定要删除此任务吗？删除后无法恢复。')) return;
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
          alert('删除失败: ' + (data.error || '未知错误'));
        }
      } catch (e) {
        alert('删除失败: ' + e.message);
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
              duration: data.task.duration
            });
          }
          // 终态命中时停止轮询，避免长时间空跑；并主动刷一次列表避免就地更新仍漏字段
          if (data.task.status && data.task.status !== 'analyzing' && data.task.status !== 'queued') {
            this.stopPolling(taskId);
            // 兜底：终态时刷一次列表，确保 UI 上无遗漏字段（如 imageCount/agentInfo 等）
            try { await this.loadTasks(); } catch (_) { /* 列表刷新失败不阻塞 */ }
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
    async selectTask(taskId) {
      this.selectedTaskId = taskId;
      this.detailTab = 'result';
      this.sessionEvents = [];
      this.sessionMessage = '';

      try {
        const res = await this.apiFetch('/api/tasks/' + taskId);
        const data = await res.json();
        this.currentTask = data.task;
        this.outputFiles = (data.output && data.output.files) || [];

        if (this.outputFiles.length > 0) {
          const fileRes = await this.apiFetch('/api/tasks/' + taskId + '/output/' + this.outputFiles[0]);
          const fileData = await fileRes.json();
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

    // 获取会话内容
    async fetchSession(taskId) {
      this.sessionLoading = true;
      this.sessionMessage = '';
      try {
        const res = await this.apiFetch('/api/tasks/' + taskId + '/session');
        const data = await res.json();
        if (data.events && data.events.length > 0) {
          this.sessionEvents = data.events;
        } else {
          this.sessionMessage = data.message || '暂无会话记录（可能是旧任务）';
        }
      } catch (e) {
        this.sessionMessage = '获取失败: ' + e.message;
      } finally {
        this.sessionLoading = false;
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
        alert('下载失败: ' + e.message);
      }
    },

    // 文件选择处理
    handleFileSelect(event, type) {
      const files = event.target.files;
      if (type === 'original' && files[0]) {
        this.originalFile = files[0];
        // 不再自动跳到下一步：用户可能还要选图片目录（可选），
        // 让用户自行确认后点"下一步"按钮。
      } else if (type === 'faq' && files[0]) {
        this.faqFile = files[0];
      }
      // 重置 input.value，确保下次选"相同文件"也能触发 change 事件
      // （HTML input type=file 经典 bug：浏览器判定 value 未变就不派发 change）
      // 与 handleDirectorySelect 保持一致的处理方式
      event.target.value = '';
    },

    // 文件拖拽处理
    handleDrop(event, type) {
      event.preventDefault();
      this.dragover[type] = false;
      const files = event.dataTransfer.files;
      if (type === 'original' && files[0]) {
        this.originalFile = files[0];
        // 同 handleFileSelect：不自动 nextStep，让用户继续选图片目录或主动点"下一步"
      } else if (type === 'faq' && files[0]) {
        this.faqFile = files[0];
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
        alert('所选目录中没有找到图片文件');
        return;
      }

      // 安全限制
      const MAX_FILES = 500;
      const MAX_TOTAL_SIZE = 200 * 1024 * 1024; // 200MB

      if (imageFiles.length > MAX_FILES) {
        alert(`目录中图片文件过多（${imageFiles.length}个），最多支持${MAX_FILES}个`);
        return;
      }

      const totalSize = imageFiles.reduce((sum, f) => sum + f.size, 0);
      if (totalSize > MAX_TOTAL_SIZE) {
        alert(`目录总大小超过限制（${(totalSize / 1024 / 1024).toFixed(1)}MB），最多支持200MB`);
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
        alert('目录打包失败: ' + err.message);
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

    // ===== 实时会话：手动控制 Agent =====

    // 获取 Agent 工作状态信息
    async fetchAgentInfo() {
      if (!this.currentTask) return;
      this.agentInfoLoading = true;
      try {
        const res = await this.apiFetch(`/api/tasks/${this.currentTask.id}/agent-info`);
        const data = await res.json();
        if (data.success) {
          this.agentInfo = data.agentInfo;
          this.showAgentInfoModal = true;
        } else {
          this._showToast('获取 Agent 信息失败: ' + (data.error || '未知错误'), 'error');
        }
      } catch (e) {
        this._showToast('获取失败: ' + e.message, 'error');
      } finally {
        this.agentInfoLoading = false;
      }
    },

    // 继续运行：仅关闭弹窗，不做任何后端操作
    continueTask() {
      this.showAgentInfoModal = false;
    },

    // 放弃任务：标记为 aborted
    async abortTask() {
      if (!this.currentTask) return;
      if (!confirm('确定要放弃此任务吗？将向 OpenClaw 子进程发送 SIGTERM 终止。')) return;
      try {
        const res = await this.apiFetch(`/api/tasks/${this.currentTask.id}/abort`, { method: 'POST' });
        const data = await res.json();
        if (data.success) {
          // 升级提示：明确告诉用户子进程是否真的被杀
          const detail = data.childKilled
            ? '任务已放弃（子进程已终止）'
            : `任务已放弃（${data.detail || '子进程未运行'}）`;
          this._showToast(detail, 'success');
          this.showAgentInfoModal = false;
          await this.loadTasks();
          await this.selectTask(this.currentTask.id);
        } else {
          this._showToast('放弃失败: ' + (data.error || '未知错误'), 'error');
        }
      } catch (e) {
        this._showToast('放弃失败: ' + e.message, 'error');
      }
    },

    // 加载 trajectory 事件流（需求 #1：会话可见性）
    // 让用户能查看 agent 的所有会话内容：思考过程、tool 调用、中间结果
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

    // 打开催促弹窗：生成 3 条候选催促信息
    openNudgeDialog() {
      if (!this.currentTask) return;
      // 智能生成 3 条候选（符合严谨/简洁/目标感，≤ 20 字）
      this.nudgeCandidates = [
        '请尽快完成分析并写入文件。',
        '请立即输出最终报告文件。',
        '请基于已有结果完成写入。'
      ];
      this.selectedNudgeIdx = 0;
      this.customNudgeMessage = '';
      this.showNudgeModal = true;
    },

    closeNudgeDialog() {
      this.showNudgeModal = false;
      this.nudgeCandidates = [];
      this.selectedNudgeIdx = null;
      this.customNudgeMessage = '';
    },

    selectNudgeCandidate(idx) {
      this.selectedNudgeIdx = idx;
      // 选择候选时清空自定义（互斥）
      this.customNudgeMessage = '';
    },

    async sendNudge() {
      if (!this.currentTask) return;
      // 优先级：自定义 > 选中候选
      let message = this.customNudgeMessage.trim();
      if (!message && this.selectedNudgeIdx != null) {
        message = this.nudgeCandidates[this.selectedNudgeIdx];
      }
      if (!message) {
        this._showToast('请选择或输入催促信息', 'error');
        return;
      }
      // 长度保护：不超过 50 字
      if (message.length > 50) {
        message = message.slice(0, 50);
      }
      this.nudgeSending = true;
      try {
        const res = await this.apiFetch(`/api/tasks/${this.currentTask.id}/nudge`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ message })
        });
        const data = await res.json();
        if (data.success) {
          this._showToast('催促消息已发送', 'success');
          this.closeNudgeDialog();
        } else {
          this._showToast('发送失败: ' + (data.error || '未知错误'), 'error');
        }
      } catch (e) {
        this._showToast('发送失败: ' + e.message, 'error');
      } finally {
        this.nudgeSending = false;
      }
    },

    // 状态标签样式
    statusClass(status) {
      const map = {
        pending: 'badge-pending',
        queued: 'badge-queued',
        analyzing: 'badge-analyzing',
        completed: 'badge-completed',
        failed: 'badge-failed'
      };
      return map[status] || 'badge-pending';
    },

    // 状态文字
    statusText(status, queuePosition) {
      const map = {
        pending: '待分析',
        queued: '排队中',
        analyzing: '分析中...',
        completed: '已完成',
        failed: '失败'
      };
      let text = map[status] || status;
      if (status === 'queued' && typeof queuePosition === 'number') {
        text += ` (第${queuePosition + 1}位)`;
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
      if (view === 'settings') this.loadSettingsAgents();
    },

    // 加载 Agent 列表
    async loadAgents() {
      try {
        const res = await this.apiFetch('/api/settings/agents');
        const data = await res.json();
        if (data.success) {
          this.agents = data.agents || [];
          const defaultAgent = this.agents.find(a => a.default) || this.agents[0];
          if (defaultAgent) this.selectedAgent = defaultAgent.id;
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
          alert('配置保存成功');
        } else {
          alert('保存失败: ' + data.error);
        }
      } catch (e) {
        alert('保存失败: ' + e.message);
      }
    },

    // 添加 Agent
    addNewAgent() {
      if (!this.newAgent.id || !this.newAgent.name || !this.newAgent.model) {
        alert('请填写 ID、名称和模型');
        return;
      }
      this.settingsAgents.push({ ...this.newAgent });
      this.newAgent = { id: '', name: '', model: '', thinking: 'high', timeout: 600, default: false };
      this.showAddForm = false;
    },

    // 删除 Agent
    removeAgent(index) {
      if (this.settingsAgents.length <= 1) {
        alert('至少保留一个 Agent');
        return;
      }
      this.settingsAgents.splice(index, 1);
    },

    // 设置默认 Agent
    setDefaultAgent(index) {
      this.settingsAgents.forEach((a, i) => a.default = (i === index));
    },

    // 向导导航方法
    getStepStatus(stepNum) {
      if (stepNum === 1) return this.originalFile ? 'completed' : (this.currentStep === 1 ? 'active' : 'pending');
      if (stepNum === 2) return this.faqFile ? 'completed' : (this.currentStep === 2 ? 'active' : 'pending');
      return 'pending';
    },

    canGoToStep(stepNum) {
      if (stepNum === 1) return true;
      if (stepNum === 2) return !!this.originalFile;
      return false;
    },

    goToStep(stepNum) {
      if (this.canGoToStep(stepNum)) this.currentStep = stepNum;
    },

    nextStep() {
      if (this.currentStep < this.totalSteps && this.canGoToStep(this.currentStep + 1)) this.currentStep++;
    },

    prevStep() {
      if (this.currentStep > 1) this.currentStep--;
    }
  }));
});
