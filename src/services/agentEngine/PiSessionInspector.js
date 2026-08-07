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
    // 会话转写缓存：path -> {size, mtimeMs, sessionId, events}，降低 SSE 轮询重复读盘成本
    this._cache = new Map();
  }

  static encodeCwd(cwd) {
    return '--' + cwd.replace(/^\//, '').replace(/[/.]/g, '-') + '--';
  }

  _candidateDir(taskDir) {
    return path.join(this.baseDir, PiSessionInspector.encodeCwd(taskDir));
  }

  // 只读头部 8KB 取首行，避免为校验首行全量加载大文件
  _readFirstLine(filePath) {
    const fd = fs.openSync(filePath, 'r');
    try {
      const buf = Buffer.alloc(8192);
      const n = fs.readSync(fd, buf, 0, 8192, 0);
      return buf.toString('utf8', 0, n).split('\n')[0];
    } finally {
      fs.closeSync(fd);
    }
  }

  async resolveSession(sessionKey, taskDir) {
    const dir = this._candidateDir(taskDir);
    let names = [];
    try { names = fs.readdirSync(dir); } catch (_) { return { found: false }; }
    const suffix = `_${sessionKey}.jsonl`;
    for (const name of names) {
      if (!name.endsWith(suffix)) continue;
      const filePath = path.join(dir, name);
      try {
        const head = JSON.parse(this._readFirstLine(filePath));
        if (head.type === 'session' && head.id === sessionKey) {
          return { found: true, sessionId: head.id, path: filePath };
        }
      } catch (_) { /* ENOENT/EISDIR/坏 JSON 等均跳过该文件继续 */ }
    }
    return { found: false };
  }

  async getTranscript(sessionKey, taskDir) {
    const r = await this.resolveSession(sessionKey, taskDir);
    if (!r.found) return { sessionId: null, events: [] };
    let st;
    try { st = fs.statSync(r.path); } catch (_) { return { sessionId: null, events: [] }; }
    const cached = this._cache.get(r.path);
    if (cached && cached.size === st.size && cached.mtimeMs === st.mtimeMs) {
      return { sessionId: cached.sessionId, events: cached.events };
    }
    const lines = fs.readFileSync(r.path, 'utf8').split('\n').filter((l) => l.trim());
    const events = [];
    for (const line of lines) {
      try { events.push(JSON.parse(line)); } catch (_) { /* 容错 */ }
    }
    this._cache.set(r.path, { size: st.size, mtimeMs: st.mtimeMs, sessionId: r.sessionId, events });
    return { sessionId: r.sessionId, events };
  }
}

module.exports = PiSessionInspector;
