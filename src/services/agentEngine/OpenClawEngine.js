'use strict';

const openclawRunner = require('../openclawRunner');
const OpenClawSessionInspector = require('./OpenClawSessionInspector');

class OpenClawEngine {
  constructor() {
    this.name = 'openclaw';
  }

  buildCommand(agentConfig, taskId, sessionKey) {
    return openclawRunner.buildCommand(taskId, agentConfig, sessionKey);
  }

  // 纯解析（无副作用）：与 _handleCliResult 的判定口径一致
  parseCliResult(stdout) {
    let json;
    try {
      json = JSON.parse(stdout);
    } catch (e) {
      return { ok: false, error: `JSON 解析失败: ${e.message}` };
    }
    if (json.status !== 'ok') {
      return { ok: false, error: `Agent 状态非 ok: ${JSON.stringify(json.status)}` };
    }
    return { ok: true, result: json };
  }

  getSessionInspector(agentId) {
    return new OpenClawSessionInspector(agentId);
  }

  getRestartRecoveryStrategy() {
    return 'recheck';
  }

  async nudge(taskId, agentConfig, sessionKey, message) {
    await openclawRunner.nudgeAgent(taskId, agentConfig, message, sessionKey);
    return true;
  }

  safeRunAnalysis(taskId, agentId) {
    return openclawRunner.safeRunAnalysis(taskId, agentId);
  }
}

module.exports = OpenClawEngine;
