'use strict';

const sessionStore = require('../../src/services/sessionStore');

describe('sessionStore.pollRuntimeOnce()', () => {
  // 注入 fake reader / statusFn，隔离 SQLite，专测编排逻辑（终态检测 + M7 空退出歧义）

  test('有新事件：透传事件并推进游标，未见 session.ended 则 done=false', async () => {
    const readEvents = async () => ({
      events: [
        { type: 'session.started' },
        { type: 'model.completed', data: { messagesSnapshot: [{ role: 'assistant', stopReason: 'stop' }] } }
      ],
      cursor: { runId: 'r1', seq: 1 }
    });

    const r = await sessionStore.pollRuntimeOnce({ readEvents, cursor: null });

    expect(r.events.map((e) => e.type)).toEqual(['session.started', 'model.completed']);
    expect(r.cursor).toEqual({ runId: 'r1', seq: 1 });
    expect(r.terminal).toBeNull();
    expect(r.done).toBe(false);
  });

  test('见到 session.ended(success)：产出 terminal 并 done=true', async () => {
    const readEvents = async () => ({
      events: [
        { type: 'model.completed', data: { messagesSnapshot: [{ role: 'assistant', stopReason: 'stop' }] } },
        { type: 'session.ended', data: { status: 'success', aborted: false, terminalError: null } }
      ],
      cursor: { runId: 'r1', seq: 5 }
    });

    const r = await sessionStore.pollRuntimeOnce({ readEvents, cursor: null });

    expect(r.done).toBe(true);
    expect(r.terminal.category).toBe('success');
  });

  test('session.ended(error)+stopReason=length：终态细分为 length-truncated', async () => {
    const readEvents = async () => ({
      events: [
        { type: 'model.completed', data: { messagesSnapshot: [{ role: 'assistant', stopReason: 'length' }] } },
        { type: 'session.ended', data: { status: 'error', aborted: false, terminalError: 'non_deliverable_terminal_turn' } }
      ],
      cursor: { runId: 'r1', seq: 9 }
    });

    const r = await sessionStore.pollRuntimeOnce({ readEvents, cursor: null });

    expect(r.done).toBe(true);
    expect(r.terminal.category).toBe('length-truncated');
  });

  test('M7 空退出 + 状态 running：继续轮询（done=false，游标不变）', async () => {
    const readEvents = async () => ({ events: [], cursor: { runId: 'r1', seq: 3 } });
    const getStatus = async () => 'running';

    const r = await sessionStore.pollRuntimeOnce({ readEvents, cursor: { runId: 'r1', seq: 3 }, getStatus });

    expect(r.events).toEqual([]);
    expect(r.done).toBe(false);
    expect(r.terminal).toBeNull();
    expect(r.cursor).toEqual({ runId: 'r1', seq: 3 });
  });

  test('M7 空退出 + 状态 done（runtime 已被 prune）：done=true，terminal 回落状态派生', async () => {
    const readEvents = async () => ({ events: [], cursor: null });
    const getStatus = async () => 'done';

    const r = await sessionStore.pollRuntimeOnce({ readEvents, cursor: null, getStatus });

    expect(r.done).toBe(true);
    expect(r.terminal.category).toBe('success');
    expect(r.terminal.source).toBe('status-fallback');
  });

  test('M7 空退出 + 状态 failed：done=true，terminal=unknown-error（粗粒度）', async () => {
    const readEvents = async () => ({ events: [], cursor: null });
    const getStatus = async () => 'failed';

    const r = await sessionStore.pollRuntimeOnce({ readEvents, cursor: null, getStatus });

    expect(r.done).toBe(true);
    expect(r.terminal.category).toBe('unknown-error');
    expect(r.terminal.source).toBe('status-fallback');
  });
});

describe('sessionStore.resolveDbPath()', () => {
  test('拼接 <baseDir>/<agentId>/agent/openclaw-agent.sqlite', () => {
    const p = sessionStore.resolveDbPath('faq-analysis-v2', '/home/node/.openclaw/agents');
    expect(p).toBe('/home/node/.openclaw/agents/faq-analysis-v2/agent/openclaw-agent.sqlite');
  });
});

describe('sessionStore.resolveSessionId()', () => {
  test('beta.5：优先命中 session_nodes（current_session_id）', async () => {
    const calls = [];
    const query = async (sql, params) => {
      calls.push({ sql, params });
      if (/session_nodes/.test(sql)) return [{ session_id: 'sid-nodes' }];
      return [{ session_id: 'sid-other' }];
    };
    const sid = await sessionStore.resolveSessionId('agent:faq-analysis-v2:main', { query });
    expect(sid).toBe('sid-nodes');
    expect(calls).toHaveLength(1);
    expect(calls[0].params).toEqual(['agent:faq-analysis-v2:main']);
  });

  test('session_nodes 未命中时回落 session_windows', async () => {
    const query = async (sql) => {
      if (/session_nodes/.test(sql)) return [];
      if (/session_windows/.test(sql)) return [{ session_id: 'sid-windows' }];
      return [];
    };
    const sid = await sessionStore.resolveSessionId('agent:x:y', { query });
    expect(sid).toBe('sid-windows');
  });

  test('beta.2/3 兼容：新表不存在（查询抛错）时回落 session_routes', async () => {
    const query = async (sql) => {
      if (/session_nodes|session_windows/.test(sql)) throw new Error('no such table');
      if (/session_routes/.test(sql)) return [{ session_id: 'sid-routes' }];
      return [];
    };
    const sid = await sessionStore.resolveSessionId('agent:faq-analysis-v2:main', { query });
    expect(sid).toBe('sid-routes');
  });

  test('session_routes 未命中时回落 sessions 表', async () => {
    const query = async (sql) => {
      if (/session_nodes|session_windows/.test(sql)) throw new Error('no such table');
      if (/session_routes/.test(sql)) return [];
      return [{ session_id: 'sid-sessions' }];
    };
    const sid = await sessionStore.resolveSessionId('agent:x:y', { query });
    expect(sid).toBe('sid-sessions');
  });

  test('所有候选都未命中返回 null', async () => {
    const query = async () => [];
    const sid = await sessionStore.resolveSessionId('agent:x:missing', { query });
    expect(sid).toBeNull();
  });

  test('所有候选查询全部抛错时返回 null（不向上抛）', async () => {
    const query = async () => { throw new Error('no such table'); };
    const sid = await sessionStore.resolveSessionId('agent:x:y', { query });
    expect(sid).toBeNull();
  });
});

describe('sessionStore.getTranscript()', () => {
  test('解析到 session_id 后读取历史事件', async () => {
    const query = async (sql) => (/session_routes/.test(sql) ? [{ session_id: 'sid1' }] : []);
    const readTranscript = async (sessionId) => {
      expect(sessionId).toBe('sid1');
      return { events: [{ type: 'message' }, { type: 'model_change' }], cursor: { seq: 1 } };
    };
    const r = await sessionStore.getTranscript('agent:a:b', { query, readTranscript });
    expect(r.sessionId).toBe('sid1');
    expect(r.events.map((e) => e.type)).toEqual(['message', 'model_change']);
  });

  test('session_id 无法解析：短路返回空，不调用 readTranscript', async () => {
    const query = async () => [];
    let called = false;
    const readTranscript = async () => { called = true; return { events: [] }; };
    const r = await sessionStore.getTranscript('agent:a:missing', { query, readTranscript });
    expect(r).toEqual({ sessionId: null, events: [] });
    expect(called).toBe(false);
  });
});
