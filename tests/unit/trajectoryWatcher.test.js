'use strict';

const path = require('path');
const fs = require('fs');
const os = require('os');

const trajectoryWatcher = require('../../src/services/trajectoryWatcher');

describe('TrajectoryWatcher', () => {
  let tempDir;
  beforeEach(() => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'traj-test-'));
  });
  afterEach(() => {
    if (tempDir && fs.existsSync(tempDir)) {
      fs.rmSync(tempDir, { recursive: true, force: true });
    }
  });

  /* -------------------- classifyTerminal -------------------- */
  describe('classifyTerminal()', () => {
    test('status=success 返回 success 分类', () => {
      const r = trajectoryWatcher.classifyTerminal({ status: 'success' }, null);
      expect(r.category).toBe('success');
    });

    test('status=interrupted 返回 interrupted', () => {
      const r = trajectoryWatcher.classifyTerminal({ status: 'interrupted' }, null);
      expect(r.category).toBe('interrupted');
    });

    test('aborted=true 返回 aborted', () => {
      const r = trajectoryWatcher.classifyTerminal({ status: 'error', aborted: true }, null);
      expect(r.category).toBe('aborted');
    });

    test('externalAbort=true 返回 aborted', () => {
      const r = trajectoryWatcher.classifyTerminal({ status: 'error', externalAbort: true }, null);
      expect(r.category).toBe('aborted');
    });

    test('timedOut=true 返回 timeout', () => {
      const r = trajectoryWatcher.classifyTerminal({ status: 'error', timedOut: true }, null);
      expect(r.category).toBe('timeout');
    });

    test('lastStopReason=length 返回 length-truncated（最重要场景）', () => {
      const data = {
        status: 'error',
        terminalError: 'non_deliverable_terminal_turn',
        aborted: false,
        timedOut: false
      };
      const r = trajectoryWatcher.classifyTerminal(data, 'length');
      // 关键 KPI K1：length 截断必须能被识别
      expect(r.category).toBe('length-truncated');
      expect(r.reason).toContain('length');
    });

    test('terminalError=non_deliverable_terminal_turn 但 stopReason=null 返回 non-deliverable', () => {
      const data = {
        status: 'error',
        terminalError: 'non_deliverable_terminal_turn',
        aborted: false,
        timedOut: false
      };
      const r = trajectoryWatcher.classifyTerminal(data, null);
      expect(r.category).toBe('non-deliverable');
    });

    test('未知 error 兜底返回 unknown-error', () => {
      const r = trajectoryWatcher.classifyTerminal({ status: 'error' }, null);
      expect(r.category).toBe('unknown-error');
    });
  });

  /* -------------------- summarizeFile -------------------- */
  describe('summarizeFile()', () => {
    test('文件不存在返回 found=false', () => {
      const r = trajectoryWatcher.summarizeFile(path.join(tempDir, 'no-such-file.jsonl'));
      expect(r.found).toBe(false);
    });

    test('真实失败 fixture（length 截断 + non_deliverable）能被正确分类', () => {
      // 使用本会话采样的真实 trajectory（4bbf6350，第一次 attempt 失败、第二次成功）
      const fixture = path.join(__dirname, '../fixtures/trajectories/sample-mixed.jsonl');
      if (!fs.existsSync(fixture)) {
        // 跳过：fixture 缺失（CI 环境可能未拉取）
        console.warn('Fixture not present, skipping live trajectory test');
        return;
      }
      const r = trajectoryWatcher.summarizeFile(fixture);
      expect(r.found).toBe(true);
      expect(r.eventCount).toBeGreaterThan(0);
      expect(r.terminal).toBeDefined();
      // 这份 fixture 的"最后一次 session.ended"是 success（第二次重试成功）
      // 但事件流里前面 attempt 是失败的，summarizeFile 只关心最后状态
      expect(r.terminal.category).toBe('success');
    });

    test('合成失败 trajectory 能正确分类为 length-truncated', () => {
      // 构造一个简化的 trajectory：model.completed (stopReason=length) + session.ended(error,non_deliverable)
      const file = path.join(tempDir, 'fail.jsonl');
      const events = [
        {
          type: 'session.started',
          ts: '2026-06-13T10:00:00.000Z',
          sessionKey: 'agent:test:faq:task-001:1',
          data: {}
        },
        {
          type: 'model.completed',
          ts: '2026-06-13T10:00:30.000Z',
          sessionKey: 'agent:test:faq:task-001:1',
          data: {
            messagesSnapshot: [
              { role: 'user', content: [] },
              { role: 'assistant', stopReason: 'length', content: [] }
            ],
            assistantTexts: []
          }
        },
        {
          type: 'session.ended',
          ts: '2026-06-13T10:00:31.000Z',
          sessionKey: 'agent:test:faq:task-001:1',
          data: {
            status: 'error',
            terminalError: 'non_deliverable_terminal_turn',
            aborted: false,
            timedOut: false
          }
        }
      ];
      fs.writeFileSync(file, events.map(e => JSON.stringify(e)).join('\n'));
      const r = trajectoryWatcher.summarizeFile(file);
      expect(r.found).toBe(true);
      // 关键 KPI K1：length 截断识别
      expect(r.terminal.category).toBe('length-truncated');
      expect(r.terminal.stopReason).toBe('length');
    });

    test('只有 session.started 没 session.ended 返回 terminal=null', () => {
      const file = path.join(tempDir, 'pending.jsonl');
      fs.writeFileSync(file, JSON.stringify({ type: 'session.started', sessionKey: 'k' }));
      const r = trajectoryWatcher.summarizeFile(file);
      expect(r.found).toBe(true);
      expect(r.terminal).toBeNull();
    });
  });

  /* -------------------- watch (live tail) -------------------- */
  describe('watch()', () => {
    test('文件出现后立即处理已有内容并触发 terminal 事件', (done) => {
      const file = path.join(tempDir, 'live.jsonl');
      // 先写入完整内容
      const events = [
        { type: 'session.started', sessionKey: 'k1' },
        { type: 'model.completed', data: { messagesSnapshot: [{ role: 'assistant', stopReason: 'length' }], assistantTexts: [] } },
        { type: 'session.ended', ts: '2026-06-13T10:00:00.000Z', sessionKey: 'k1', data: { status: 'error', terminalError: 'non_deliverable_terminal_turn' } }
      ];
      fs.writeFileSync(file, events.map(e => JSON.stringify(e)).join('\n'));

      const w = trajectoryWatcher.watch({ trajectoryPath: file, taskId: 'task-001', maxWatchMs: 5000 });
      const start = Date.now();
      w.on('terminal', (terminal) => {
        const elapsed = Date.now() - start;
        // 关键 KPI K2：5 秒内必须识别终态（这里其实是亚秒级）
        expect(elapsed).toBeLessThan(2000);
        expect(terminal.category).toBe('length-truncated');
        expect(terminal.stopReason).toBe('length');
        w.close('test-finished');
        done();
      });
    });

    test('文件追加新事件时能持续处理（tail 模式）', (done) => {
      const file = path.join(tempDir, 'append.jsonl');
      // 先写头两个事件，watcher 启动后再 append 终态
      fs.writeFileSync(
        file,
        JSON.stringify({ type: 'session.started', sessionKey: 'k2' }) + '\n'
      );
      const w = trajectoryWatcher.watch({ trajectoryPath: file, taskId: 'task-002', maxWatchMs: 5000 });
      let terminalReceived = false;
      w.on('terminal', (terminal) => {
        terminalReceived = true;
        expect(terminal.category).toBe('success');
        w.close('test-finished');
        done();
      });
      // 600ms 后追加 success 终态（超过 watcher 的 500ms tail 间隔）
      setTimeout(() => {
        fs.appendFileSync(
          file,
          JSON.stringify({
            type: 'session.ended',
            ts: '2026-06-13T10:01:00.000Z',
            sessionKey: 'k2',
            data: { status: 'success' }
          }) + '\n'
        );
      }, 600);
      // 安全网：3 秒内必须 done
      setTimeout(() => {
        if (!terminalReceived) {
          w.close('test-timeout');
          done(new Error('watcher 未在 3 秒内识别 append 的终态'));
        }
      }, 3000);
    });

    test('文件不存在时不立即出错（等待文件出现）', (done) => {
      const file = path.join(tempDir, 'not-yet.jsonl');
      const w = trajectoryWatcher.watch({ trajectoryPath: file, taskId: 'task-003', maxWatchMs: 3000 });
      let errored = false;
      w.on('error', () => { errored = true; });
      // 1.5 秒内还不应该 error（默认 60s 超时）
      setTimeout(() => {
        expect(errored).toBe(false);
        w.close('test-finished');
        done();
      }, 1500);
    });

    test('解析失败行不会中断 watcher（容错）', (done) => {
      const file = path.join(tempDir, 'malformed.jsonl');
      // 写入：1 行垃圾 + 1 行有效 session.ended
      fs.writeFileSync(
        file,
        'this-is-not-json\n' +
        JSON.stringify({ type: 'session.ended', sessionKey: 'k4', data: { status: 'success' } }) + '\n'
      );
      const w = trajectoryWatcher.watch({ trajectoryPath: file, taskId: 'task-004', maxWatchMs: 3000 });
      w.on('terminal', (t) => {
        expect(t.category).toBe('success');
        w.close('test-finished');
        done();
      });
    });

    // ===================================================================
    // setImmediate 时序契约（补缺口4）
    // watch() 在文件已存在时，首次消化历史必须推迟到 setImmediate 内（L304-314），
    // 否则同步 processChunk 会在调用方 .on() 之前 emit，listener 收不到事件。
    // ===================================================================

    test('setImmediate 契约：watch() 返回的同步段内不 emit，terminal 在下一 tick 后触发', (done) => {
      const file = path.join(tempDir, 'immediate-contract.jsonl');
      fs.writeFileSync(file, JSON.stringify({
        type: 'session.ended', ts: 't1', sessionKey: 'k1', data: { status: 'success' }
      }) + '\n');

      let finished = false;
      let syncCheckpointPassed = false;
      const w = trajectoryWatcher.watch({ trajectoryPath: file, taskId: 'task-imm', maxWatchMs: 5000 });
      const safety = setTimeout(() => {
        if (finished) return;
        finished = true;
        w.close('test-timeout');
        done(new Error('terminal 未在 3s 内触发'));
      }, 3000);
      w.on('terminal', (t) => {
        if (finished) return;
        finished = true;
        clearTimeout(safety);
        // emit 发生时，同步检查点（微任务）必然已过 → 证明 emit 在下一 tick 而非同步段
        expect(syncCheckpointPassed).toBe(true);
        expect(t.category).toBe('success');
        w.close('test-finished');
        done();
      });
      // 微任务在 setImmediate（宏任务/下一 tick）之前执行：此处 terminal 尚未 emit
      Promise.resolve().then(() => {
        expect(finished).toBe(false);
        syncCheckpointPassed = true;
      });
    });

    test('setImmediate 守卫：watch() 后立刻 close，回调内 if(closed) 早退，不 emit 不抛错', (done) => {
      const file = path.join(tempDir, 'close-before-emit.jsonl');
      fs.writeFileSync(file, JSON.stringify({
        type: 'session.ended', ts: 't1', sessionKey: 'k1', data: { status: 'success' }
      }) + '\n');

      let terminalCalled = false;
      let closeCalled = false;
      const w = trajectoryWatcher.watch({ trajectoryPath: file, taskId: 'task-close', maxWatchMs: 5000 });
      w.on('terminal', () => { terminalCalled = true; });
      w.on('close', () => { closeCalled = true; });
      // watch() 返回后立刻 close：setImmediate 回调尚未触发，closed=true
      w.close('cancelled-before-emit');
      expect(closeCalled).toBe(true); // close 同步 emit
      // 等 setImmediate 回调触发后，确认守卫 if(closed) return 生效：terminal 未 emit
      setImmediate(() => {
        setTimeout(() => {
          expect(terminalCalled).toBe(false);
          done();
        }, 100);
      });
    });

    test('watch 实时 tail：跨 chunk 传递 pendingLastStopReason，append 的 session.ended 用前序 stopReason 分类', (done) => {
      const file = path.join(tempDir, 'cross-chunk-tail.jsonl');
      // 初始只写 model.completed(stopReason=length)，无 session.ended → 消化历史不 emit terminal
      fs.writeFileSync(file, JSON.stringify({
        type: 'model.completed',
        data: { messagesSnapshot: [{ role: 'assistant', stopReason: 'length' }] }
      }) + '\n');

      let finished = false;
      const w = trajectoryWatcher.watch({ trajectoryPath: file, taskId: 'task-cross', maxWatchMs: 8000 });
      const safety = setTimeout(() => {
        if (finished) return;
        finished = true;
        w.close('test-timeout');
        done(new Error('watcher 未在 4s 内识别跨 chunk terminal'));
      }, 4000);
      w.on('terminal', (t) => {
        if (finished) return;
        finished = true;
        clearTimeout(safety);
        // append 的 session.ended 应借跨 chunk ctx 拿到 length → length-truncated
        expect(t.category).toBe('length-truncated');
        expect(t.stopReason).toBe('length');
        w.close('test-finished');
        done();
      });
      // 等 watch 消化历史 + startTailing 启动后（超过 TAIL_POLL_INTERVAL_MS=500），append session.ended
      setTimeout(() => {
        fs.appendFileSync(file, JSON.stringify({
          type: 'session.ended',
          ts: '2026-06-24T10:00:00.000Z',
          sessionKey: 'k1',
          data: { status: 'error', terminalError: 'non_deliverable_terminal_turn' }
        }) + '\n');
      }, 800);
    });
  });

  /* -------------------- findTrajectoryBySessionKey -------------------- */
  describe('parseChunk()', () => {
    test('解析多行 chunk，按 type 收集 events/modelCompleted/sessionEnded', () => {
      const chunk = [
        JSON.stringify({ type: 'model.completed', data: { messagesSnapshot: [] } }),
        JSON.stringify({ type: 'session.ended', ts: 't1', data: { status: 'success' }, sessionKey: 'k1' }),
        ''
      ].join('\n');
      const r = trajectoryWatcher.parseChunk(chunk, {});
      expect(r.events).toHaveLength(2);
      expect(r.modelCompleted).toHaveLength(1);
      expect(r.sessionEnded).toHaveLength(1);
    });

    test('model.completed 刷新 pendingLastStopReason 并写入 ctx', () => {
      const chunk = JSON.stringify({
        type: 'model.completed',
        data: { messagesSnapshot: [{ role: 'assistant', stopReason: 'length' }] }
      });
      const r = trajectoryWatcher.parseChunk(chunk, {});
      expect(r.ctx.pendingLastStopReason).toBe('length');
    });

    test('session.ended 触发 terminal，stopReason 来自同 attempt 的 model.completed', () => {
      const chunk = [
        JSON.stringify({ type: 'model.completed', data: { messagesSnapshot: [{ role: 'assistant', stopReason: 'length' }] } }),
        JSON.stringify({ type: 'session.ended', ts: 't1', data: { status: 'error', terminalError: 'non_deliverable_terminal_turn' }, sessionKey: 'k1' })
      ].join('\n');
      const r = trajectoryWatcher.parseChunk(chunk, {});
      expect(r.terminals).toHaveLength(1);
      expect(r.terminals[0].category).toBe('length-truncated');
      expect(r.terminals[0].stopReason).toBe('length');
      expect(r.terminals[0].sessionKey).toBe('k1');
    });

    test('session.ended 后 pendingLastStopReason 被重置（下一 attempt 刷新）', () => {
      const chunk = [
        JSON.stringify({ type: 'model.completed', data: { messagesSnapshot: [{ role: 'assistant', stopReason: 'length' }] } }),
        JSON.stringify({ type: 'session.ended', ts: 't1', data: { status: 'success' } })
      ].join('\n');
      const r = trajectoryWatcher.parseChunk(chunk, {});
      expect(r.ctx.pendingLastStopReason).toBeNull();
    });

    test('防重复：同 ts 或更早 ts 的 session.ended 不再触发 terminal', () => {
      const chunk = [
        JSON.stringify({ type: 'session.ended', ts: 't2', data: { status: 'success' } }),
        JSON.stringify({ type: 'session.ended', ts: 't1', data: { status: 'error', aborted: true } }) // 更早 ts
      ].join('\n');
      const r = trajectoryWatcher.parseChunk(chunk, { lastEmittedTerminalTs: null });
      expect(r.terminals).toHaveLength(1);
      expect(r.terminals[0].category).toBe('success');
    });

    test('跨 chunk 调用：ctx 传递 pendingLastStopReason 与 lastEmittedTerminalTs', () => {
      // chunk1: model.completed 设 stopReason
      const chunk1 = JSON.stringify({
        type: 'model.completed',
        data: { messagesSnapshot: [{ role: 'assistant', stopReason: 'length' }] }
      });
      const r1 = trajectoryWatcher.parseChunk(chunk1, {});
      // chunk2: session.ended 用 chunk1 的 ctx
      const chunk2 = JSON.stringify({ type: 'session.ended', ts: 't1', data: { status: 'error', terminalError: 'x' } });
      const r2 = trajectoryWatcher.parseChunk(chunk2, r1.ctx);
      expect(r2.terminals[0].category).toBe('length-truncated');
      expect(r2.terminals[0].stopReason).toBe('length');
    });

    test('非 JSON 行与无 type 行被容错跳过', () => {
      const chunk = [
        'not a json line',
        JSON.stringify({ noType: true }),
        JSON.stringify({ type: 'session.ended', ts: 't1', data: { status: 'success' } }),
        ''
      ].join('\n');
      const r = trajectoryWatcher.parseChunk(chunk, {});
      expect(r.events).toHaveLength(1);
      expect(r.sessionEnded).toHaveLength(1);
    });

    test('空字符串与 null 入参不抛错', () => {
      expect(() => trajectoryWatcher.parseChunk('', {})).not.toThrow();
      expect(() => trajectoryWatcher.parseChunk(null, {})).not.toThrow();
      const r = trajectoryWatcher.parseChunk('', {});
      expect(r.events).toEqual([]);
      expect(r.terminals).toEqual([]);
    });

    test('buildTerminalEmitPayload 组装载荷形状', () => {
      const payload = trajectoryWatcher.buildTerminalEmitPayload(
        { category: 'timeout', reason: '会话超时' },
        { sessionKey: 'k1', sessionId: 's1', data: { status: 'error' } },
        'length'
      );
      expect(payload).toMatchObject({
        category: 'timeout',
        reason: '会话超时',
        sessionKey: 'k1',
        sessionId: 's1',
        stopReason: 'length'
      });
      expect(payload.raw).toEqual({ sessionKey: 'k1', sessionId: 's1', data: { status: 'error' } });
    });
  });

  describe('findTrajectoryBySessionKey()', () => {
    test('能在子目录中找到包含 sessionKey 的文件', () => {
      const subDir = path.join(tempDir, 'sessions');
      fs.mkdirSync(subDir, { recursive: true });
      const target = path.join(subDir, 'abc.trajectory.jsonl');
      const sessionKey = 'agent:test:faq:task-XYZ:1234';
      fs.writeFileSync(target, JSON.stringify({ type: 'session.started', sessionKey }));
      // 加一个无关文件作为干扰
      fs.writeFileSync(path.join(subDir, 'other.jsonl'), JSON.stringify({ type: 'session.started', sessionKey: 'OTHER' }));
      const found = trajectoryWatcher.findTrajectoryBySessionKey(tempDir, sessionKey);
      expect(found).toBe(target);
    });

    test('找不到时返回 null（不抛错）', () => {
      const r = trajectoryWatcher.findTrajectoryBySessionKey(tempDir, 'NO-SUCH-KEY');
      expect(r).toBeNull();
    });
  });
});
