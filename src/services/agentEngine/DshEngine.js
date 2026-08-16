'use strict';

const path = require('path');
const fs = require('fs');
const fileManager = require('../fileManager');
const configManager = require('../configManager');
const queueManager = require('../queueManager');
const childRegistry = require('../childRegistry');
const DshSessionInspector = require('./DshSessionInspector');
const log = require('../../utils/logger').createLogger('dshEngine');

const LOG_PREFIX = '[DshEngine]';
// nudge 等待旧 run 句柄退出的轮询参数（照搬 pi）
const NUDGE_EXIT_POLL_MS = 100;
const NUDGE_EXIT_WAIT_MAX_MS = 6000;
// Promise.race 超时哨兵（与 SDK 错误区分）
const TIMEOUT = Symbol('dsh-timeout');

class DshEngine {
  constructor() {
    this.name = 'dsh';
    // run 代际表：taskId → 当前 run 代数；旧 run 终态写入前校验代际，防 nudge 后迟到写入覆盖新 run
    this._runGen = new Map();
    // 被 childRegistry.abort 主动 kill 过的任务（句柄 kill 转发时记录），用于 killed-by-user 分类
    this._userKilled = new Set();
  }

  _nextRunGen(taskId) {
    const gen = (this._runGen.get(taskId) || 0) + 1;
    this._runGen.set(taskId, gen);
    return gen;
  }

  // 统一终态写入口：先代际校验，再保护 abort 终态，最后写 meta + 槽位动作（照搬 pi）
  async _finalize(taskId, gen, patch, slotAction) {
    if (this._runGen.get(taskId) !== gen) {
      log.warn(`${LOG_PREFIX} _finalize: 任务 ${taskId} 代际 ${gen} 已被新 run 取代（当前 ${this._runGen.get(taskId)}），跳过终态写入`);
      return;
    }
    const cur = await fileManager.getMeta(taskId);
    if (cur && cur.status === 'aborted') return;
    await fileManager.updateMeta(taskId, patch);
    queueManager[slotAction](taskId);
  }

  // dsh-sdk 是纯 ESM 包：jest/低版本 Node 的 require(esm) 不可靠，
  // 故惰性加载并兜底动态 import；jest.mock 场景走 require 注册表命中工厂
  async _loadSdk() {
    try {
      return require('@deepseek-ai/dsh-sdk-client');
    } catch (_) {
      return import('@deepseek-ai/dsh-sdk-client');
    }
  }

  _getDshHome() {
    if (process.env.DSH_HOME) return process.env.DSH_HOME;
    // 与任务数据同卷持久化：dataDir 的兄弟目录（放 tasks 内会污染任务扫描）
    return path.resolve(fileManager.dataDir, '..', 'dsh-home');
  }

  // 配置透传：agentConfig → SDK 构造参数（launch.command/args/env + cwd/provider/model）
  // SDK 子进程必须是打包的 jsonrpc-agent runtime（非 dsh CLI），cordis.yml 以参数传入
  buildCommand(agentConfig, taskId) {
    const taskDir = fileManager.getTaskDir(taskId);
    const dshHome = this._getDshHome();
    const env = {
      ...process.env, // DEEPSEEK_API_KEY 等凭据随父环境透传（日志中不得出现）
      DSH_HOME: dshHome,
      // cordis 默认会话根为 cwd/.sessions（任务目录内）；钉到 DSH_HOME/sessions：
      // 会话入持久卷，且与 getSessionInspector 的默认锚点一致
      DSH_SESSION_ROOT: path.join(dshHome, 'sessions'),
      DSH_PERMISSION_MODE: 'danger-full-access'
    };
    if (agentConfig.baseUrl) env.DEEPSEEK_BASE_URL = agentConfig.baseUrl;
    const modelStr = String(agentConfig.model || '');
    const slash = modelStr.indexOf('/');
    const opts = {
      launch: {
        command: process.env.DSH_RUNTIME_BIN || '/opt/dsh-runtime/dsh-jsonrpc-agent',
        args: [process.env.DSH_CORDIS_CONFIG || '/opt/dsh-runtime/cordis.yml'],
        env,
        cwd: taskDir
      },
      cwd: taskDir,
      model: slash === -1 ? modelStr : modelStr.slice(slash + 1)
    };
    if (slash !== -1) opts.provider = modelStr.slice(0, slash);
    return opts;
  }

  // RunResult → pi parseCliResult 等价判定：run 能 resolve 即回合正常结束（模型错误走 reject 分类）
  parseCliResult(runResult) {
    if (!runResult || typeof runResult !== 'object') return { ok: false, error: 'dsh 无运行结果' };
    return {
      ok: true,
      sessionId: runResult.sessionId || null,
      finalText: typeof runResult.finalResponse === 'string' ? runResult.finalResponse : ''
    };
  }

  _timeoutMs(agentConfig) {
    return (agentConfig.timeout || 1800) * 1000;
  }

  _categorizeSdkError(err) {
    // JsonRpcResponseError = 模型/提供方侧错误响应；传输/协议/超时/其它归运行时
    return (err && err.name) === 'JsonRpcResponseError' ? 'dsh-model-error' : 'dsh-runtime-error';
  }

  getRestartRecoveryStrategy() {
    return 'fail-fast';
  }

  getSessionInspector() {
    // baseDir 显式锚定本引擎注入的 DSH_HOME，避免与进程环境变量不一致导致找不到会话
    return new DshSessionInspector(path.join(this._getDshHome(), 'sessions'));
  }

  _skillPromptPath() {
    return path.resolve(__dirname, '../../../skills', configManager.getSkillName(), 'SKILL-dsh.md');
  }

  // 提示词注入：dsh 运行时读取任务目录 AGENTS.md 作为会话上下文（T7 产出 SKILL-dsh.md）
  _injectSkillPrompt(taskId) {
    const content = fs.readFileSync(this._skillPromptPath(), 'utf8');
    fs.writeFileSync(path.join(fileManager.getTaskDir(taskId), 'AGENTS.md'), content);
  }

  // SDK 构造 + 命名会话 run + Promise.race 超时；返回 { ok, finalText?, sessionId?, failCategory?, error? }
  async _spawnDsh(taskId, agentConfig, sessionKey, prompt) {
    const sdk = await this._loadSdk();
    const harness = new sdk.DeepSeekHarness(this.buildCommand(agentConfig, taskId));
    // 先同步拉起子进程再登记句柄，使握手/run 全程可被 abort
    try { harness.client.start(); } catch (_) { /* spawn 异常由 run 统一暴露 */ }
    const child = harness.client && harness.client.child;
    const handle = {
      kill: (sig) => {
        this._userKilled.add(taskId);
        if (child && typeof child.kill === 'function') return child.kill(sig);
        // ponytail: 拿不到底层 child 句柄时退化为 close()（SDK EOF→SIGTERM→SIGKILL 梯），
        // 天花板：无信号级语义、abort 的 5s SIGKILL 升级对其无效；SDK 暴露 child 句柄后可移除
        harness.close().catch(() => {});
        return true;
      },
      get exitCode() { return child ? child.exitCode : null; },
      get signalCode() { return child ? child.signalCode : null; }
    };
    childRegistry.register(taskId, handle);

    const timeoutMs = this._timeoutMs(agentConfig);
    let timer;
    let notifCount = 0;
    const startedAt = Date.now();
    const runPromise = harness.run(prompt, {
      sessionId: sessionKey,
      onNotification: () => { notifCount++; }
    });
    try {
      const result = await Promise.race([
        runPromise,
        new Promise((_, reject) => { timer = setTimeout(() => reject(TIMEOUT), timeoutMs); })
      ]);
      log.info(`${LOG_PREFIX} run 结束，任务 ${taskId} session=${sessionKey} 耗时 ${Math.round((Date.now() - startedAt) / 1000)}s notifications=${notifCount}`);
      return { ...this.parseCliResult(result), result };
    } catch (err) {
      runPromise.catch(() => {}); // 防超时/中止后迟到 reject 变未处理异常
      if (err === TIMEOUT) {
        return { ok: false, failCategory: 'dsh-timeout', error: `dsh 运行超时（${timeoutMs}ms）` };
      }
      const category = this._userKilled.has(taskId) ? 'killed-by-user' : this._categorizeSdkError(err);
      return { ok: false, failCategory: category, error: `dsh 运行错误: ${String((err && err.message) || err).slice(0, 300)}` };
    } finally {
      clearTimeout(timer);
      if (childRegistry.get(taskId) === handle) childRegistry.unregister(taskId);
      try { await harness.close(); } catch (e) { log.warn(`${LOG_PREFIX} harness close 失败，任务 ${taskId}: ${e.message}`); }
    }
  }

  // 单次执行流：注入提示词 → SDK run → 产物校验 → 终态写入 + 槽位释放。safeRunAnalysis 与 nudge 复用。
  // dsh auto-fail（设计批准）：run 结束即终态，产物齐全优先尊重业务事实，不齐直接 failed
  async _executeRun(taskId, agentId, agentConfig, sessionKey, promptOverride, gen) {
    const startTime = Date.now();
    this._userKilled.delete(taskId);
    const prompt = promptOverride
      || `任务目录：${fileManager.getTaskDir(taskId)}\n\n重要提醒：请严格基于 original.md 内容进行分析，禁止使用外部知识，禁止委派子任务，所有三个输出文件（revised-faq.md、analysis-report.md、score-summary.json）都必须生成。`;
    this._injectSkillPrompt(taskId);
    const ran = await this._spawnDsh(taskId, agentConfig, sessionKey, prompt);
    const duration = Math.round((Date.now() - startTime) / 1000);
    const outputCheck = await fileManager.checkOutput(taskId);

    if (outputCheck.complete) {
      await this._finalize(taskId, gen, {
        status: 'completed', completedAt: new Date().toISOString(), duration, failReason: null
      }, 'complete');
      return;
    }

    await this._finalize(taskId, gen, {
      status: 'failed',
      completedAt: new Date().toISOString(),
      duration,
      runtimeFailed: true,
      failCategory: ran.failCategory || 'dsh-runtime-error',
      failReason: ran.error || 'dsh 运行结束但产物不齐'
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
        engine: 'dsh',
        sessionKey,
        dshSessionId: sessionKey,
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
          failReason: 'DshEngine 顶层异常: ' + ((err && err.message) || 'unknown')
        });
      } catch (_) { /* ignore */ }
      try { queueManager.fail(taskId); } catch (_) { /* ignore */ }
    }
  }

  // kill+重跑（照搬 pi 骨架）：abort 旧 run → 轮询等句柄退出 → 新 sessionKey 重跑
  // （入参 sessionKey 仅保接口兼容：dsh runtime 不支持同 id resume，见下方说明）
  async nudge(taskId, agentConfig, _sessionKey, message) { // eslint-disable-line no-unused-vars
    childRegistry.abort(taskId);
    const waitStart = Date.now();
    while (childRegistry.get(taskId) !== undefined) {
      if (Date.now() - waitStart >= NUDGE_EXIT_WAIT_MAX_MS) {
        log.warn(`${LOG_PREFIX} nudge: 任务 ${taskId} 旧 run 等待 ${NUDGE_EXIT_WAIT_MAX_MS}ms 仍未退出，继续重跑`);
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

    // dsh jsonrpc runtime 不支持同 id resume（server 端 create-fresh，复用旧 key 必触发
    // persistence id collision → turn 以 error 空转结束，实测 35KB 会话 0 新事件）；
    // 故重跑铸造新 sessionKey 并回写 meta（监控面板按 meta 定位新会话）
    const freshSessionKey = `faq-${taskId}-${Date.now()}-${require('crypto').randomUUID().slice(0, 8)}`;
    await fileManager.updateMeta(taskId, { sessionKey: freshSessionKey, dshSessionId: freshSessionKey });

    const gen = this._nextRunGen(taskId);
    const prompt = `任务目录：${fileManager.getTaskDir(taskId)}\n\n${message}`;
    this._executeRun(taskId, agentConfig.id, agentConfig, freshSessionKey, prompt, gen).catch(async (err) => {
      log.error(`${LOG_PREFIX} nudge 重跑异常，任务 ${taskId}:`, err);
      try {
        await fileManager.updateMeta(taskId, {
          status: 'failed', runtimeFailed: true, failCategory: 'system-fatal',
          failReason: 'DshEngine nudge 重跑异常: ' + ((err && err.message) || 'unknown')
        });
      } catch (_) { /* ignore */ }
      try { queueManager.fail(taskId); } catch (_) { /* ignore */ }
    });
    return true;
  }
}

module.exports = DshEngine;
