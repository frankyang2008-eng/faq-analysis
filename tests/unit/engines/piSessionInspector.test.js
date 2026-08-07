'use strict';
const fs = require('fs');
const os = require('os');
const path = require('path');
const PiSessionInspector = require('../../../src/services/agentEngine/PiSessionInspector');

describe('encodeCwd（S0 实测样本）', () => {
  test('/private/tmp → --private-tmp--', () => {
    expect(PiSessionInspector.encodeCwd('/private/tmp')).toBe('--private-tmp--');
  });
  test('项目路径样本', () => {
    expect(PiSessionInspector.encodeCwd('/Users/f.x/Desktop/work/dev_proj/p')).toBe('--Users-f-x-Desktop-work-dev_proj-p--');
  });
});

describe('resolveSession', () => {
  test('按文件名后缀匹配并校验首行 id', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-insp-'));
    const cwdDir = path.join(dir, '--app-data-tasks-t1--');
    fs.mkdirSync(cwdDir);
    const key = 'faq:t1:123-abcdefgh';
    fs.writeFileSync(path.join(cwdDir, `2026-08-06T15-00-00-000Z_${key}.jsonl`),
      JSON.stringify({ type: 'session', id: key, cwd: '/app/data/tasks/t1' }) + '\n');
    const insp = new PiSessionInspector(dir);
    const r = await insp.resolveSession(key, '/app/data/tasks/t1');
    expect(r.found).toBe(true);
    expect(r.sessionId).toBe(key);
  });

  test('无匹配返回 found:false', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-insp-'));
    const insp = new PiSessionInspector(dir);
    const r = await insp.resolveSession('faq:none:1-x', '/app/data/tasks/t1');
    expect(r.found).toBe(false);
  });

  test('坏首行文件不抛错且继续匹配后续正确文件', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-insp-'));
    const cwdDir = path.join(dir, '--app-data-tasks-t9--');
    fs.mkdirSync(cwdDir);
    const key = 'faq:t9:7-badhead';
    // 同后缀两个文件：前者首行坏 JSON，后者正确
    fs.writeFileSync(path.join(cwdDir, `2026-08-06T14-00-00-000Z_${key}.jsonl`),
      '{broken-json\n');
    fs.writeFileSync(path.join(cwdDir, `2026-08-06T15-00-00-000Z_${key}.jsonl`),
      JSON.stringify({ type: 'session', id: key, cwd: '/app/data/tasks/t9' }) + '\n');
    const insp = new PiSessionInspector(dir);
    const r = await insp.resolveSession(key, '/app/data/tasks/t9');
    expect(r.found).toBe(true);
    expect(r.sessionId).toBe(key);
  });
});

describe('getTranscript', () => {
  test('读取全部 message 事件', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-insp-'));
    const cwdDir = path.join(dir, '--tmp-t--');
    fs.mkdirSync(cwdDir);
    const key = 'faq:t2:1-x';
    const p = path.join(cwdDir, `2026-08-06T15-00-00-000Z_${key}.jsonl`);
    fs.writeFileSync(p, [
      { type: 'session', id: key },
      { type: 'message', message: { role: 'user' } },
      { type: 'message', message: { role: 'assistant' } }
    ].map((l) => JSON.stringify(l)).join('\n'));
    const insp = new PiSessionInspector(dir);
    const { events } = await insp.getTranscript(key, '/tmp/t');
    expect(events).toHaveLength(3);
  });

  test('size 变化触发重读；未变化命中缓存返回同引用', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-insp-'));
    const cwdDir = path.join(dir, '--tmp-tc--');
    fs.mkdirSync(cwdDir);
    const key = 'faq:tc:1-x';
    const p = path.join(cwdDir, `2026-08-06T15-00-00-000Z_${key}.jsonl`);
    fs.writeFileSync(p, [
      { type: 'session', id: key },
      { type: 'message', n: 1 }
    ].map((l) => JSON.stringify(l)).join('\n') + '\n');
    // 固定 mtime（整秒，stat 回填无损），后续用它区分"仅 size 变化"
    const pinned = new Date('2026-01-02T03:04:05Z');
    fs.utimesSync(p, pinned, pinned);
    const insp = new PiSessionInspector(dir);
    const r1 = await insp.getTranscript(key, '/tmp/tc');
    expect(r1.events).toHaveLength(2);
    // 追加新行但 mtime 保持不变 → size 变化应触发重读
    fs.appendFileSync(p, JSON.stringify({ type: 'message', n: 2 }) + '\n');
    fs.utimesSync(p, pinned, pinned);
    const r2 = await insp.getTranscript(key, '/tmp/tc');
    expect(r2.events).toHaveLength(3);
    expect(r2.events[2]).toEqual({ type: 'message', n: 2 });
    // 文件未变再读 → 缓存命中，返回同一数组引用
    const r3 = await insp.getTranscript(key, '/tmp/tc');
    expect(r3.events).toBe(r2.events);
  });

  test('追加行增量可见；无尾换行半行经 remainder 跨次衔接补全', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-insp-'));
    const cwdDir = path.join(dir, '--tmp-ti--');
    fs.mkdirSync(cwdDir);
    const key = 'faq:ti:1-x';
    const p = path.join(cwdDir, `2026-08-06T15-00-00-000Z_${key}.jsonl`);
    fs.writeFileSync(p, [
      { type: 'session', id: key },
      { type: 'message', n: 1 }
    ].map((l) => JSON.stringify(l)).join('\n') + '\n');
    const insp = new PiSessionInspector(dir);
    const r1 = await insp.getTranscript(key, '/tmp/ti');
    expect(r1.events).toHaveLength(2);
    // 追加完整新事件行 → 增量路径可见
    fs.appendFileSync(p, JSON.stringify({ type: 'message', n: 2 }) + '\n');
    const r2 = await insp.getTranscript(key, '/tmp/ti');
    expect(r2.events).toHaveLength(3);
    expect(r2.events[2]).toEqual({ type: 'message', n: 2 });
    // 写不带尾换行的半行 → 不完整行进 remainder，不计入事件
    fs.appendFileSync(p, '{"type":"message","n":');
    const r3 = await insp.getTranscript(key, '/tmp/ti');
    expect(r3.events).toHaveLength(3);
    // 补全该行并加换行 → remainder 衔接，事件出现
    fs.appendFileSync(p, '3}\n');
    const r4 = await insp.getTranscript(key, '/tmp/ti');
    expect(r4.events).toHaveLength(4);
    expect(r4.events[3]).toEqual({ type: 'message', n: 3 });
  });

  test('文件被重写为更短内容（截断/轮转）触发全量重读自愈', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-insp-'));
    const cwdDir = path.join(dir, '--tmp-tt--');
    fs.mkdirSync(cwdDir);
    const key = 'faq:tt:1-x';
    const p = path.join(cwdDir, `2026-08-06T15-00-00-000Z_${key}.jsonl`);
    fs.writeFileSync(p, [
      { type: 'session', id: key },
      { type: 'message', n: 1 },
      { type: 'message', n: 2 }
    ].map((l) => JSON.stringify(l)).join('\n') + '\n');
    const insp = new PiSessionInspector(dir);
    const r1 = await insp.getTranscript(key, '/tmp/tt');
    expect(r1.events).toHaveLength(3);
    // 重写为更短内容 → size 变小走全量重读分支
    fs.writeFileSync(p, JSON.stringify({ type: 'session', id: key }) + '\n');
    const r2 = await insp.getTranscript(key, '/tmp/tt');
    expect(r2.events).toHaveLength(1);
    expect(r2.events[0]).toEqual({ type: 'session', id: key });
  });
});
