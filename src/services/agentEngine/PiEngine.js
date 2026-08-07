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
}

module.exports = PiEngine;
