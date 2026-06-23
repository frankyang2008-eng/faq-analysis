'use strict';

const EventEmitter = require('events');
const log = require('../utils/logger').createLogger('queueManager');

class QueueManager extends EventEmitter {
  constructor() {
    super();
    this.queue = [];
    this.running = new Map();
    this.MAX_CONCURRENT = 3;
    this.MAX_PER_AGENT = 1;
    this.MAX_QUEUE_PER_AGENT = 3;
    this._onEnqueue = null; // 持久化回调：server.js 注入
    // 重入守卫：tryDispatch 期间触发的 complete/fail 推迟，避免 running Map 在 emit 期间被同步改写
    this._dispatching = false;
    this._pendingSlotOps = [];
  }

  /**
   * 释放槽位操作的内部实现（complete/fail 共用）
   * 调度期间被调用时，推入 _pendingSlotOps 延迟到 emit 返回后执行
   */
  _releaseSlot(taskId, op) {
    if (this._dispatching) {
      this._pendingSlotOps.push({ taskId, op });
      return;
    }
    this._doReleaseSlot(taskId, op);
  }

  _doReleaseSlot(taskId, op) {
    const entry = this.running.get(taskId);
    if (!entry) {
      log.info(`[QueueManager] ${op}: task ${taskId} not found in running map`);
      return;
    }
    this.running.delete(taskId);
    log.info(`[QueueManager] Task ${taskId} ${op === 'complete' ? 'completed' : 'failed'}. Running: ${this.running.size}, Queued: ${this.queue.length}`);
    this.tryDispatch();
  }

  setPersistCallback(cb) {
    this._onEnqueue = cb;
  }

  /**
   * 入队：检查限制，成功返回 {success:true, position}，失败返回 {success:false, reason}
   */
  enqueue(taskId, agentId) {
    // 检查任务是否已在运行或排队
    if (this.running.has(taskId)) {
      return { success: false, reason: `Task ${taskId} is already running` };
    }
    if (this.queue.some(t => t.taskId === taskId)) {
      return { success: false, reason: `Task ${taskId} is already queued` };
    }

    // 计算该 agentId 的当前负载（running + queued）
    const agentLoad = this.getAgentLoad(agentId);
    if (agentLoad.total >= this.MAX_QUEUE_PER_AGENT) {
      return {
        success: false,
        reason: `Agent ${agentId} has reached max queue limit (${this.MAX_QUEUE_PER_AGENT}). Current load: running=${agentLoad.running}, queued=${agentLoad.queued}`
      };
    }

    const entry = { taskId, agentId, enqueuedAt: new Date().toISOString() };
    this.queue.push(entry);
    const position = this.queue.length - 1;

    // 持久化 queuedAt 到 meta（通过回调，避免循环依赖）
    if (typeof this._onEnqueue === 'function') {
      try { this._onEnqueue(taskId, entry.enqueuedAt); } catch (_) { /* 持久化失败不阻塞入队 */ }
    }

    log.info(`[QueueManager] Task ${taskId} enqueued for agent ${agentId} at position ${position}. Queue length: ${this.queue.length}`);
    return { success: true, position };
  }

  /**
   * 调度：检查空闲槽位，返回可执行的任务列表 [{taskId, agentId}]
   * 调用者负责对返回的任务执行 runAnalysis
   */
  tryDispatch() {
    const toDispatch = [];

    if (this.running.size >= this.MAX_CONCURRENT) {
      log.info(`[QueueManager] tryDispatch: running=${this.running.size}/${this.MAX_CONCURRENT}, no slots available`);
      return toDispatch;
    }

    // 重入守卫：调度期间 complete/fail 触发的二级 tryDispatch 会被推迟，
    // 避免 running Map 在 emit('dispatch') 监听器链中被同步改写
    this._dispatching = true;
    try {
      // 追踪本次调度中已分配的 agentId（防止同一 agent 在单次调度中被重复分配）
      const agentsBeingDispatched = new Set();

      // 收集当前 running 中的 agentId
      for (const entry of this.running.values()) {
        agentsBeingDispatched.add(entry.agentId);
      }

      const remainingSlots = this.MAX_CONCURRENT - this.running.size;
      const indicesToRemove = [];

      for (let i = 0; i < this.queue.length && toDispatch.length < remainingSlots; i++) {
        const task = this.queue[i];

        // 该 agentId 是否已有任务在 running 中或本次调度中
        if (agentsBeingDispatched.has(task.agentId)) {
          continue;
        }

        toDispatch.push({ taskId: task.taskId, agentId: task.agentId });
        agentsBeingDispatched.add(task.agentId);
        indicesToRemove.push(i);
      }

      // 从 queue 中移除已调度的任务（倒序删除避免索引偏移）
      for (let i = indicesToRemove.length - 1; i >= 0; i--) {
        this.queue.splice(indicesToRemove[i], 1);
      }

      if (toDispatch.length > 0) {
        log.info(`[QueueManager] tryDispatch: dispatching ${toDispatch.length} task(s): ${toDispatch.map(t => t.taskId).join(', ')}`);
        this.emit('dispatch', toDispatch);
      } else {
        log.info(`[QueueManager] tryDispatch: no tasks ready to dispatch. running=${this.running.size}, queued=${this.queue.length}`);
      }
    } finally {
      // 复位守卫；drain 调度期间累积的 complete/fail（同步循环，重查 running 保持 not-found 早退）
      this._dispatching = false;
      this._drainPendingSlotOps();
    }

    return toDispatch;
  }

  /**
   * 排空调度期间累积的 complete/fail 操作
   * drain 期间再置守卫，防止监听器链内嵌套触发造成二次延迟
   */
  _drainPendingSlotOps() {
    if (this._pendingSlotOps.length === 0) return;
    const ops = this._pendingSlotOps;
    this._pendingSlotOps = [];
    this._dispatching = true;
    try {
      for (const { taskId, op } of ops) {
        this._doReleaseSlot(taskId, op);
      }
    } finally {
      this._dispatching = false;
      // drain 期间若又累积了新的延迟操作，继续排空
      if (this._pendingSlotOps.length > 0) this._drainPendingSlotOps();
    }
  }

  /**
   * 标记任务开始执行（由调度器在实际调用 runAnalysis 前调用）
   */
  markRunning(taskId, agentId) {
    const entry = { taskId, agentId, startedAt: new Date().toISOString() };
    this.running.set(taskId, entry);
    log.info(`[QueueManager] Task ${taskId} (agent: ${agentId}) marked as running. Total running: ${this.running.size}`);
  }

  /**
   * 任务完成：从 running 移除，并触发调度
   * 若在 tryDispatch 调度期间被调用，自动推迟到 emit 返回后执行（重入守卫）
   */
  complete(taskId) {
    this._releaseSlot(taskId, 'complete');
  }

  /**
   * 任务失败：从 running 移除，并触发调度
   * 若在 tryDispatch 调度期间被调用，自动推迟到 emit 返回后执行（重入守卫）
   */
  fail(taskId) {
    this._releaseSlot(taskId, 'fail');
  }

  /**
   * 取消排队中的任务
   */
  cancel(taskId) {
    const index = this.queue.findIndex(t => t.taskId === taskId);
    if (index === -1) {
      log.info(`[QueueManager] cancel: task ${taskId} not found in queue`);
      return false;
    }
    this.queue.splice(index, 1);
    log.info(`[QueueManager] Task ${taskId} cancelled from queue. Queued: ${this.queue.length}`);
    return true;
  }

  /**
   * 查询队列状态
   */
  getQueueStatus() {
    const runningList = Array.from(this.running.values()).map(entry => ({ ...entry }));
    const queuedList = this.queue.map((entry, index) => ({ ...entry, position: index }));
    return {
      running: runningList,
      queued: queuedList,
      stats: {
        totalRunning: this.running.size,
        totalQueued: this.queue.length
      }
    };
  }

  /**
   * 查询任务在队列中的位置（0-based），不在队列返回 -1
   */
  getTaskPosition(taskId) {
    return this.queue.findIndex(t => t.taskId === taskId);
  }

  /**
   * 查询某个 agent 的负载
   */
  getAgentLoad(agentId) {
    let running = 0;
    for (const entry of this.running.values()) {
      if (entry.agentId === agentId) running++;
    }
    const queued = this.queue.filter(t => t.agentId === agentId).length;
    return { running, queued, total: running + queued };
  }

  /**
   * 检查任务是否在运行中
   */
  isRunning(taskId) {
    return this.running.has(taskId);
  }

  /**
   * 恢复：服务启动时调用，传入需要恢复的任务列表
   * @param {Array} queuedTasks  - [{taskId, agentId, enqueuedAt}] 待恢复到队列的任务
   * @param {Array} analyzingTasks - [{taskId, agentId, startedAt}] 需要标记为运行中的任务
   */
  restore(queuedTasks = [], analyzingTasks = []) {
    log.info(`[QueueManager] Restoring state: ${analyzingTasks.length} running, ${queuedTasks.length} queued`);

    // 恢复运行中的任务
    for (const task of analyzingTasks) {
      this.running.set(task.taskId, {
        taskId: task.taskId,
        agentId: task.agentId,
        startedAt: task.startedAt || new Date().toISOString()
      });
      log.info(`[QueueManager] Restored running task: ${task.taskId} (agent: ${task.agentId})`);
    }

    // 恢复排队中的任务
    for (const task of queuedTasks) {
      this.queue.push({
        taskId: task.taskId,
        agentId: task.agentId,
        enqueuedAt: task.enqueuedAt || new Date().toISOString()
      });
      log.info(`[QueueManager] Restored queued task: ${task.taskId} (agent: ${task.agentId})`);
    }

    log.info(`[QueueManager] Restore complete. Running: ${this.running.size}, Queued: ${this.queue.length}`);
  }
}

module.exports = new QueueManager();
