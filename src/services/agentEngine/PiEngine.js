'use strict';

const path = require('path');
const { spawn } = require('child_process');
const fileManager = require('../fileManager');
const configManager = require('../configManager');
const queueManager = require('../queueManager');
const childRegistry = require('../childRegistry');
const PiSessionInspector = require('./PiSessionInspector');
const log = require('../../utils/logger').createLogger('piEngine');

const LOG_PREFIX = '[PiEngine]';
const PI_SUPPORTED_THINKING = ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'];

class PiEngine {
  constructor() {
    this.name = 'pi';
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
  _spawnPi({ cmd, args, options }, taskId) {
    return new Promise((resolve) => {
      let stdout = '';
      let child;
      try {
        child = spawn(cmd, args, { ...options, env: process.env });
      } catch (err) {
        log.error(`${LOG_PREFIX} spawn 失败，任务 ${taskId}: ${err.message}`);
        return resolve({ exitCode: -1, stdout: '' });
      }
      childRegistry.register(taskId, child);
      child.stdout.on('data', (d) => { stdout += d.toString(); });
      child.stderr.on('data', (d) => { log.warn(`${LOG_PREFIX} stderr: ${d.toString().slice(0, 300)}`); });
      child.on('error', (err) => {
        childRegistry.unregister(taskId);
        log.error(`${LOG_PREFIX} 子进程错误，任务 ${taskId}: ${err.message}`);
        resolve({ exitCode: -1, stdout });
      });
      child.on('close', (code) => {
        childRegistry.unregister(taskId);
        resolve({ exitCode: code == null ? -1 : code, stdout });
      });
    });
  }

  async safeRunAnalysis(taskId, agentId) {
    const startTime = Date.now();
    try {
      const agentConfig = configManager.getAgent(agentId);
      const sessionKey = `faq:${taskId}:${Date.now()}-${require('crypto').randomUUID().slice(0, 8)}`;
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

      const built = this.buildCommand(agentConfig, taskId, sessionKey);
      log.info(`${LOG_PREFIX} 执行命令: ${built.cmd} ${built.args.join(' ').slice(0, 200)}...`);
      const { exitCode, stdout } = await this._spawnPi(built, taskId);
      const parsed = this.parseCliResult(stdout);
      const duration = Math.round((Date.now() - startTime) / 1000);
      const outputCheck = await fileManager.checkOutput(taskId);

      // pi auto-fail（m5）：进程退出即终态，产物齐全优先尊重业务事实
      if (outputCheck.complete) {
        await fileManager.updateMeta(taskId, {
          status: 'completed', completedAt: new Date().toISOString(), duration, failReason: null
        });
        queueManager.complete(taskId);
        return;
      }
      let failCategory = 'pi-runtime-error';
      if (exitCode === 124) failCategory = 'cli-timeout-term';
      else if (!parsed.ok && /模型错误|401|404/.test(parsed.error || '')) failCategory = 'pi-model-error';
      await fileManager.updateMeta(taskId, {
        status: 'failed',
        completedAt: new Date().toISOString(),
        duration,
        runtimeFailed: true,
        failCategory,
        failReason: parsed.error || `pi 退出码 ${exitCode} 且产物不齐`
      });
      queueManager.fail(taskId);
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

  // S0 定案：kill+resume。先 SIGTERM 运行中进程，再以同 session-id + 催促消息重跑（resume 续接上下文）
  async nudge(taskId, agentConfig, sessionKey, message) {
    childRegistry.abort(taskId);
    await new Promise((r) => setTimeout(r, 500));
    const built = this.buildCommand(agentConfig, taskId, sessionKey);
    // 替换 prompt 为催促消息：重建 args 的最后一段
    built.args[built.args.length - 1] = message;
    this._spawnPi(built, taskId);
    return true;
  }
}

module.exports = PiEngine;
