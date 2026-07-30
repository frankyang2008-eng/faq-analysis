'use strict';

const { execFile, spawn } = require('child_process');
const { promisify } = require('util');
const path = require('path');
const fs = require('fs');
const crypto = require('crypto');
const fileManager = require('./fileManager');
const configManager = require('./configManager');
const config = require('../utils/config');
const log = require('../utils/logger').createLogger('openclawRunner');
const queueManager = require('./queueManager');
const sqliteReader = require('./sqliteReader');
const sessionStore = require('./sessionStore');

const execFileAsync = promisify(execFile);

const LOG_PREFIX = '[OpenClawRunner]';

// runtime 终态轮询灰度开关：默认开启（可设为 'false' 显式关闭）
// 设计为旁路只读：只读 openclaw-agent.sqlite 的 runtime 事件，不影响 OpenClaw 行为
const ENABLE_TRAJECTORY_WATCHER = process.env.ENABLE_TRAJECTORY_WATCHER !== 'false';

// 子进程注册表：taskId → { child, sessionKey, agentId, startedAt }
// 用途：用户主动取消任务时定位并 SIGTERM 对应子进程
const _runningChildren = new Map();

/**
 * 统一封装：所有 openclaw CLI 调用
 * 设计目的：
 *   1. 统一 HOME 环境变量与 buffer 配置，避免散落
 *   2. 调用方无需关心超时与编码等细节
 *   3. 未来切换到 SDK / HTTP 客户端时只需改本函数
 *
 * 注意：本函数不包裹系统级 timeout 命令（runAnalysis 中 buildCommand
 *       可能会用 timeout 包裹，需要在调用方处理）
 *
 * @param {string[]} args - openclaw 子命令及参数
 * @param {object} [options] - execFile 额外选项
 * @returns {Promise<{stdout: string, stderr: string}>}
 */
function openclawExec(args, options = {}) {
  return execFileAsync('openclaw', args, {
    encoding: 'utf-8',
    timeout: options.timeout || 60000,
    maxBuffer: 50 * 1024 * 1024,  // 50MB（大 session 输出）
    ...options
  });
}

/**
 * 检测 agent 返回文本中是否包含完成信号
 * @param {string} text - Agent 返回的结果文本
 * @returns {boolean}
 */
function detectCompletionSignal(text) {
  if (!text) return false;
  const signals = [
    '已完成', '分析完成', '任务完成', '生成完成',
    '已生成', '输出完成', '报告已生成', '文档已生成',
    '所有子任务已完成', '合并完成',
    'completed', 'done', 'finished', 'generated'
  ];
  const lowerText = text.toLowerCase();
  return signals.some(s => lowerText.includes(s));
}

/**
 * 获取 agent 的输出目录路径（宿主机视角）
 * @param {string} taskId
 * @returns {string}
 */
function getOutputPath(taskId) {
  const hostDataDir = process.env.HOST_DATA_DIR;
  return hostDataDir
    ? path.join(hostDataDir, taskId, 'output')
    : path.resolve(fileManager.getTaskDir(taskId), 'output');
}

/**
 * 根据催促次数生成递达的催促消息
 * @param {number} nudgeCount - 当前催促次数（1-based）
 * @returns {string}
 */
function buildNudgeMessage(nudgeCount) {
  if (nudgeCount <= 1) {
    return '请检查当前分析进度，如果分析已完成，请确保所有输出文件（analysis-report.md、revised-faq.md、score-summary.json）已写入到指定输出目录。';
  } else if (nudgeCount <= 3) {
    return '注意：输出目录当前为空，没有任何 .md 文件。请立即将分析报告（analysis-report.md）和修订版 FAQ（revised-faq.md）写入输出目录。如果分析尚未完成，请报告当前进度。';
  } else {
    return '紧急：任务已运行很长时间，输出目录仍然为空。请立即基于已有的分析结果生成最终文档并写入输出目录。即使分析未全部完成，也请基于已有结果生成报告并写入文件。';
  }
}

/**
 * 向 agent session 发送催促消息（唤醒可能卡住的 agent）
 * @param {string} taskId - 任务 ID
 * @param {object} agentConfig - Agent 配置
 * @param {string} message - 催促消息内容
 */
async function nudgeAgent(taskId, agentConfig, message, sessionKey) {
  const args = [
    'agent',
    '--agent', agentConfig.id,
    '--session-key', sessionKey || `faq:${taskId}:${Date.now()}`,
    '--model', agentConfig.model,
    '--thinking', agentConfig.thinking || 'high',
    '--message', message,
    '--json',
    '--timeout', '120'
  ];
  try {
    log.info(`${LOG_PREFIX} 发送催促消息到 session faq:${taskId}`);
    await openclawExec(args, { timeout: 180000 }); // 3 分钟硬超时
    log.info(`${LOG_PREFIX} 催促消息已发送并返回`);
  } catch (e) {
    // 催促失败不影响主流程，仅记录
    log.info(`${LOG_PREFIX} 催促消息发送异常（非致命）: ${e.message?.slice(0, 200)}`);
  }
}

/**
 * 等待 output 目录生成文件（纯轮询，不自动催促）
 * @param {string} taskId - 任务 ID
 * @param {object} _agentConfig - 保留参数以兼容调用方，但不再使用
 * @param {number} maxWaitMs - 最大等待时间（毫秒）
 * @param {number} intervalMs - 轮询间隔（毫秒）
 * @returns {Promise<{hasOutput: boolean, files: string[]}>}
 */
async function waitForOutput(taskId, _agentConfig, maxWaitMs = 1800000, intervalMs = 15000) {
  const startWait = Date.now();

  while (Date.now() - startWait < maxWaitMs) {
    await new Promise(r => setTimeout(r, intervalMs));
    const check = await fileManager.checkOutput(taskId);
    if (check.complete) {
      log.info(`${LOG_PREFIX} 轮询检测到完整输出: ${check.files.join(', ')}`);
      return check;
    }
    if (check.hasOutput) {
      // 有部分产物但未完整：仍需继续等待，记录缺失项以便观测
      log.info(`${LOG_PREFIX} 已有部分产物 [${check.files.join(', ')}]，仍缺 [${check.missing.join(', ')}]，继续等待...`);
    }

    const elapsed = Math.round((Date.now() - startWait) / 1000);
    log.info(`${LOG_PREFIX} 等待输出文件... (${elapsed}s/${Math.round(maxWaitMs/1000)}s)`);
  }
  // 超时：返回最后一次检查结果（可能 hasOutput=true 但 complete=false）
  return await fileManager.checkOutput(taskId);
}

/**
 * waitForOutput 的 watcher 感知版本
 * 在轮询过程中，如果 watcher 报告失败终态，立刻返回（不再等满 maxWaitMs）
 */
async function waitForOutputWithWatcher(taskId, _agentConfig, maxWaitMs, intervalMs, getWatcherTerminal) {
  const startWait = Date.now();
  while (Date.now() - startWait < maxWaitMs) {
    await new Promise(r => setTimeout(r, intervalMs));
    const check = await fileManager.checkOutput(taskId);
    if (check.complete) {
      log.info(`${LOG_PREFIX} 轮询检测到完整输出: ${check.files.join(', ')}`);
      return check;
    }
    // 关键改进：每次轮询都检查 watcher 终态，命中失败立即返回
    const watcher = typeof getWatcherTerminal === 'function' ? getWatcherTerminal() : null;
    const earlyFail = checkWatcherShortCircuit(watcher);
    if (earlyFail) {
      log.warn(`${LOG_PREFIX} 任务 ${taskId}: 轮询过程中 watcher 报告失败 (${earlyFail.category})，提前返回`);
      // 返回 check，让主流程统一处理（fail + recordTerminal）
      return check;
    }
    if (check.hasOutput) {
      log.info(`${LOG_PREFIX} 已有部分产物 [${check.files.join(', ')}]，仍缺 [${check.missing.join(', ')}]，继续等待...`);
    }
    const elapsed = Math.round((Date.now() - startWait) / 1000);
    log.info(`${LOG_PREFIX} 等待输出文件... (${elapsed}s/${Math.round(maxWaitMs/1000)}s)`);
  }
  return await fileManager.checkOutput(taskId);
}

/**
 * 决定 watcher 终态是否应当短路主流程
 * 仅 error 类终态才短路；success/null 让主流程继续给文件落盘留时间
 * @returns {object|null} 短路返回 watcherTerminal，否则 null
 */
function checkWatcherShortCircuit(watcherTerminal) {
  if (!watcherTerminal) return null;
  const cat = watcherTerminal.category;
  if (!cat || cat === 'success') return null;
  // 失败类终态：length-truncated / aborted / timeout / non-deliverable / unknown-error / interrupted
  return watcherTerminal;
}

/**
 * 把 watcher 报告的终态写入 meta.json 的失败原因字段
 * 让前端 / 用户可以看到精确的失败分类
 */
async function recordTerminalToMeta(taskId, watcherTerminal, outputCheck) {
  if (!watcherTerminal) return;
  try {
    await fileManager.updateMeta(taskId, {
      failCategory: watcherTerminal.category,
      failReason: watcherTerminal.reason,
      terminalError: watcherTerminal.raw && watcherTerminal.raw.data ? watcherTerminal.raw.data.terminalError : null,
      partialOutputs: outputCheck && outputCheck.files ? outputCheck.files : [],
      missingOutputs: outputCheck && outputCheck.missing ? outputCheck.missing : []
    });
  } catch (e) {
    log.warn(`${LOG_PREFIX} 写入 watcher 终态到 meta 失败（已忽略）: ${e.message}`);
  }
}

/**
 * 清理 watcher 资源
 * @param {EventEmitter|null} watcherHandle
 * @param {*} watcherStartPoll - setInterval 句柄
 */
function cleanupWatcher(watcherHandle, watcherStartPoll) {
  try {
    if (watcherStartPoll) clearInterval(watcherStartPoll);
  } catch (_) {}
  try {
    if (watcherHandle && typeof watcherHandle.close === 'function') {
      watcherHandle.close('runner-finalize');
    }
  } catch (_) {}
}

/**
 * 用 spawn 启动 CLI 子进程，并把 child 实例注册到 _runningChildren
 * 这样 abortTask(taskId) 才能通过 SIGTERM 真正终止子进程（需求 #2）
 *
 * @returns {Promise<{stdout, stderr, userAborted}>}
 *   userAborted=true 时表示是用户通过 abortTask 触发的，不应作为错误处理
 */
function runCliAndRegister({ cmd, args, taskId, agentId, sessionKey }) {
  return new Promise((resolve, reject) => {
    let stdout = '';
    let stderr = '';
    const MAX_BUFFER = 50 * 1024 * 1024; // 50MB
    let bufferOverflow = false;

    const child = spawn(cmd, args, { encoding: 'utf-8' });
    _runningChildren.set(taskId, {
      child,
      sessionKey,
      agentId,
      startedAt: Date.now(),
      userAborted: false
    });

    child.stdout && child.stdout.on('data', (chunk) => {
      if (bufferOverflow) return;
      stdout += chunk.toString('utf-8');
      if (stdout.length > MAX_BUFFER) bufferOverflow = true;
    });
    child.stderr && child.stderr.on('data', (chunk) => {
      if (bufferOverflow) return;
      stderr += chunk.toString('utf-8');
      if (stderr.length > MAX_BUFFER) bufferOverflow = true;
    });

    child.on('error', (err) => {
      _runningChildren.delete(taskId);
      reject(err);
    });

    child.on('close', (code, signal) => {
      const entry = _runningChildren.get(taskId);
      const wasUserAborted = entry && entry.userAborted;
      _runningChildren.delete(taskId);
      if (wasUserAborted) {
        // 用户主动取消：返回 userAborted 标志，runAnalysis 不当错误处理
        resolve({ stdout, stderr, userAborted: true });
        return;
      }
      if (code === 0) {
        resolve({ stdout, stderr, userAborted: false });
      } else {
        const err = new Error(`CLI exited with code ${code} signal ${signal}`);
        err.status = code;
        err.signal = signal;
        err.killed = !!signal;
        err.stdout = stdout;
        err.stderr = stderr;
        reject(err);
      }
    });
  });
}

/**
 * 用户主动取消任务（需求 #2）
 * 真正向 OpenClaw CLI 子进程发 SIGTERM；上层 abort 路由调用此函数
 *
 * @param {string} taskId
 * @returns {{aborted: boolean, reason: string}}
 *   aborted=true: 找到子进程并已发送 SIGTERM
 *   aborted=false: 没找到子进程（可能已结束或 abort 接口被多次点击）
 */
function abortTask(taskId) {
  const entry = _runningChildren.get(taskId);
  if (!entry) {
    // 进程已不存在（任务已结束或重复点击）—— 是常见无害场景
    return { aborted: false, reason: '未找到运行中的子进程（可能已结束）', killOk: true };
  }
  try {
    entry.userAborted = true;
    entry.child.kill('SIGTERM');
    log.info(`${LOG_PREFIX} 任务 ${taskId}: 已发送 SIGTERM 到子进程 PID=${entry.child.pid}`);
    // 5 秒后若仍未退出，发 SIGKILL
    setTimeout(() => {
      if (_runningChildren.has(taskId)) {
        try {
          entry.child.kill('SIGKILL');
          log.warn(`${LOG_PREFIX} 任务 ${taskId}: SIGTERM 后 5s 仍存活，已发送 SIGKILL`);
        } catch (_) {}
      }
    }, 5000);
    return { aborted: true, reason: 'SIGTERM 已发送', killOk: true };
  } catch (e) {
    // P1 修复：精准区分 kill 失败原因
    // ESRCH = 进程已不存在（无害）；其它（EPERM 等）= 真实失败，可能孤儿进程
    const isHarmless = e.code === 'ESRCH';
    log[isHarmless ? 'info' : 'error'](
      `${LOG_PREFIX} 任务 ${taskId}: kill 失败 (code=${e.code}): ${e.message}` +
        (isHarmless ? '（进程已不存在，无害）' : '（可能孤儿进程，需排查）')
    );
    return {
      aborted: false,
      reason: `kill 失败: ${e.message}`,
      killOk: isHarmless,
      errorCode: e.code || null
    };
  }
}

/**
 * 暴露给路由：查询当前正在运行的任务列表（调试 + 健康检查用）
 */
function listRunningTasks() {
  const out = [];
  for (const [taskId, entry] of _runningChildren.entries()) {
    out.push({
      taskId,
      sessionKey: entry.sessionKey,
      agentId: entry.agentId,
      pid: entry.child.pid,
      startedAt: new Date(entry.startedAt).toISOString(),
      elapsedSec: Math.round((Date.now() - entry.startedAt) / 1000)
    });
  }
  return out;
}

/**
 * 检测系统是否有 timeout 命令可用（macOS 开发环境可能没有）
 */
let _hasTimeout = null;
function hasTimeoutCommand() {
  if (_hasTimeout !== null) return _hasTimeout;
  try {
    require('child_process').execFileSync('which', ['timeout'], { stdio: 'pipe' });
    _hasTimeout = true;
  } catch {
    _hasTimeout = false;
  }
  return _hasTimeout;
}

/**
 * 构造 CLI 命令及参数
 * @param {string} taskId - 任务 ID
 * @param {object} agentConfig - Agent 配置对象
 * @returns {{ cmd: string, args: string[] }}
 */
function buildCommand(taskId, agentConfig, sessionKey) {
  // 如果设置了 HOST_DATA_DIR，使用宿主机路径（Docker 场景下 Gateway 使用宿主机文件系统）
  const hostDataDir = process.env.HOST_DATA_DIR;
  const taskDir = hostDataDir
    ? path.join(hostDataDir, taskId)
    : path.resolve(fileManager.getTaskDir(taskId));

  // 安全校验：确保 taskDir 在允许的 dataDir 内，防止路径遍历攻击
  const resolvedTaskDir = path.resolve(taskDir);
  const resolvedDataDir = path.resolve(hostDataDir || config.dataDir || '/data/tasks');
  if (!resolvedTaskDir.startsWith(resolvedDataDir + path.sep)) {
    throw new Error('Invalid task directory: outside allowed path');
  }

  const skillName = configManager.getSkillName();
  const message = `/skill ${skillName} --task-dir ${taskDir}\n\n重要提醒：请严格基于 original.md 内容进行分析，禁止使用外部知识，禁止委派子任务，所有三个输出文件（revised-faq.md、analysis-report.md、score-summary.json）都必须生成。`;

  const openclawArgs = [
    'agent',
    '--agent', agentConfig.id,
    '--session-key', sessionKey,
    '--model', agentConfig.model,
    '--thinking', agentConfig.thinking || 'high',
    '--message', message,
    '--json',
    '--timeout', String(agentConfig.timeout || 600)
  ];

  // 需求 #5：移除外层 timeout 命令包裹（之前会强制 SIGTERM/SIGKILL 并标 status=failed）
  // 现在只依赖 OpenClaw CLI 自己的 --timeout 参数（agent 会在超时时优雅返回 status=error）
  // 用户主动取消改由 abortTask() 通过 _runningChildren 注册表 SIGTERM
  return { cmd: 'openclaw', args: openclawArgs };
}

/**
 * 从 resultText 中解析输出路径标记
 * @param {string} text - Agent 返回的结果文本
 * @returns {{ reportPath: string|null, summaryPath: string|null }}
 */
function parseOutputPaths(text) {
  const reportMatch = text.match(/report_path=(.+)/);
  const summaryMatch = text.match(/summary_path=(.+)/);
  return {
    reportPath: reportMatch ? reportMatch[1].trim() : null,
    summaryPath: summaryMatch ? summaryMatch[1].trim() : null
  };
}

/**
 * 从 CLI stdout 中提取结果文本
 * @param {object} json - 解析后的 JSON 对象
 * @returns {string}
 */
function extractResultText(json) {
  return (
    json.result?.finalAssistantVisibleText
    ?? json.result?.payloads?.map(p => p.text).filter(Boolean).join('\n\n')
    ?? ''
  );
}

/**
 * 解析 agent 配置：优先用指定 agentId，否则用默认 agent
 * @param {string} [agentId] - 可选 Agent ID
 * @returns {object} agentConfig
 * @throws {Error} agent 不存在或无可用配置时抛出
 */
function _resolveAgentConfig(agentId) {
  let agentConfig;
  if (agentId) {
    agentConfig = configManager.getAgent(agentId);
    if (!agentConfig) {
      throw new Error(`Agent "${agentId}" 不存在`);
    }
  } else {
    agentConfig = configManager.getDefaultAgent();
    if (!agentConfig) {
      throw new Error('没有可用的 Agent 配置');
    }
  }
  return agentConfig;
}

/**
 * 初始化分析任务：生成全局唯一 sessionKey，更新 meta 为 analyzing
 * @param {string} taskId
 * @param {object} agentConfig
 * @returns {string} sessionKey
 */
async function _initAnalysis(taskId, agentConfig) {
  // 生成全局唯一 session key（需求 #3：每次执行必然新起 OpenClaw 会话，避免复用旧上下文）
  // OpenClaw 没有 --new-session 这种 flag，会话语义完全由 --session-key 取值决定：
  //   传入新 key → Gateway 新建 session；传入旧 key → resume
  // Date.now() 在毫秒级冲突场景（批量重试同 taskId）下可能不够唯一，加 UUID 兜底
  const sessionKey = `faq:${taskId}:${Date.now()}-${crypto.randomUUID().slice(0, 8)}`;

  // 更新状态为 analyzing（清除旧的失败原因）
  await fileManager.updateMeta(taskId, {
    status: 'analyzing',
    triggeredAt: new Date().toISOString(),
    agentId: agentConfig.id,
    model: agentConfig.model,
    sessionKey: sessionKey,
    failReason: null,
    failCategory: null,
    terminalError: null
  });

  log.info(`${LOG_PREFIX} 开始分析任务 ${taskId}，使用 Agent: ${agentConfig.id} (${agentConfig.model})`);
  return sessionKey;
}

/**
 * 只读读取 session_entries.status（M7 空退出三态消歧；null → 视为运行中）
 * @param {string} dbPath
 * @param {string} fullSessionKey - agent:<agentId>:<shortKey>
 * @returns {Promise<string|null>}
 */
async function _readEntryStatus(dbPath, fullSessionKey) {
  // beta.5 移除 session_entries，状态迁至 session_nodes.status；按新→旧尝试，表缺失时跳过
  const candidates = [
    'SELECT status FROM session_nodes WHERE session_key = ? LIMIT 1',
    'SELECT status FROM session_entries WHERE session_key = ? LIMIT 1'
  ];
  for (const sql of candidates) {
    try {
      const rows = await sqliteReader.queryReadOnly(dbPath, sql, [fullSessionKey]);
      if (rows && rows[0]) return rows[0].status;
    } catch (_) { /* no such table 等 schema 差异：尝试下一候选 */ }
  }
  return null;
}

/**
 * runtime 终态轮询的单次 tick（纯逻辑，便于单测）
 * 惰性解析 session_id：库未生成 / 暂不可解析时原样返回，等待下一 tick 重试；
 * 一旦解析成功即委托 sessionStore.pollRuntimeOnce 拉取增量事件并判定终态。
 *
 * @param {object} p
 * @param {string} p.fullSessionKey - agent:<agentId>:<shortKey>
 * @param {string|null} p.sessionId - 已解析的 session_id（首个 tick 为 null）
 * @param {object|null} p.cursor - 上次 seq 游标
 * @param {object} p.deps - 注入依赖：dbExists / resolveSessionId / readRuntimeEvents / readEntryStatus
 * @returns {Promise<{sessionId:string|null, cursor:object|null, terminal:object|null, done:boolean}>}
 */
async function _runtimeTerminalTick({ fullSessionKey, sessionId, cursor, deps }) {
  const { dbExists, resolveSessionId, readRuntimeEvents, readEntryStatus } = deps;

  if (!sessionId) {
    if (!dbExists()) return { sessionId: null, cursor, terminal: null, done: false };
    sessionId = await resolveSessionId(fullSessionKey);
    if (!sessionId) return { sessionId: null, cursor, terminal: null, done: false };
  }

  const result = await sessionStore.pollRuntimeOnce({
    cursor,
    readEvents: (c) => readRuntimeEvents(sessionId, c),
    getStatus: () => readEntryStatus(fullSessionKey)
  });
  return { sessionId, cursor: result.cursor, terminal: result.terminal, done: result.done };
}

/**
 * 启动 runtime 终态轮询（beta.2：会话不再落 trajectory.jsonl，改读 openclaw-agent.sqlite）
 * 旁路只读，任何错误都不抛出，主流程仍走 fileManager 文件轮询。
 * 命中终态后写入 state.watcherTerminal 供主流程短路 / 快照，并停止轮询。
 * @param {string} taskId
 * @param {string} agentId
 * @param {string} sessionKey - FAQ 侧短 key（形如 faq:taskId:ts）
 * @param {object} state - 共享状态对象，写入 watcherTerminal
 * @returns {object|null} setInterval 句柄（供 cleanupWatcher 清理）
 */
function _startWatcherPolling(taskId, agentId, sessionKey, state) {
  if (!ENABLE_TRAJECTORY_WATCHER) return null;

  const dbPath = sessionStore.resolveDbPath(agentId);
  const fullSessionKey = `agent:${agentId}:${sessionKey}`;
  const deps = {
    dbExists: () => fs.existsSync(dbPath),
    resolveSessionId: (fsk) => sessionStore.resolveSessionId(fsk, {
      query: (sql, params) => sqliteReader.queryReadOnly(dbPath, sql, params)
    }),
    readRuntimeEvents: (sid, c) => sqliteReader.readRuntimeEvents(dbPath, sid, c),
    readEntryStatus: (fsk) => _readEntryStatus(dbPath, fsk)
  };

  const pollIntervalMs = 2500;
  let sessionId = null;
  let cursor = null;
  let inflight = false; // 防止上一 tick 未完成又重入（SQLite 读可能偶发变慢）

  const watcherStartPoll = setInterval(async () => {
    if (inflight) return;
    inflight = true;
    try {
      const r = await _runtimeTerminalTick({ fullSessionKey, sessionId, cursor, deps });
      sessionId = r.sessionId;
      cursor = r.cursor;
      if (r.done && r.terminal) {
        // 缓存终态供主流程使用；不立刻 fail/complete，让主流程统一收口
        state.watcherTerminal = r.terminal;
        log.info(`${LOG_PREFIX} 任务 ${taskId}: runtime 检测到终态 category=${r.terminal.category} reason="${r.terminal.reason}"`);
        clearInterval(watcherStartPoll);
        state.watcherStartPoll = null;
      }
    } catch (e) {
      log.warn(`${LOG_PREFIX} 任务 ${taskId}: runtime 轮询失败（已忽略，回退文件轮询）: ${e.message?.slice(0, 200)}`);
    } finally {
      inflight = false;
    }
  }, pollIntervalMs);
  return watcherStartPoll;
}

/**
 * 执行 CLI 子进程并处理 userAborted / 执行错误
 * @param {object} params - { cmd, args, taskId, agentId, sessionKey, state }
 * @returns {Promise<{stdout: string, stderr: string}|null>} 成功返回 {stdout, stderr}，已短路处理返回 null
 */
async function _executeCli({ cmd, args, taskId, agentId, sessionKey, state }) {
  let stdout, stderr;
  try {
    const cliResult = await runCliAndRegister({ cmd, args, taskId, agentId, sessionKey });
    stdout = cliResult.stdout;
    stderr = cliResult.stderr;
    // userAborted 短路：用户主动取消时，直接释放槽位（meta 已被 abort 路由改为 aborted）
    if (cliResult.userAborted) {
      log.info(`${LOG_PREFIX} 任务 ${taskId}: 用户主动取消，跳过后续处理`);
      cleanupWatcher(state.watcherHandle, state.watcherStartPoll);
      queueManager.fail(taskId);
      return null;
    }
  } catch (execErr) {
    const exitCode = execErr.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER'
      ? -1
      : (execErr.killed ? 137 : (execErr.status ?? execErr.code ?? -1));

    // 需求 #5：移除自动超时/失败的 status 修改，仅写 failReason / failCategory，保持 status=analyzing
    let failReason;
    let failCategory;
    if (exitCode === 124) {
      failReason = 'OpenClaw 进程系统级 SIGTERM 退出（CLI 包装超时），由用户决定是否放弃';
      failCategory = 'cli-timeout-term';
    } else if (exitCode === 137) {
      failReason = 'OpenClaw 进程系统级 SIGKILL 退出（CLI 包装超时），由用户决定是否放弃';
      failCategory = 'cli-timeout-kill';
    } else {
      const errMsg = (execErr.stderr || execErr.message || '').trim();
      failReason = errMsg
        ? `Agent 执行失败 (exit ${exitCode}): ${errMsg.slice(0, 200)}`
        : `分析执行失败 (exit ${exitCode})`;
      failCategory = 'cli-error';
    }
    log.warn(`${LOG_PREFIX} 任务 ${taskId}: ${failReason}（保持 analyzing，等待用户决策）`);
    // updateMeta 可能因磁盘满/权限等抛异常，不应阻塞后续资源清理和槽位释放
    try {
      await fileManager.updateMeta(taskId, {
        failReason,
        failCategory,
        cliExitCode: exitCode,
        cliStderr: (execErr.stderr || '').slice(0, 2000),
        // P1 修复：明确告诉前端 CLI 已退出，前端可显示"已中断，可重试"按钮
        // 而不是让用户面对"永远转圈"的灰色态
        runtimeFailed: true,
        runtimeExitedAt: new Date().toISOString()
      });
    } catch (metaErr) {
      log.warn(`${LOG_PREFIX} 任务 ${taskId}: updateMeta 失败（不影响资源清理）: ${metaErr.message}`);
    }
    cleanupWatcher(state.watcherHandle, state.watcherStartPoll);
    queueManager.fail(taskId);
    return null;
  }
  return { stdout, stderr };
}

/**
 * 解析 CLI stdout JSON 并校验 agent 返回状态，提取结果文本
 * @param {string} stdout
 * @param {string} taskId
 * @param {object} state - 共享状态（用于 cleanupWatcher）
 * @returns {Promise<{resultText: string, outputPaths: object}|null>} 成功返回结果，已短路处理返回 null
 */
async function _handleCliResult(stdout, taskId, state) {
  // 解析 JSON stdout
  let json;
  try {
    json = JSON.parse(stdout);
  } catch (parseErr) {
    // 需求 #5：JSON 解析失败不再自动 status='failed'，仅写诊断字段，由用户决策
    const reason = 'CLI 输出 JSON 解析失败（OpenClaw 异常退出或返回非 JSON 内容），由用户决定是否放弃';
    log.warn(`${LOG_PREFIX} ${reason}，任务 ${taskId}: ${parseErr.message}`);
    log.warn(`${LOG_PREFIX} stdout 前500字符: ${(stdout || '').slice(0, 500)}`);
    try {
      await fileManager.updateMeta(taskId, {
        failReason: reason,
        failCategory: 'cli-parse-error',
        cliRawStdout: (stdout || '').slice(0, 2000)
      });
    } catch (metaErr) {
      log.warn(`${LOG_PREFIX} 任务 ${taskId}: updateMeta 失败（不影响资源清理）: ${metaErr.message}`);
    }
    cleanupWatcher(state.watcherHandle, state.watcherStartPoll);
    queueManager.fail(taskId);
    return null;
  }

  // 检查 Agent 返回状态
  if (json.status !== 'ok') {
    // 需求 #5：Agent 返回 status≠ok 不再自动 status='failed'
    log.warn(`${LOG_PREFIX} Agent 返回非 ok 状态，任务 ${taskId}: ${json.error || JSON.stringify(json.status)}（保持 analyzing，等待用户决策）`);
    const failReason = json.error
      ? `Agent 返回错误: ${String(json.error).slice(0, 300)}（由用户决定是否放弃）`
      : `Agent 返回异常状态: ${JSON.stringify(json.status)}（由用户决定是否放弃）`;
    try {
      await fileManager.updateMeta(taskId, {
        failReason,
        failCategory: 'agent-error-status',
        agentReturnStatus: json.status
      });
    } catch (metaErr) {
      log.warn(`${LOG_PREFIX} 任务 ${taskId}: updateMeta 失败（不影响资源清理）: ${metaErr.message}`);
    }
    cleanupWatcher(state.watcherHandle, state.watcherStartPoll);
    queueManager.fail(taskId);
    return null;
  }

  // 提取结果文本
  const resultText = extractResultText(json);
  log.info(`${LOG_PREFIX} Agent 返回文本长度: ${resultText.length}`);

  // 解析输出路径
  const outputPaths = parseOutputPaths(resultText);
  if (outputPaths.reportPath || outputPaths.summaryPath) {
    log.info(`${LOG_PREFIX} 解析到输出路径: report=${outputPaths.reportPath}, summary=${outputPaths.summaryPath}`);
  }

  return { resultText, outputPaths };
}

/**
 * 轮询等待输出产物完整，含 watcher 短路逻辑
 * @param {string} taskId
 * @param {object} agentConfig
 * @param {object} state - 共享状态（watcherTerminal / watcherHandle / watcherStartPoll）
 * @returns {Promise<object|null>} outputCheck（含 complete/files/missing），已短路处理返回 null
 */
async function _waitForAndVerifyOutput(taskId, agentConfig, state) {
  let outputCheck = await fileManager.checkOutput(taskId);

  if (outputCheck.complete) return outputCheck;

  // CLI 可能在 agent 完成文件写入前就返回了；或 agent 只写了部分文件
  // 仅做纯轮询等待，不催促（用户可手动点击"催促 Agent"按钮）
  const agentTimeout = (agentConfig.timeout || 600);
  const maxPollMs = Math.max(agentTimeout * 3, 1800) * 1000; // 至少等待 agent timeout 的 3 倍，最少 30 分钟
  const missingHint = outputCheck.missing && outputCheck.missing.length > 0
    ? `缺 [${outputCheck.missing.join(', ')}]`
    : '无任何产物';
  log.info(`${LOG_PREFIX} 任务 ${taskId}: CLI 已返回但产物不完整（${missingHint}），开始轮询等待 (最长 ${Math.round(maxPollMs/1000)}s)...`);

  // watcher 短路：如果 trajectory 已经报告终态错误，立刻失败，不再轮询等待
  const earlyFail = checkWatcherShortCircuit(state.watcherTerminal);
  if (earlyFail) {
    log.warn(`${LOG_PREFIX} 任务 ${taskId}: trajectory watcher 报告失败 (${earlyFail.category})，提前结束等待`);
    await recordTerminalToMeta(taskId, earlyFail, outputCheck);
    cleanupWatcher(state.watcherHandle, state.watcherStartPoll);
    queueManager.fail(taskId);
    return null;
  }

  outputCheck = await waitForOutputWithWatcher(
    taskId, agentConfig, maxPollMs, 15000,
    () => state.watcherTerminal // 让 waitForOutput 持续看 watcher 终态
  );

  if (!outputCheck.complete) {
    // 注意：取消原"超时自动标 failed"逻辑
    // 任务最终状态完全由用户决策：系统不擅自终止或标记失败
    // 释放并发槽位，但保持任务状态为 analyzing（前端可见），由用户决定放弃或继续
    const timeoutMissingHint = outputCheck.missing && outputCheck.missing.length > 0
      ? `仍缺 [${outputCheck.missing.join(', ')}]`
      : '完全无产物';
    log.warn(`${LOG_PREFIX} 任务 ${taskId}：轮询等待超时（${Math.round(maxPollMs/1000)}s）${timeoutMissingHint}，保持 analyzing 状态等待用户决策`);
    // 即使超时也尝试把 watcher 收集到的失败原因写入 meta，便于前端展示
    if (state.watcherTerminal && state.watcherTerminal.category && state.watcherTerminal.category !== 'success') {
      await recordTerminalToMeta(taskId, state.watcherTerminal, outputCheck);
    }
    cleanupWatcher(state.watcherHandle, state.watcherStartPoll);
    queueManager.fail(taskId);
    return null;
  }

  return outputCheck;
}

/**
 * 主方法：执行分析任务
 * 调用后立即返回，后台异步执行 CLI 并更新任务状态
 * 编排方法：按阶段调用子方法，各阶段职责单一
 * @param {string} taskId - 任务 ID
 * @param {string} [agentId] - Agent ID（可选，默认使用 default agent）
 */
async function runAnalysis(taskId, agentId) {
  const startTime = Date.now();
  // 共享状态：各阶段子方法通过此对象传递 watcher 句柄和终态
  const state = { watcherHandle: null, watcherStartPoll: null, watcherTerminal: null };

  try {
    // 阶段1：获取 agent 配置
    const agentConfig = _resolveAgentConfig(agentId);

    // 阶段2：初始化分析任务（生成 sessionKey + 更新 meta）
    const sessionKey = await _initAnalysis(taskId, agentConfig);

    // 阶段4：构造命令
    const { cmd, args } = buildCommand(taskId, agentConfig, sessionKey);
    log.info(`${LOG_PREFIX} 执行命令: ${cmd} ${args.join(' ')}`);

    // 阶段5：启动 trajectory watcher 轮询
    state.watcherStartPoll = _startWatcherPolling(taskId, agentConfig.id, sessionKey, state);

    // 阶段6：执行 CLI（用 spawn 而非 execFile，便于注册子进程实例供 abortTask 使用）
    const cliResult = await _executeCli({ cmd, args, taskId, agentId, sessionKey, state });
    if (!cliResult) return; // 已短路处理（userAborted / 执行错误）

    // 阶段7：解析 CLI 结果（JSON 解析 + 状态校验 + 提取结果文本）
    const handled = await _handleCliResult(cliResult.stdout, taskId, state);
    if (!handled) return; // 已短路处理（JSON 解析失败 / agent 错误状态）

    // 阶段8：轮询等待输出产物完整（含 watcher 短路）
    const outputCheck = await _waitForAndVerifyOutput(taskId, agentConfig, state);
    if (!outputCheck) return; // 已短路处理（watcher 短路 / 轮询超时）

    // 阶段9：成功完成（复用 decideTerminalState 判定，与 catch 路径同一判定逻辑）
    cleanupWatcher(state.watcherHandle, state.watcherStartPoll);
    const duration = Math.round((Date.now() - startTime) / 1000);
    // 防御编码：outputCheck 理论上总是 {files, missing, ...}，但极端竞态下可能为 undefined
    const safeFiles = (outputCheck && Array.isArray(outputCheck.files)) ? outputCheck.files : [];
    log.info(`${LOG_PREFIX} 任务 ${taskId} 分析完成，耗时 ${duration}s，输出文件: ${safeFiles.join(', ') || '(检查产物目录)'}`);
    const decision = decideTerminalState(outputCheck, { completedAt: new Date().toISOString(), duration });
    await fileManager.updateMeta(taskId, decision.patch);
    if (decision.releaseSlot === 'complete') queueManager.complete(taskId);
    else queueManager.fail(taskId);

  } catch (err) {
    // 兜底：所有未预期的异常都不应抛出到调用者
    // 注意：catch 路径需特别小心 — 如果产物已经齐全，应当尊重业务事实标 completed
    // 而不是因为代码 bug（如 outputCheck.files 临时为 undefined）就把成功任务误判为 failed
    log.error(`${LOG_PREFIX} 未预期错误，任务 ${taskId}:`, err);
    log.error(`${LOG_PREFIX} 错误堆栈: ${err && err.stack ? err.stack : '(no stack)'}`);

    // 安全网：catch 触发时再做一次产物校验，齐全则标 completed 而非 failed（复用 decideTerminalState）
    const duration = Math.round((Date.now() - startTime) / 1000);
    try {
      const finalCheck = await fileManager.checkOutput(taskId);
      const decision = decideTerminalState(finalCheck, {
        completedAt: new Date().toISOString(),
        duration,
        failReason: '系统内部异常，请重试或联系管理员',
        failCategory: 'internal-error'
      });
      if (decision.terminal === 'completed') {
        log.warn(`${LOG_PREFIX} 任务 ${taskId}: catch 路径检测到产物齐全，按 completed 处理（业务优先于代码异常）`);
      }
      await fileManager.updateMeta(taskId, decision.patch);
      cleanupWatcher(state.watcherHandle, state.watcherStartPoll);
      if (decision.releaseSlot === 'complete') queueManager.complete(taskId);
      else queueManager.fail(taskId);
      return;
    } catch (e) {
      log.warn(`${LOG_PREFIX} catch 路径产物校验失败（已忽略）: ${e.message}`);
    }

    // 需求 #5：兜底异常也不自动标 failed，保持 analyzing 由用户决策
    await fileManager.updateMeta(taskId, {
      failReason: '系统内部异常，请重试或联系管理员',
      failCategory: 'internal-error',
      completedAt: new Date().toISOString(),
      duration
    });
    cleanupWatcher(state.watcherHandle, state.watcherStartPoll);
    queueManager.fail(taskId);
  }
}

/**
 * 终态判定纯函数：根据产物校验结果决定任务应标 completed 还是保持 analyzing
 * 抽取自 runAnalysis 正常路径与 catch 路径，消除两处「产物回查→completed」判定的漂移
 *
 * 不变量（需求 #5 no auto-fail）：永远不返回 status='failed'。
 *   - 产物齐全 → completed，释放槽位用 complete
 *   - 产物不齐 → 保持 analyzing，仅写诊断字段，释放槽位用 fail（用户决策放弃/重试）
 *
 * @param {object|null} outputCheck - fileManager.checkOutput() 的返回，可能 undefined（防御）
 * @param {object} ctx - { completedAt, duration, failReason, failCategory }
 * @returns {{terminal:'completed'|'analyzing', patch:object, releaseSlot:'complete'|'fail'}}
 */
function decideTerminalState(outputCheck, ctx = {}) {
  const { completedAt, duration, failReason, failCategory } = ctx;
  if (outputCheck && outputCheck.complete) {
    return {
      terminal: 'completed',
      patch: { status: 'completed', completedAt, duration, failReason: null },
      releaseSlot: 'complete'
    };
  }
  // 产物不齐：保持 analyzing，绝不写 status='failed'
  return {
    terminal: 'analyzing',
    patch: { failReason, failCategory, completedAt, duration },
    releaseSlot: 'fail'
  };
}

/**
 * P1 修复：runAnalysis 顶层兜底包装
 * 防止 fire-and-forget 调用泄漏 unhandledRejection 触发 process.exit(1)
 *
 * 三层兜底：
 * 1. runAnalysis 内部已有 try/catch（业务正常路径）
 * 2. 此处对 runAnalysis 整体加 .catch（防内部 catch 路径再抛）
 * 3. 兜底 updateMeta 也失败时，捕获并仅 log，绝不外抛
 *
 * @param {string} taskId
 * @param {string} agentId
 * @returns {Promise<void>} 永远 resolve，绝不 reject
 */
function safeRunAnalysis(taskId, agentId) {
  return runAnalysis(taskId, agentId).catch(async (err) => {
    log.error(
      { taskId, agentId, errMsg: err && err.message, stack: err && err.stack },
      `${LOG_PREFIX} safeRunAnalysis: 顶层异常已捕获，避免 unhandledRejection 导致进程退出`
    );
    // 尝试把任务标记为 failed，让前端能识别（不再永久 analyzing）
    try {
      await fileManager.updateMeta(taskId, {
        runtimeFailed: true,
        runtimeFailedAt: new Date().toISOString(),
        failCategory: 'system-fatal',
        failReason: 'runAnalysis 顶层异常: ' + ((err && err.message) || 'unknown')
      });
    } catch (metaErr) {
      // meta 更新也失败时，仅 log，不再外抛（避免 unhandled rejection 链）
      log.error(
        { taskId, metaErr: metaErr && metaErr.message },
        `${LOG_PREFIX} safeRunAnalysis: 兜底 updateMeta 也失败，但已抑制`
      );
    }
    // 释放队列槽位（即使更新 meta 失败也要做）
    try { queueManager.fail(taskId); } catch (_) { /* ignore */ }
  });
}

// 监听队列调度事件，自动执行分析任务
queueManager.on('dispatch', (tasks) => {
  for (const { taskId, agentId } of tasks) {
    queueManager.markRunning(taskId, agentId);
    // P1 修复：使用 safeRunAnalysis 替代裸 runAnalysis，避免 unhandledRejection
    safeRunAnalysis(taskId, agentId);
  }
});

module.exports = {
  runAnalysis,
  buildCommand,
  nudgeAgent,
  openclawExec,
  abortTask,
  listRunningTasks,
  detectCompletionSignal,
  getOutputPath,
  buildNudgeMessage,
  parseOutputPaths,
  extractResultText,
  checkWatcherShortCircuit,
  cleanupWatcher,
  recordTerminalToMeta,
  hasTimeoutCommand,
  waitForOutput,
  waitForOutputWithWatcher,
  safeRunAnalysis,
  decideTerminalState,
  _runtimeTerminalTick
};
