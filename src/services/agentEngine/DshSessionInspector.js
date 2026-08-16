'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const zlib = require('zlib');
const log = require('../../utils/logger').createLogger('dshSessionInspector');

// 缓存条目上限，超出按插入序淘汰最旧
const MAX_CACHE_ENTRIES = 64;
const ZSTD_MAGIC = 0xFD2FB528;
// header 帧极小，读取上限 64KB 足够；不够再整读兜底
const HEADER_READ_LIMIT = 65536;
// 会话发现的文件数/深度上限，防止异常大目录拖垮轮询
const MAX_SCAN_FILES = 512;
const MAX_SCAN_DEPTH = 6;

// RFC 8878 帧结构扫描（移植自 deepseek-harness scanZstdFrames，改为容错：
// 残缺/损坏不抛错，返回已确认的完整帧列表；tornStart 表示写到一半的尾帧起点）
function scanZstdFrames(buf) {
  const frames = [];
  let offset = 0;
  while (offset < buf.length) {
    const start = offset;
    if (buf.length - offset < 4) return { frames, tornStart: start };
    if (buf.readUInt32LE(offset) !== ZSTD_MAGIC) return { frames, tornStart: start };
    offset += 4;
    if (offset === buf.length) return { frames, tornStart: start };
    const descriptor = buf.readUInt8(offset);
    offset += 1;
    if ((descriptor & 0x18) !== 0) return { frames, tornStart: start };
    const contentSizeFlag = descriptor >>> 6;
    const singleSegment = (descriptor & 0x20) !== 0;
    const checksum = (descriptor & 0x04) !== 0;
    const dictionaryFlag = descriptor & 0x03;
    const dictionaryBytes = dictionaryFlag === 3 ? 4 : dictionaryFlag;
    // RFC 8878：flag 1/2/3 → FCS 占 2/4/8 字节（即 1<<flag；2 字节的 +256 只影响值不影响长度）
    const contentSizeBytes = contentSizeFlag === 0 ? (singleSegment ? 1 : 0) : 1 << contentSizeFlag;
    const remainingHeaderBytes = (singleSegment ? 0 : 1) + dictionaryBytes + contentSizeBytes;
    if (buf.length - offset < remainingHeaderBytes) return { frames, tornStart: start };
    offset += remainingHeaderBytes;
    for (;;) {
      if (buf.length - offset < 3) return { frames, tornStart: start };
      const blockHeader = buf.readUIntLE(offset, 3);
      offset += 3;
      const lastBlock = (blockHeader & 1) !== 0;
      const blockType = (blockHeader >>> 1) & 0x03;
      const blockSize = blockHeader >>> 3;
      if (blockType === 0x03) return { frames, tornStart: start };
      const payloadBytes = blockType === 0x01 ? 1 : blockSize;
      if (buf.length - offset < payloadBytes) return { frames, tornStart: start };
      offset += payloadBytes;
      if (lastBlock) break;
    }
    if (checksum) {
      if (buf.length - offset < 4) return { frames, tornStart: start };
      offset += 4;
    }
    frames.push({ start, end: offset });
  }
  return { frames };
}

// dsh 会话：JSONL append-only，默认 zstd 压缩（.jsonl.zstd）。
// 物理结构 = 串联的独立 zstd 帧：首帧只含 header 行，其后每帧一个追加批次；
// 帧可独立解码，故增量解析以"完整帧"为原子单位推进 offset（尾部残帧整帧暂缓）。
// ponytail: 依赖 Node ≥22.15 内置 zlib.zstdDecompressSync（零新依赖）；
// 若未来需要更大文件，可换流式解码并按帧缓存明文。
class DshSessionInspector {
  constructor(baseDir) {
    this.baseDir = baseDir || path.join(process.env.DSH_HOME || path.join(os.homedir(), '.dsh'), 'sessions');
    // 会话转写缓存：path -> {size, mtimeMs, sessionId, events, offset}
    // offset = 已解析的压缩字节数（总是停在帧边界），SSE 轮询只读其后追加的帧
    this._cache = new Map();
  }

  // ponytail: dsh 标准布局为 <root>/<--cwd编码-->/<session-id转义>/session.jsonl.zstd
  // （deepseek-harness persistence-jsonl 源码），但文件命名/转义规则未在本平台实测，
  // 故不直接拼路径，而是受限遍历 + 逐文件校验首帧 header.id 定位；
  // E2E（T10）若校准出确定路径规则，可改为 projectKey/encodeSegment 直算省去遍历。
  _collectCandidates() {
    const out = [];
    const walk = (dir, depth) => {
      if (depth > MAX_SCAN_DEPTH || out.length >= MAX_SCAN_FILES) return;
      let names;
      try { names = fs.readdirSync(dir); } catch (_) { return; }
      for (const name of names) {
        if (out.length >= MAX_SCAN_FILES) return;
        const p = path.join(dir, name);
        let st;
        try { st = fs.statSync(p); } catch (_) { continue; }
        if (st.isDirectory()) { walk(p, depth + 1); continue; }
        if (name.endsWith('.jsonl.zstd') || name.endsWith('.jsonl')) {
          out.push({ path: p, mtimeMs: st.mtimeMs });
        }
      }
    };
    walk(this.baseDir, 0);
    return out;
  }

  // 只读首帧取 header 行，避免为校验 header 全量解码大文件
  _readHeader(filePath) {
    try {
      if (filePath.endsWith('.jsonl.zstd')) {
        let buf = this._readPrefix(filePath, HEADER_READ_LIMIT);
        let scan = scanZstdFrames(buf);
        if (scan.frames.length === 0) {
          buf = fs.readFileSync(filePath); // 首帧超过读取上限（理论不会）→ 整读兜底
          scan = scanZstdFrames(buf);
          if (scan.frames.length === 0) return null;
        }
        const fr = scan.frames[0];
        const plain = zlib.zstdDecompressSync(buf.subarray(fr.start, fr.end)).toString('utf8');
        return JSON.parse(plain.split('\n')[0]);
      }
      const head = this._readPrefix(filePath, 8192).toString('utf8').split('\n')[0];
      return JSON.parse(head);
    } catch (_) { return null; } // ENOENT/坏帧/坏 JSON 等均视为该文件不可用
  }

  _readPrefix(filePath, limit) {
    const fd = fs.openSync(filePath, 'r');
    try {
      const size = fs.fstatSync(fd).size;
      const len = Math.min(size, limit);
      const buf = Buffer.alloc(len);
      const n = fs.readSync(fd, buf, 0, len, 0);
      return n === len ? buf : buf.subarray(0, n);
    } finally {
      fs.closeSync(fd);
    }
  }

  // 按 sessionKey（= header.id）匹配，最新 mtime 优先
  async resolveSession(sessionKey, taskDir) { // eslint-disable-line no-unused-vars
    if (!sessionKey) return { found: false };
    const candidates = this._collectCandidates();
    candidates.sort((a, b) => b.mtimeMs - a.mtimeMs);
    for (const c of candidates) {
      const head = this._readHeader(c.path);
      if (head && head.type === 'session' && head.id === sessionKey) {
        return { found: true, sessionId: head.id, path: c.path };
      }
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

  _parseLines(text, events) {
    for (const l of text.split('\n')) {
      if (!l.trim()) continue;
      try { events.push(JSON.parse(l)); } catch (_) { /* 容错 */ }
    }
  }

  // 解码完整帧并逐行解析；解压/校验失败即停（保留此前已确认事件）
  _decodeFrames(buf, frames, events) {
    let consumed = 0;
    for (const fr of frames) {
      let plain;
      try { plain = zlib.zstdDecompressSync(buf.subarray(fr.start, fr.end)); } catch (e) {
        // 完整帧解码失败：保留已确认事件并停在此处，告警避免静默卡死
        log.warn({ start: fr.start, end: fr.end, err: e.message }, 'dsh zstd 帧解码失败，增量解析暂停');
        break;
      }
      this._parseLines(plain.toString('utf8'), events);
      consumed = fr.end;
    }
    return consumed;
  }

  // 全量解析并建缓存。zstd：只消费完整帧，尾部残帧留给增量路径；
  // 完整帧内必为完整 JSONL 行（写入端保证），故无需 pi 的半行 remainder 机制
  _parseFull(r, st) {
    const events = [];
    let offset = st.size;
    if (r.path.endsWith('.jsonl.zstd')) {
      const buf = fs.readFileSync(r.path);
      const { frames } = scanZstdFrames(buf);
      offset = this._decodeFrames(buf, frames, events);
    } else {
      // compression:'none' 回退格式：明文按行解析
      this._parseLines(fs.readFileSync(r.path, 'utf8'), events);
    }
    const entry = { size: st.size, mtimeMs: st.mtimeMs, sessionId: r.sessionId, events, offset };
    this._setCache(r.path, entry);
    return entry;
  }

  // 增量：只读 offset 之后新追加的完整帧；残帧不推进 offset，下轮再试
  _parseAppend(cached, r, st) {
    if (!r.path.endsWith('.jsonl.zstd')) return this._parseFull(r, st);
    let buf;
    const fd = fs.openSync(r.path, 'r');
    try {
      const len = st.size - cached.offset;
      buf = Buffer.alloc(len);
      const n = fs.readSync(fd, buf, 0, len, cached.offset);
      if (n < len) buf = buf.subarray(0, n);
    } finally {
      fs.closeSync(fd);
    }
    const { frames } = scanZstdFrames(buf);
    cached.offset += this._decodeFrames(buf, frames, cached.events);
    cached.size = st.size;
    cached.mtimeMs = st.mtimeMs;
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
    // size 增长 → 增量解析追加帧；截断/轮转（变小）或无缓存 → 全量重读
    const entry = (cached && st.size > cached.size)
      ? this._parseAppend(cached, r, st)
      : this._parseFull(r, st);
    return { sessionId: entry.sessionId, events: entry.events };
  }
}

// tool/call 的参数摘要：dsh 的 arguments 是模型原始 JSON 字符串，
// 优先取 command/path（对齐 pi），否则整体 stringify
function summarizeArgs(rawArgs) {
  if (typeof rawArgs !== 'string' || !rawArgs) return '';
  try {
    const parsed = JSON.parse(rawArgs);
    if (parsed && typeof parsed === 'object') {
      if (typeof parsed.command === 'string') return parsed.command;
      if (typeof parsed.path === 'string') return parsed.path;
      return JSON.stringify(parsed);
    }
    return rawArgs;
  } catch (_) { return rawArgs; }
}

// 监控面板摘要化：dsh SessionEvent → 结构化摘要，输出键集合与 pi 版完全一致
// （ts/type/label/detail），前端渲染零改动。
// 映射：assistant/message 内容块 → text / tool（tool-call 块）；tool/result → tool-result；
// turn/end → turn-end 终态标记。reasoning（对齐 pi 跳过 thinking）、assistant/chunk、
// user/message、step/turn-start、request/*、header 均跳过。
// ponytail: 独立 tool/call 事件刻意不映射——其内容与 assistant/message 的 tool-call 块重复，
// 双映射会在面板重复计数；若实测发现某部署 assistant/message 不带 tool-call 块再补映射。
// ponytail: packed 行（text-chunks/reasoning-chunks/tool-call-chunks，≥3 个连续
// assistant/chunk 的压缩存储行）首期不解包——它们只承载流式增量、摘要用不上；
// 需要逐 token 回放时再接 decodeStorageRecord 语义（见 dsh-session chunk-rows）。
// 截断阈值与 pi 对齐：tool arguments 80、text 200、toolResult 120；截尾 limit 条
function summarizeEvents(events, limit = 50) {
  const out = [];
  for (const evt of Array.isArray(events) ? events : []) {
    if (!evt || typeof evt.type !== 'string') continue;
    const ts = typeof evt.time === 'number' ? evt.time : null;
    if (evt.type === 'assistant/message') {
      const msg = evt.data && evt.data.message;
      const content = msg && Array.isArray(msg.content) ? msg.content : [];
      for (const block of content) {
        if (!block || typeof block !== 'object') continue;
        if (block.type === 'text' && block.text) {
          out.push({ ts, type: 'text', label: String(block.text).slice(0, 200) });
        } else if (block.type === 'tool-call') {
          out.push({
            ts, type: 'tool',
            label: String(block.name || 'tool'),
            detail: String(summarizeArgs(block.arguments)).slice(0, 80)
          });
        }
      }
    } else if (evt.type === 'tool/result') {
      const d = evt.data || {};
      const trb = d.message && Array.isArray(d.message.content) ? d.message.content[0] : null;
      const inner = trb && Array.isArray(trb.content) ? trb.content : [];
      const text = inner.filter((b) => b && b.type === 'text').map((b) => b.text || '').join('');
      const isError = !!d.error || !!(trb && trb.isError);
      out.push({ ts, type: 'tool-result', label: isError ? 'error' : 'ok', detail: String(text).slice(0, 120) });
    } else if (evt.type === 'turn/end') {
      const reason = evt.data && evt.data.reason;
      out.push({ ts, type: 'turn-end', label: String(reason && reason.kind ? reason.kind : 'end') });
    }
  }
  return out.slice(-limit);
}

module.exports = DshSessionInspector;
module.exports.summarizeEvents = summarizeEvents;
module.exports.scanZstdFrames = scanZstdFrames; // 供单测直接校验帧边界解析
