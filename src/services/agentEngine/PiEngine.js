'use strict';

const path = require('path');
const fs = require('fs');
const os = require('os');
const { spawn } = require('child_process');
const fileManager = require('../fileManager');
const configManager = require('../configManager');
const queueManager = require('../queueManager');
const childRegistry = require('../childRegistry');
const PiSessionInspector = require('./PiSessionInspector');
const log = require('../../utils/logger').createLogger('piEngine');

const LOG_PREFIX = '[PiEngine]';
const PI_SUPPORTED_THINKING = ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'];
// stdout 累积上限（与 openclawRunner 的 50MB maxBuffer 对齐），超限后停止追加
const MAX_STDOUT_BYTES = 50 * 1024 * 1024;
// nudge 等待旧进程真实退出的轮询参数
const NUDGE_EXIT_POLL_MS = 100;
const NUDGE_EXIT_WAIT_MAX_MS = 6000;

class PiEngine {
  constructor() {
    this.name = 'pi';
    // run 代际表：taskId → 当前 run 代数；旧 run 终态写入前校验代际，防被新 run 覆盖的任务误写
    this._runGen = new Map();
  }

  // 为任务取下一个递增 run 代数（safeRunAnalysis / nudge resume 各取一代）
  _nextRunGen(taskId) {
    const gen = (this._runGen.get(taskId) || 0) + 1;
    this._runGen.set(taskId, gen);
    return gen;
  }

  // 统一终态写入口：先代际校验（新 run 已拥有任务则放弃），再保护 abort 终态，最后写 meta + 槽位动作
  async _finalize(taskId, gen, patch, slotAction) {
    if (this._runGen.get(taskId) !== gen) {
      log.warn(`${LOG_PREFIX} _finalize: 任务 ${taskId} 代际 ${gen} 已被新 run 取代（当前 ${this._runGen.get(taskId)}），跳过终态写入`);
      return;
    }
    // abort 路由已写入终态并释放槽位时不覆盖（路由拥有该终态）
    const cur = await fileManager.getMeta(taskId);
    if (cur && cur.status === 'aborted') return;
    await fileManager.updateMeta(taskId, patch);
    queueManager[slotAction](taskId);
  }

  _mapThinking(level) {
    if (!level) return 'medium';
    return PI_SUPPORTED_THINKING.includes(level) ? level : 'high';
  }

  buildCommand(agentConfig, taskId, sessionKey) {
    const taskDir = fileManager.getTaskDir(taskId);
    const skillName = configManager.getSkillName();
    const skillPath = path.resolve(__dirname, '../../../skills', skillName, 'SKILL-pi.md');
    const [provider, modelId] = String(agentConfig.model).split('/');
    if (!provider || !modelId) throw new Error(`pi agent model 配置非法（需 provider/modelId 形式）: ${agentConfig.model}`);
    const prompt = `任务目录：${taskDir}\n\n重要提醒：请严格基于 original.md 内容进行分析，禁止使用外部知识，禁止委派子任务，所有三个输出文件（revised-faq.md、analysis-report.md、score-summary.json）都必须生成。`;
    const piArgs = [
      'pi',
      '-p',
      '--mode', 'json',
      '--provider', provider,
      '--model', modelId,
      '--thinking', this._mapThinking(agentConfig.thinking),
      '--skill', skillPath,
      '--session-id', sessionKey,
      '--no-context-files',
      '--no-extensions',
      '--approve',
      prompt
    ];
    return {
      cmd: 'timeout',
      args: [String(agentConfig.timeout || 1800), ...piArgs],
      options: { cwd: taskDir }
    };
  }

  // S0 实测映射：NDJSON 事件流；成功 = 末条 assistant stopReason==='stop'（exit code 恒 0 不可凭）
  parseCliResult(stdout) {
    if (!stdout || !stdout.trim()) return { ok: false, error: 'pi 无输出' };
    let sessionId = null;
    let agentEnd = null;
    for (const line of stdout.split('\n')) {
      if (!line.trim()) continue;
      let evt;
      try { evt = JSON.parse(line); } catch (_) { continue; }
      if (!evt || typeof evt !== 'object') continue;
      if (evt.type === 'session' && evt.id) sessionId = evt.id;
      if (evt.type === 'agent_end') agentEnd = evt;
    }
    if (!agentEnd) return { ok: false, error: 'pi 输出缺少 agent_end 事件', sessionId };
    const assistants = Array.isArray(agentEnd.messages) ? agentEnd.messages.filter((m) => m && m.role === 'assistant') : [];
    const last = assistants[assistants.length - 1];
    const stopReason = last ? last.stopReason : null;
    if (stopReason !== 'stop') {
      return {
        ok: false,
        sessionId,
        stopReason,
        error: last && last.errorMessage ? `pi 模型错误: ${String(last.errorMessage).slice(0, 300)}` : `pi 非正常停止: stopReason=${stopReason}`
      };
    }
    const finalText = Array.isArray(last.content) ? last.content.filter((b) => b && b.type === 'text').map((b) => b.text || '').join('') : '';
    return { ok: true, sessionId, stopReason, finalText };
  }

  getRestartRecoveryStrategy() {
    return 'immediate';
  }

  getSessionInspector() {
    return new PiSessionInspector();
  }

  // spawn pi 子进程并收集输出；返回 { exitCode, stdout }。单独成方法便于单测 mock。
  // stdout 走临时文件而非管道：容器实测 pi(Bun) 在 fd1 为管道时零输出且永不退出，
  // 改为文件 fd 后立即恢复正常；stderr 管道实测可用，保持管道便于实时记日志。
  _spawnPi({ cmd, args, options }, taskId) {
    return new Promise((resolve) => {
      const stdoutFile = path.join(os.tmpdir(), `pi-stdout-${taskId}-${Date.now()}.ndjson`);
      let stdoutFd = null;
      let child;
      try {
        stdoutFd = fs.openSync(stdoutFile, 'w');
        // stdin 必须 ignore：常开管道会让 pi 挂起等待输入
        child = spawn(cmd, args, {
          ...options,
          env: process.env,
          stdio: ['ignore', stdoutFd, 'pipe']
        });
      } catch (err) {
        if (stdoutFd !== null) try { fs.closeSync(stdoutFd); } catch (_) { /* ignore */ }
        try { fs.unlinkSync(stdoutFile); } catch (_) { /* ignore */ }
        log.error(`${LOG_PREFIX} spawn 失败，任务 ${taskId}: ${err.message}`);
        return resolve({ exitCode: -1, stdout: '' });
      }
      childRegistry.register(taskId, child);
      child.stderr.on('data', (d) => { log.warn(`${LOG_PREFIX} stderr: ${d.toString().slice(0, 300)}`); });

      // 退出后读回 stdout 文件并清理；超上限只读前 MAX_STDOUT_BYTES
      const collectAndResolve = (exitCode) => {
        if (childRegistry.get(taskId) === child) childRegistry.unregister(taskId);
        let stdout = '';
        try {
          const size = fs.statSync(stdoutFile).size;
          if (size > MAX_STDOUT_BYTES) {
            log.warn(`${LOG_PREFIX} stdout 文件超过 ${MAX_STDOUT_BYTES} 字节上限，仅读取头部，任务 ${taskId}`);
          }
          const buf = Buffer.alloc(Math.min(size, MAX_STDOUT_BYTES));
          const fd = fs.openSync(stdoutFile, 'r');
          try { fs.readSync(fd, buf, 0, buf.length, 0); } finally { fs.closeSync(fd); }
          stdout = buf.toString();
        } catch (err) {
          log.warn(`${LOG_PREFIX} 读取 stdout 文件失败，任务 ${taskId}: ${err.message}`);
        }
        try { fs.closeSync(stdoutFd); } catch (_) { /* ignore */ }
        try { fs.unlinkSync(stdoutFile); } catch (_) { /* ignore */ }
        resolve({ exitCode, stdout });
      };

      child.on('error', (err) => {
        log.error(`${LOG_PREFIX} 子进程错误，任务 ${taskId}: ${err.message}`);
        collectAndResolve(-1);
      });
      child.on('close', (code) => {
        collectAndResolve(code == null ? -1 : code);
      });
    });
  }

  // 单次执行流：buildCommand → spawn → parse → 产物校验 → 终态写入 + 槽位释放。safeRunAnalysis 与 nudge 复用。
  // gen 为本 run 代际：终态写入统一经 _finalize 校验，被新 run 取代或路由已 abort 时不写
  async _executeRun(taskId, agentId, agentConfig, sessionKey, promptOverride, gen) {
    const startTime = Date.now();
    const built = this.buildCommand(agentConfig, taskId, sessionKey);
    // 催促/续跑场景：替换 prompt（args 末段）为催促消息
    if (promptOverride) built.args[built.args.length - 1] = promptOverride;
    log.info(`${LOG_PREFIX} 执行命令 (agent=${agentId}): ${built.cmd} ${built.args.join(' ').slice(0, 200)}...`);
    const { exitCode, stdout } = await this._spawnPi(built, taskId);
    const parsed = this.parseCliResult(stdout);
    const duration = Math.round((Date.now() - startTime) / 1000);
    const outputCheck = await fileManager.checkOutput(taskId);

    // pi auto-fail（m5）：进程退出即终态，产物齐全优先尊重业务事实
    if (outputCheck.complete) {
      await this._finalize(taskId, gen, {
        status: 'completed', completedAt: new Date().toISOString(), duration, failReason: null
      }, 'complete');
      return;
    }

    let failCategory = 'pi-runtime-error';
    if (exitCode === 124) failCategory = 'cli-timeout-term';
    else if (!parsed.ok && parsed.stopReason === 'error') failCategory = 'pi-model-error';
    await this._finalize(taskId, gen, {
      status: 'failed',
      completedAt: new Date().toISOString(),
      duration,
      runtimeFailed: true,
      failCategory,
      failReason: parsed.error || `pi 退出码 ${exitCode} 且产物不齐`
    }, 'fail');
  }

  async safeRunAnalysis(taskId, agentId) {
    try {
      const agentConfig = configManager.getAgent(agentId);
      const sessionKey = `faq-${taskId}-${Date.now()}-${require('crypto').randomUUID().slice(0, 8)}`;
      await fileManager.updateMeta(taskId, {
        status: 'analyzing',
        triggeredAt: new Date().toISOString(),
        agentId,
        model: agentConfig.model,
        engine: 'pi',
        sessionKey,
        failReason: null,
        failCategory: null
      });

      const gen = this._nextRunGen(taskId);
      await this._executeRun(taskId, agentId, agentConfig, sessionKey, undefined, gen);
    } catch (err) {
      log.error(`${LOG_PREFIX} safeRunAnalysis 顶层异常，任务 ${taskId}:`, err);
      try {
        await fileManager.updateMeta(taskId, {
          status: 'failed', runtimeFailed: true, failCategory: 'system-fatal',
          failReason: 'PiEngine 顶层异常: ' + ((err && err.message) || 'unknown')
        });
      } catch (_) { /* ignore */ }
      try { queueManager.fail(taskId); } catch (_) { /* ignore */ }
    }
  }

  // S0 定案：kill+resume。SIGTERM 旧进程并轮询等待其真实退出，再以同 session-id + 催促消息重跑（resume 续接上下文），由新 _executeRun 接管终态
  async nudge(taskId, agentConfig, sessionKey, message) {
    childRegistry.abort(taskId);
    // 等待旧进程真实退出（close 时才 unregister），避免新旧两个 pi 进程并发共用同一 session
    const waitStart = Date.now();
    while (childRegistry.get(taskId) !== undefined) {
      if (Date.now() - waitStart >= NUDGE_EXIT_WAIT_MAX_MS) {
        log.warn(`${LOG_PREFIX} nudge: 任务 ${taskId} 旧进程等待 ${NUDGE_EXIT_WAIT_MAX_MS}ms 仍未退出，继续重跑`);
        break;
      }
      await new Promise((r) => setTimeout(r, NUDGE_EXIT_POLL_MS));
    }

    // 复活前复查终态：等待窗口内被 abort 的任务不复活（路由拥有该终态）
    const cur = await fileManager.getMeta(taskId);
    if (cur && cur.status === 'aborted') {
      log.info(`${LOG_PREFIX} nudge: 任务 ${taskId} 已被 abort，不复活重跑`);
      return true;
    }

    await fileManager.updateMeta(taskId, {
      status: 'analyzing',
      failReason: null,
      failCategory: null
    });
    queueManager.markRunning(taskId, agentConfig.id);

    const gen = this._nextRunGen(taskId);
    this._executeRun(taskId, agentConfig.id, agentConfig, sessionKey, message, gen).catch(async (err) => {
      log.error(`${LOG_PREFIX} nudge 重跑异常，任务 ${taskId}:`, err);
      try {
        await fileManager.updateMeta(taskId, {
          status: 'failed', runtimeFailed: true, failCategory: 'system-fatal',
          failReason: 'PiEngine nudge 重跑异常: ' + ((err && err.message) || 'unknown')
        });
      } catch (_) { /* ignore */ }
      try { queueManager.fail(taskId); } catch (_) { /* ignore */ }
    });
    return true;
  }
}

module.exports = PiEngine;
