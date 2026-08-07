'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');

// S0 实测：会话文件位于 <base>/<cwd编码>/<ISO时间戳>_<session-id>.jsonl
// cwd 编码 = 去掉首斜杠后 '/' 与 '.' 替换为 '-'，首尾各加 '--'
class PiSessionInspector {
  constructor(baseDir) {
    this.baseDir = baseDir || process.env.PI_SESSIONS_DIR
      || path.join(os.homedir(), '.pi', 'agent', 'sessions');
  }

  static encodeCwd(cwd) {
    return '--' + cwd.replace(/^\//, '').replace(/[/.]/g, '-') + '--';
  }

  _candidateDir(taskDir) {
    return path.join(this.baseDir, PiSessionInspector.encodeCwd(taskDir));
  }

  async resolveSession(sessionKey, taskDir) {
    const dir = this._candidateDir(taskDir);
    let names = [];
    try { names = fs.readdirSync(dir); } catch (_) { return { found: false }; }
    const suffix = `_${sessionKey}.jsonl`;
    for (const name of names) {
      if (!name.endsWith(suffix)) continue;
      const filePath = path.join(dir, name);
      const first = fs.readFileSync(filePath, 'utf8').split('\n')[0];
      try {
        const head = JSON.parse(first);
        if (head.type === 'session' && head.id === sessionKey) {
          return { found: true, sessionId: head.id, path: filePath };
        }
      } catch (_) { /* 跳过坏文件 */ }
    }
    return { found: false };
  }

  async getTranscript(sessionKey, taskDir) {
    const r = await this.resolveSession(sessionKey, taskDir);
    if (!r.found) return { sessionId: null, events: [] };
    const lines = fs.readFileSync(r.path, 'utf8').split('\n').filter((l) => l.trim());
    const events = [];
    for (const line of lines) {
      try { events.push(JSON.parse(line)); } catch (_) { /* 容错 */ }
    }
    return { sessionId: r.sessionId, events };
  }
}

module.exports = PiSessionInspector;
