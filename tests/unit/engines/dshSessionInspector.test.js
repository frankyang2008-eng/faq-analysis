'use strict';
const fs = require('fs');
const os = require('os');
const path = require('path');
const zlib = require('zlib');
const DshSessionInspector = require('../../../src/services/agentEngine/DshSessionInspector');

// dsh 默认 zstd 压缩且带校验和（与 deepseek-harness CHECKSUM_OPTIONS 对齐）
const CHECKSUM = { params: { [zlib.constants.ZSTD_c_checksumFlag]: 1 } };
const frame = (text) => zlib.zstdCompressSync(Buffer.from(text, 'utf8'), CHECKSUM);
const line = (obj) => JSON.stringify(obj) + '\n';

const header = (id, cwd) => ({
  type: 'session', version: 0, id, createdAt: 1700000000000,
  ...(cwd ? { cwd } : {}), delegationDepth: 0
});

// 在 baseDir 下的嵌套目录写一个会话文件，frames 为逐帧的逻辑 JSONL 文本
function writeSession(baseDir, relPath, frameTexts) {
  const filePath = path.join(baseDir, relPath);
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, Buffer.concat(frameTexts.map(frame)));
  return filePath;
}

describe('resolveSession（zstd 帧 + 首帧 header 校验）', () => {
  test('递归发现并按 header.id 命中', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-insp-'));
    const key = 'faq:d1:1-abcdef';
    writeSession(dir, path.join('--app-data-tasks-d1--', 'sess', 'session.jsonl.zstd'),
      [line(header(key, '/app/data/tasks/d1'))]);
    const insp = new DshSessionInspector(dir);
    const r = await insp.resolveSession(key, '/app/data/tasks/d1');
    expect(r.found).toBe(true);
    expect(r.sessionId).toBe(key);
    expect(r.path.endsWith('session.jsonl.zstd')).toBe(true);
  });

  test('无匹配返回 found:false', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-insp-'));
    const insp = new DshSessionInspector(dir);
    const r = await insp.resolveSession('faq:none:1-x', '/app/data/tasks/x');
    expect(r.found).toBe(false);
  });

  test('多个候选按最新 mtime 优先', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-insp-'));
    const key = 'faq:d2:9-multi';
    const oldP = writeSession(dir, path.join('old', 'session.jsonl.zstd'), [line(header(key))]);
    const newP = writeSession(dir, path.join('new', 'session.jsonl.zstd'), [line(header(key))]);
    const t0 = new Date('2026-01-01T00:00:00Z');
    const t1 = new Date('2026-06-01T00:00:00Z');
    fs.utimesSync(oldP, t0, t0);
    fs.utimesSync(newP, t1, t1);
    const insp = new DshSessionInspector(dir);
    const r = await insp.resolveSession(key, '/x');
    expect(r.found).toBe(true);
    expect(r.path).toBe(newP);
  });

  test('坏 header 文件跳过且继续匹配后续正确文件', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-insp-'));
    const key = 'faq:d3:7-badhead';
    writeSession(dir, path.join('a', 'session.jsonl.zstd'), [line({ type: 'session', id: 'other' })]);
    const goodP = writeSession(dir, path.join('b', 'session.jsonl.zstd'), [line(header(key))]);
    const insp = new DshSessionInspector(dir);
    const r = await insp.resolveSession(key, '/x');
    expect(r.found).toBe(true);
    expect(r.path).toBe(goodP);
  });
});

describe('getTranscript（增量帧解析）', () => {
  test('读取 header + 全部事件', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-insp-'));
    const key = 'faq:t1:1-read';
    writeSession(dir, path.join('p', 'session.jsonl.zstd'), [
      line(header(key)),
      line({ type: 'turn/start', seq: 0, time: 1, data: { turn: 1 } }),
      line({ type: 'assistant/message', seq: 1, time: 2, data: { turn: 1, step: 1, message: { role: 'assistant', content: [] } } })
    ]);
    const insp = new DshSessionInspector(dir);
    const { sessionId, events } = await insp.getTranscript(key, '/x');
    expect(sessionId).toBe(key);
    expect(events).toHaveLength(3); // header + 2 事件
    expect(events[0].type).toBe('session');
  });

  test('增量解析：两次调用只前进 offset，不重复不丢', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-insp-'));
    const key = 'faq:t2:1-incr';
    const p = writeSession(dir, path.join('p', 'session.jsonl.zstd'), [
      line(header(key)),
      line({ type: 'turn/start', seq: 0, time: 1, data: { turn: 1 } })
    ]);
    const insp = new DshSessionInspector(dir);
    const r1 = await insp.getTranscript(key, '/x');
    expect(r1.events).toHaveLength(2);
    const offsetAfter1 = insp._cache.get(p).offset;
    expect(offsetAfter1).toBe(fs.statSync(p).size);

    // 追加一个完整帧 → 增量路径只读 offset 之后的字节
    fs.appendFileSync(p, frame(line({ type: 'turn/end', seq: 1, time: 2, data: { turn: 1, reason: { kind: 'completed' } } })));
    const r2 = await insp.getTranscript(key, '/x');
    expect(r2.events).toHaveLength(3);
    expect(r2.events[2].type).toBe('turn/end');
    const offsetAfter2 = insp._cache.get(p).offset;
    expect(offsetAfter2).toBeGreaterThan(offsetAfter1);
    expect(offsetAfter2).toBe(fs.statSync(p).size);

    // 文件未变再读 → 缓存命中，返回同一数组引用
    const r3 = await insp.getTranscript(key, '/x');
    expect(r3.events).toBe(r2.events);
  });

  test('尾部残帧（写到一半）暂不计入，补全后可见', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-insp-'));
    const key = 'faq:t3:1-torn';
    const p = writeSession(dir, path.join('p', 'session.jsonl.zstd'), [
      line(header(key)),
      line({ type: 'turn/start', seq: 0, time: 1, data: { turn: 1 } })
    ]);
    const insp = new DshSessionInspector(dir);
    const r1 = await insp.getTranscript(key, '/x');
    expect(r1.events).toHaveLength(2);
    const sizeBefore = fs.statSync(p).size;
    // 追加一个"残缺帧"（截掉末尾几字节）→ 结构不完整，本轮不解析、不推进 offset
    const full = frame(line({ type: 'step/end', seq: 1, time: 2, data: { turn: 1, step: 1 } }));
    fs.appendFileSync(p, full.subarray(0, full.length - 3));
    const r2 = await insp.getTranscript(key, '/x');
    expect(r2.events).toHaveLength(2);
    expect(insp._cache.get(p).offset).toBe(sizeBefore);
  });

  test('文件被截断/轮转（变小）触发全量重读自愈', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-insp-'));
    const key = 'faq:t4:1-trunc';
    const p = writeSession(dir, path.join('p', 'session.jsonl.zstd'), [
      line(header(key)),
      line({ type: 'turn/start', seq: 0, time: 1, data: { turn: 1 } }),
      line({ type: 'step/end', seq: 1, time: 2, data: { turn: 1, step: 1 } })
    ]);
    const insp = new DshSessionInspector(dir);
    const r1 = await insp.getTranscript(key, '/x');
    expect(r1.events).toHaveLength(3);
    // 重写为更短内容 → size 变小走全量重读分支
    fs.writeFileSync(p, Buffer.concat([frame(line(header(key)))]));
    const r2 = await insp.getTranscript(key, '/x');
    expect(r2.events).toHaveLength(1);
    expect(r2.events[0].type).toBe('session');
  });

  test('文件不存在返回空消息数组', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-insp-'));
    const insp = new DshSessionInspector(dir);
    const r = await insp.getTranscript('faq:absent:1-x', '/x');
    expect(r.sessionId).toBeNull();
    expect(r.events).toEqual([]);
  });
});

describe('RFC 8878 FCS 字段长度（flag 0/1/2 → 1/2/4 字节）', () => {
  // Node 编码器按输入大小选 flag：≤255B→0、256B~64KB→1、≥64KB→2
  // 曾有误判"flag 1/2/3 → 1/2/4 字节"的审查意见，此用例钉住 RFC 真实语义防复发
  const { scanZstdFrames } = DshSessionInspector;
  const text = (n) => Buffer.alloc(n, 97).toString();

  test.each([
    [0, text(200)],   // FCS 1 字节（single-segment）
    [1, text(300)],   // FCS 2 字节
    [2, text(70000)]  // FCS 4 字节
  ])('flag=%i 帧边界精确、无 torn', (expectedFlag, s) => {
    const b = frame(s);
    expect(b.readUInt8(4) >>> 6).toBe(expectedFlag); // 前置：确为该 flag
    expect(scanZstdFrames(b)).toEqual({ frames: [{ start: 0, end: b.length }] });
  });

  test('三种 flag 帧串联逐帧前进到缓冲末尾', () => {
    const buf = Buffer.concat([frame(text(200)), frame(text(300)), frame(text(70000))]);
    const { frames, tornStart } = scanZstdFrames(buf);
    expect(frames).toHaveLength(3);
    expect(tornStart).toBeUndefined();
    expect(frames[2].end).toBe(buf.length);
  });
});

describe('完整但损坏的帧', () => {
  test('不抛错、保留已有事件、不推进 offset 且告警', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-insp-'));
    const key = 'faq:t5:1-corrupt';
    const f1 = frame(line(header(key)));
    const f2 = frame(line({ type: 'turn/start', seq: 0, time: 1, data: { turn: 1 } }));
    f2[f2.length - 1] ^= 0xff; // 破坏尾部校验和：结构仍完整，解码必败
    const p = path.join(dir, 'p', 'session.jsonl.zstd');
    fs.mkdirSync(path.dirname(p), { recursive: true });
    fs.writeFileSync(p, Buffer.concat([f1, f2]));

    // pino 子 logger 无法从根 spy，改用模块 mock 注入假 logger
    const warnSpy = jest.fn();
    jest.resetModules();
    jest.doMock('../../../src/utils/logger', () => ({ createLogger: () => ({ warn: warnSpy }) }));
    try {
      const Insp = require('../../../src/services/agentEngine/DshSessionInspector');
      const insp = new Insp(dir);
      const r = await insp.getTranscript(key, '/x');
      expect(r.events).toHaveLength(1); // 仅 header，坏帧事件未混入
      expect(insp._cache.get(p).offset).toBe(f1.length); // 停在坏帧前，未卡前也未越过
      expect(warnSpy).toHaveBeenCalled();
    } finally {
      jest.dontMock('../../../src/utils/logger');
      jest.resetModules();
    }
  });
});

describe('DSH_HOME 环境变量定位', () => {
  test('未传 baseDir 时读取 $DSH_HOME/sessions', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-home-'));
    const prev = process.env.DSH_HOME;
    process.env.DSH_HOME = root;
    try {
      const key = 'faq:env:1-home';
      writeSession(path.join(root, 'sessions'), path.join('p', 'session.jsonl.zstd'), [line(header(key))]);
      const insp = new DshSessionInspector();
      const r = await insp.resolveSession(key, '/x');
      expect(r.found).toBe(true);
      expect(r.sessionId).toBe(key);
    } finally {
      if (prev === undefined) delete process.env.DSH_HOME; else process.env.DSH_HOME = prev;
    }
  });
});
