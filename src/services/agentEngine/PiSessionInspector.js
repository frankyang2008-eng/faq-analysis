'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');

// 缓存条目上限，超出按插入序淘汰最旧
const MAX_CACHE_ENTRIES = 64;

// S0 实测：会话文件位于 <base>/<cwd编码>/<ISO时间戳>_<session-id>.jsonl
// cwd 编码 = 去掉首斜杠后 '/' 与 '.' 替换为 '-'，首尾各加 '--'
class PiSessionInspector {
  constructor(baseDir) {
    this.baseDir = baseDir || process.env.PI_SESSIONS_DIR
      || path.join(os.homedir(), '.pi', 'agent', 'sessions');
    // 会话转写缓存：path -> {size, mtimeMs, sessionId, events, offset, remainder, tentative}
    // offset/remainder 支持追加字节增量解析，SSE 轮询不再全量同步读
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

  // 写缓存并刷新插入序；超限淘汰最旧条目
  _setCache(key, entry) {
    if (this._cache.has(key)) this._cache.delete(key);
    this._cache.set(key, entry);
    while (this._cache.size > MAX_CACHE_ENTRIES) {
      const oldest = this._cache.keys().next().value;
      this._cache.delete(oldest);
    }
  }

  // 全量解析并建缓存；文件末无换行时末段入 remainder 并"暂计"入 events，
  // 行补全后由增量路径撤回重解，保证与全量重读结果一致
  _parseFull(r, st) {
    const segments = fs.readFileSync(r.path, 'utf8').split('\n');
    const lastSeg = segments.pop();
    const events = [];
    for (const line of segments) {
      if (!line.trim()) continue;
      try { events.push(JSON.parse(line)); } catch (_) { /* 容错 */ }
    }
    let remainder = '';
    let tentative = false;
    if (lastSeg && lastSeg.trim()) {
      remainder = lastSeg;
      try { events.push(JSON.parse(lastSeg)); tentative = true; } catch (_) { /* 末段坏 JSON：留 remainder 等补全 */ }
    }
    const entry = {
      size: st.size, mtimeMs: st.mtimeMs, sessionId: r.sessionId,
      events, offset: st.size, remainder, tentative
    };
    this._setCache(r.path, entry);
    return entry;
  }

  // 增量：只读 offset 之后的追加字节，与 remainder 衔接后按行解析
  _parseAppend(cached, r, st) {
    let chunk;
    const fd = fs.openSync(r.path, 'r');
    try {
      const len = st.size - cached.offset;
      const buf = Buffer.alloc(len);
      const n = fs.readSync(fd, buf, 0, len, cached.offset);
      chunk = buf.toString('utf8', 0, n);
    } finally {
      fs.closeSync(fd);
    }
    const segments = (cached.remainder + chunk).split('\n');
    const newRemainder = segments.pop(); // 末段可能不完整，留待下次
    // 末行之前被暂计入 events，行已有后续内容，先撤回再按完整行重解
    if (cached.tentative) {
      cached.events.pop();
      cached.tentative = false;
    }
    for (const line of segments) {
      if (!line.trim()) continue;
      try { cached.events.push(JSON.parse(line)); } catch (_) { /* 容错 */ }
    }
    if (newRemainder && newRemainder.trim()) {
      try { cached.events.push(JSON.parse(newRemainder)); cached.tentative = true; } catch (_) { /* 容错 */ }
    }
    cached.remainder = newRemainder;
    cached.size = st.size;
    cached.mtimeMs = st.mtimeMs;
    cached.offset = st.size;
    this._setCache(r.path, cached);
    return cached;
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
    // size 增长 → 增量解析追加字节；截断/轮转（变小）、同 size 换内容或无缓存 → 全量重读
    const entry = (cached && st.size > cached.size)
      ? this._parseAppend(cached, r, st)
      : this._parseFull(r, st);
    return { sessionId: entry.sessionId, events: entry.events };
  }
}

module.exports = PiSessionInspector;
