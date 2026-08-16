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
