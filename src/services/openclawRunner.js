'use strict';

const { execFile } = require('child_process');
const { promisify } = require('util');
const path = require('path');
const fs = require('fs');
const fileManager = require('./fileManager');
const configManager = require('./configManager');
const config = require('../utils/config');
const queueManager = require('./queueManager');
const trajectoryWatcher = require('./trajectoryWatcher');

const execFileAsync = promisify(execFile);

const LOG_PREFIX = '[OpenClawRunner]';

// trajectory watcher 灰度开关：默认开启（可设为 'false' 显式关闭）
// 设计为旁路只读：watcher 只读 trajectory.jsonl，不影响 OpenClaw 行为
const ENABLE_TRAJECTORY_WATCHER = process.env.ENABLE_TRAJECTORY_WATCHER !== 'false';

// trajectory 目录路径（由环境变量定制，默认遵循 OpenClaw 约定）
// 容器内默认: /home/node/.openclaw/agents/<agentId>/sessions/
const TRAJECTORY_BASE_DIR = process.env.OPENCLAW_AGENTS_DIR
  || (process.env.HOME ? path.join(process.env.HOME, '.openclaw', 'agents') : '/home/node/.openclaw/agents');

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
    console.log(`${LOG_PREFIX} 发送催促消息到 session faq:${taskId}`);
    await openclawExec(args, { timeout: 180000 }); // 3 分钟硬超时
    console.log(`${LOG_PREFIX} 催促消息已发送并返回`);
  } catch (e) {
    // 催促失败不影响主流程，仅记录
    console.log(`${LOG_PREFIX} 催促消息发送异常（非致命）: ${e.message?.slice(0, 200)}`);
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
    const check = fileManager.checkOutput(taskId);
    if (check.complete) {
      console.log(`${LOG_PREFIX} 轮询检测到完整输出: ${check.files.join(', ')}`);
      return check;
    }
    if (check.hasOutput) {
      // 有部分产物但未完整：仍需继续等待，记录缺失项以便观测
      console.log(`${LOG_PREFIX} 已有部分产物 [${check.files.join(', ')}]，仍缺 [${check.missing.join(', ')}]，继续等待...`);
    }

    const elapsed = Math.round((Date.now() - startWait) / 1000);
    console.log(`${LOG_PREFIX} 等待输出文件... (${elapsed}s/${Math.round(maxWaitMs/1000)}s)`);
  }
  // 超时：返回最后一次检查结果（可能 hasOutput=true 但 complete=false）
  return fileManager.checkOutput(taskId);
}

/**
 * waitForOutput 的 watcher 感知版本
 * 在轮询过程中，如果 watcher 报告失败终态，立刻返回（不再等满 maxWaitMs）
 *
 * @param {string} taskId
 * @param {object} _agentConfig
 * @param {number} maxWaitMs
 * @param {number} intervalMs
 * @param {Function} getWatcherTerminal - 返回当前 watcherTerminal 对象（实时取值）
 */
async function waitForOutputWithWatcher(taskId, _agentConfig, maxWaitMs, intervalMs, getWatcherTerminal) {
  const startWait = Date.now();
  while (Date.now() - startWait < maxWaitMs) {
    await new Promise(r => setTimeout(r, intervalMs));
    const check = fileManager.checkOutput(taskId);
    if (check.complete) {
      console.log(`${LOG_PREFIX} 轮询检测到完整输出: ${check.files.join(', ')}`);
      return check;
    }
    // 关键改进：每次轮询都检查 watcher 终态，命中失败立即返回
    const watcher = typeof getWatcherTerminal === 'function' ? getWatcherTerminal() : null;
    const earlyFail = checkWatcherShortCircuit(watcher);
    if (earlyFail) {
      console.warn(`${LOG_PREFIX} 任务 ${taskId}: 轮询过程中 watcher 报告失败 (${earlyFail.category})，提前返回`);
      // 返回 check，让主流程统一处理（fail + recordTerminal）
      return check;
    }
    if (check.hasOutput) {
      console.log(`${LOG_PREFIX} 已有部分产物 [${check.files.join(', ')}]，仍缺 [${check.missing.join(', ')}]，继续等待...`);
    }
    const elapsed = Math.round((Date.now() - startWait) / 1000);
    console.log(`${LOG_PREFIX} 等待输出文件... (${elapsed}s/${Math.round(maxWaitMs/1000)}s)`);
  }
  return fileManager.checkOutput(taskId);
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
function recordTerminalToMeta(taskId, watcherTerminal, outputCheck) {
  if (!watcherTerminal) return;
  try {
    fileManager.updateMeta(taskId, {
      failCategory: watcherTerminal.category,
      failReason: watcherTerminal.reason,
      terminalError: watcherTerminal.raw && watcherTerminal.raw.data ? watcherTerminal.raw.data.terminalError : null,
      partialOutputs: outputCheck && outputCheck.files ? outputCheck.files : [],
      missingOutputs: outputCheck && outputCheck.missing ? outputCheck.missing : []
    });
  } catch (e) {
    console.warn(`${LOG_PREFIX} 写入 watcher 终态到 meta 失败（已忽略）: ${e.message}`);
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

  // 如果系统有 timeout 命令，包裹一层系统级超时保护
  if (hasTimeoutCommand()) {
    const systemTimeout = (agentConfig.timeout || 600) + 60;
    const cmd = 'timeout';
    const args = ['-k', '60', String(systemTimeout), 'openclaw', ...openclawArgs];
    return { cmd, args };
  }

  // macOS 等无 timeout 命令的环境，直接调用 openclaw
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
 * 主方法：执行分析任务
 * 调用后立即返回，后台异步执行 CLI 并更新任务状态
 * @param {string} taskId - 任务 ID
 * @param {string} [agentId] - Agent ID（可选，默认使用 default agent）
 */
async function runAnalysis(taskId, agentId) {
  const startTime = Date.now();

  try {
    // 获取 agent 配置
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

    // 生成唯一 session key，避免复用旧 session 上下文导致分析污染
    const sessionKey = `faq:${taskId}:${Date.now()}`;

    // 更新状态为 analyzing（清除旧的失败原因）
    fileManager.updateMeta(taskId, {
      status: 'analyzing',
      triggeredAt: new Date().toISOString(),
      agentId: agentConfig.id,
      model: agentConfig.model,
      sessionKey: sessionKey,
      failReason: null,
      failCategory: null,
      terminalError: null
    });

    console.log(`${LOG_PREFIX} 开始分析任务 ${taskId}，使用 Agent: ${agentConfig.id} (${agentConfig.model})`);

    // ============================================
    // 启动 trajectory watcher（旁路只读，不影响主流程）
    // 收益：实时识别 length 截断 / non_deliverable 等终态，5 秒内回写 meta
    // 失败回退：watcher 任何错误都不抛出，主流程仍走 fileManager 文件轮询
    // ============================================
    let watcherHandle = null;
    let watcherTerminal = null; // 由 watcher 设置，主流程在判定完成时使用
    if (ENABLE_TRAJECTORY_WATCHER) {
      try {
        // OpenClaw 把 sessions 放在 agents/<agentId>/sessions/，
        // 由于 sessionId 是 OpenClaw 生成的 UUID，这里通过 sessionKey 反查文件
        // 为减少全量扫描，把 watcher 入口锁定到 agents/<agentId>/sessions
        const sessionsDir = path.join(TRAJECTORY_BASE_DIR, agentConfig.id, 'sessions');
        // 立刻尝试一次（CLI 还没启动，多半找不到，没关系）；watcher 正式启动会在 CLI 之后
        const _preview = trajectoryWatcher.findTrajectoryBySessionKey(sessionsDir, sessionKey);
        if (_preview) {
          console.log(`${LOG_PREFIX} 任务 ${taskId}: 已发现旧 trajectory（可能是同 sessionKey 重跑）: ${_preview}`);
        }
        // watcher 在 CLI 启动后再正式起，因为 sessionId 文件需要等 OpenClaw 创建
      } catch (e) {
        console.warn(`${LOG_PREFIX} trajectory watcher 初始化失败，回退到文件轮询: ${e.message}`);
      }
    }

    // 构造命令
    const { cmd, args } = buildCommand(taskId, agentConfig, sessionKey);
    console.log(`${LOG_PREFIX} 执行命令: ${cmd} ${args.join(' ')}`);

    // 启动 trajectory watcher：在 CLI 启动后短延迟开始扫描 sessions 目录
    // 这里用一个轻量轮询：每 2 秒扫描 sessionsDir，找到 sessionKey 匹配的文件后挂 watcher
    let watcherStartPoll = null;
    if (ENABLE_TRAJECTORY_WATCHER) {
      const sessionsDir = path.join(TRAJECTORY_BASE_DIR, agentConfig.id, 'sessions');
      let elapsed = 0;
      const pollIntervalMs = 2000;
      // OpenClaw 实测可能延迟 60-90 秒才创建 trajectory.jsonl（取决于 prompt 加载、模型握手），
      // 设为 5 分钟给足裕度；setInterval 在找到文件后会自动 clearInterval，正常情况不会跑满
      const maxPollMs = 5 * 60 * 1000;
      watcherStartPoll = setInterval(() => {
        if (watcherHandle || elapsed >= maxPollMs) {
          clearInterval(watcherStartPoll);
          watcherStartPoll = null;
          return;
        }
        elapsed += pollIntervalMs;
        const trajPath = trajectoryWatcher.findTrajectoryBySessionKey(sessionsDir, sessionKey);
        if (!trajPath) return;
        try {
          watcherHandle = trajectoryWatcher.watch({ trajectoryPath: trajPath, taskId });
          console.log(`${LOG_PREFIX} 任务 ${taskId}: trajectory watcher 已挂载 -> ${trajPath}`);
          watcherHandle.on('terminal', (terminal) => {
            // 缓存终态供主流程使用；不立刻 fail/complete，让主流程统一收口
            watcherTerminal = terminal;
            console.log(`${LOG_PREFIX} 任务 ${taskId}: watcher 检测到终态 category=${terminal.category} reason="${terminal.reason}"`);
          });
          watcherHandle.on('error', (err) => {
            console.warn(`${LOG_PREFIX} 任务 ${taskId}: watcher 错误（已忽略，回退主流程）: ${err.message}`);
          });
        } catch (e) {
          console.warn(`${LOG_PREFIX} 任务 ${taskId}: watcher 挂载失败（已忽略）: ${e.message}`);
        }
      }, pollIntervalMs);
    }

    // 执行 CLI
    let stdout, stderr;
    try {
      // 直接调用 openclaw 时走 helper；timeout 包裹时保留 execFileAsync
      const result = cmd === 'openclaw'
        ? await openclawExec(args, { timeout: 0 }) // 由外层 timeout 命令控制
        : await execFileAsync(cmd, args, {
            encoding: 'utf-8',
            maxBuffer: 50 * 1024 * 1024, // 50MB buffer
            timeout: 0 // 由外层 timeout 命令控制
          });
      stdout = result.stdout;
      stderr = result.stderr;
    } catch (execErr) {
      // execFile 错误：包含 exit code 非 0 的情况
      const exitCode = execErr.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER'
        ? -1
        : (execErr.killed ? 137 : (execErr.status ?? execErr.code ?? -1));

      // 系统级超时 SIGTERM (exit code 124)
      if (exitCode === 124) {
        const reason = '分析超时（系统级TERM）';
        console.error(`${LOG_PREFIX} ${reason}，任务 ${taskId}`);
        fileManager.updateMeta(taskId, {
          status: 'failed',
          failReason: reason,
          completedAt: new Date().toISOString(),
          duration: Math.round((Date.now() - startTime) / 1000)
        });
        queueManager.fail(taskId);
        return;
      }

      // 系统级超时 SIGKILL (exit code 137)
      if (exitCode === 137) {
        const reason = '分析超时（系统级KILL）';
        console.error(`${LOG_PREFIX} ${reason}，任务 ${taskId}`);
        fileManager.updateMeta(taskId, {
          status: 'failed',
          failReason: reason,
          completedAt: new Date().toISOString(),
          duration: Math.round((Date.now() - startTime) / 1000)
        });
        queueManager.fail(taskId);
        return;
      }

      // 其他非零退出码
      const errMsg = (execErr.stderr || execErr.message || '').trim();
      console.error(`${LOG_PREFIX} Agent执行失败，任务 ${taskId}，exitCode=${exitCode}，详情: ${errMsg.slice(0, 500)}`);
      const failReason = errMsg
        ? `Agent执行失败 (exit ${exitCode}): ${errMsg.slice(0, 200)}`
        : `分析执行失败 (exit ${exitCode})，请重试`;
      fileManager.updateMeta(taskId, {
        status: 'failed',
        failReason,
        completedAt: new Date().toISOString(),
        duration: Math.round((Date.now() - startTime) / 1000)
      });
      queueManager.fail(taskId);
      return;
    }

    // 解析 JSON stdout
    let json;
    try {
      json = JSON.parse(stdout);
    } catch (parseErr) {
      const reason = 'CLI输出格式异常';
      console.error(`${LOG_PREFIX} ${reason}，任务 ${taskId}: ${parseErr.message}`);
      console.error(`${LOG_PREFIX} stdout 前500字符: ${(stdout || '').slice(0, 500)}`);
      fileManager.updateMeta(taskId, {
        status: 'failed',
        failReason: reason,
        completedAt: new Date().toISOString(),
        duration: Math.round((Date.now() - startTime) / 1000)
      });
      queueManager.fail(taskId);
      return;
    }

    // 检查 Agent 返回状态
    if (json.status !== 'ok') {
      console.error(`${LOG_PREFIX} Agent返回错误，任务 ${taskId}: ${json.error || JSON.stringify(json.status)}`);
      const failReason = json.error
        ? `Agent返回错误: ${String(json.error).slice(0, 300)}`
        : `Agent返回异常状态: ${JSON.stringify(json.status)}`;
      fileManager.updateMeta(taskId, {
        status: 'failed',
        failReason,
        completedAt: new Date().toISOString(),
        duration: Math.round((Date.now() - startTime) / 1000)
      });
      queueManager.fail(taskId);
      return;
    }

    // 提取结果文本
    const resultText = extractResultText(json);
    console.log(`${LOG_PREFIX} Agent 返回文本长度: ${resultText.length}`);

    // 解析输出路径
    const outputPaths = parseOutputPaths(resultText);
    if (outputPaths.reportPath || outputPaths.summaryPath) {
      console.log(`${LOG_PREFIX} 解析到输出路径: report=${outputPaths.reportPath}, summary=${outputPaths.summaryPath}`);
    }

    // 检查 output 目录是否有完整三件套产物（revised-faq.md / analysis-report.md / score-summary.json）
    // 注意：取消原"完成信号催逼"逻辑，不再自动发送任何催促
    let outputCheck = fileManager.checkOutput(taskId);

    let maxPollMs = 0;
    if (!outputCheck.complete) {
      // CLI 可能在 agent 完成文件写入前就返回了；或 agent 只写了部分文件
      // 仅做纯轮询等待，不催促（用户可手动点击"催促 Agent"按钮）
      const agentTimeout = (agentConfig.timeout || 600);
      maxPollMs = Math.max(agentTimeout * 3, 1800) * 1000; // 至少等待 agent timeout 的 3 倍，最少 30 分钟
      const missingHint = outputCheck.missing && outputCheck.missing.length > 0
        ? `缺 [${outputCheck.missing.join(', ')}]`
        : '无任何产物';
      console.log(`${LOG_PREFIX} 任务 ${taskId}: CLI 已返回但产物不完整（${missingHint}），开始轮询等待 (最长 ${Math.round(maxPollMs/1000)}s)...`);

      // ============================================
      // watcher 短路：如果 trajectory 已经报告终态错误，立刻失败，不再轮询等待
      // 收益：把"等 30 分钟才超时"缩短为"5 秒内即知失败"
      // 安全网：仅在 watcher 报告 error 类终态且产物不完整时才短路；success 则继续走轮询给文件落盘留时间
      // ============================================
      const earlyFail = checkWatcherShortCircuit(watcherTerminal);
      if (earlyFail) {
        console.warn(`${LOG_PREFIX} 任务 ${taskId}: trajectory watcher 报告失败 (${earlyFail.category})，提前结束等待`);
        recordTerminalToMeta(taskId, earlyFail, outputCheck);
        cleanupWatcher(watcherHandle, watcherStartPoll);
        queueManager.fail(taskId);
        return;
      }

      outputCheck = await waitForOutputWithWatcher(
        taskId, agentConfig, maxPollMs, 15000,
        () => watcherTerminal // 让 waitForOutput 持续看 watcher 终态
      );
    }

    if (!outputCheck.complete) {
      // 注意：取消原"超时自动标 failed"逻辑
      // 任务最终状态完全由用户决策：系统不擅自终止或标记失败
      // 释放并发槽位，但保持任务状态为 analyzing（前端可见），由用户决定放弃或继续
      const missingHint = outputCheck.missing && outputCheck.missing.length > 0
        ? `仍缺 [${outputCheck.missing.join(', ')}]`
        : '完全无产物';
      console.warn(`${LOG_PREFIX} 任务 ${taskId}：轮询等待超时（${Math.round(maxPollMs/1000)}s）${missingHint}，保持 analyzing 状态等待用户决策`);
      // 即使超时也尝试把 watcher 收集到的失败原因写入 meta，便于前端展示
      if (watcherTerminal && watcherTerminal.category && watcherTerminal.category !== 'success') {
        recordTerminalToMeta(taskId, watcherTerminal, outputCheck);
      }
      cleanupWatcher(watcherHandle, watcherStartPoll);
      queueManager.fail(taskId);
      return;
    }

    // 成功完成
    cleanupWatcher(watcherHandle, watcherStartPoll);
    const duration = Math.round((Date.now() - startTime) / 1000);
    console.log(`${LOG_PREFIX} 任务 ${taskId} 分析完成，耗时 ${duration}s，输出文件: ${outputCheck.files.join(', ')}`);
    fileManager.updateMeta(taskId, {
      status: 'completed',
      completedAt: new Date().toISOString(),
      duration,
      failReason: null
    });
    queueManager.complete(taskId);

  } catch (err) {
    // 兜底：所有未预期的异常都不应抛出到调用者
    console.error(`${LOG_PREFIX} 未预期错误，任务 ${taskId}:`, err);
    fileManager.updateMeta(taskId, {
      status: 'failed',
      failReason: '分析执行失败，请重试',
      completedAt: new Date().toISOString(),
      duration: Math.round((Date.now() - startTime) / 1000)
    });
    queueManager.fail(taskId);
  }
}

// 监听队列调度事件，自动执行分析任务
queueManager.on('dispatch', (tasks) => {
  for (const { taskId, agentId } of tasks) {
    queueManager.markRunning(taskId, agentId);
    runAnalysis(taskId, agentId);
  }
});

module.exports = {
  runAnalysis,
  buildCommand,
  nudgeAgent,
  openclawExec
};
