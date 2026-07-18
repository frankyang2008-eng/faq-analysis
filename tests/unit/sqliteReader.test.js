'use strict';

const path = require('path');
const fs = require('fs');
const os = require('os');
const { execFileSync } = require('child_process');

const sqliteReader = require('../../src/services/sqliteReader');

/**
 * 用 python3 造一个临时 SQLite 库作为 fixture（测试基础设施，非生产代码）。
 * 只在测试里用 python3 写库；生产 sqliteReader 只做只读。
 */
function buildFixtureDb(dbPath, statements) {
  // statements: (string | {sql, params})[]
  const normalized = statements.map((s) =>
    typeof s === 'string' ? { sql: s, params: [] } : { sql: s.sql, params: s.params || [] }
  );
  const script = [
    'import sqlite3, sys, json',
    `con = sqlite3.connect(${JSON.stringify(dbPath)})`,
    'for st in json.loads(sys.argv[1]):',
    '    con.execute(st["sql"], st["params"])',
    'con.commit()',
    'con.close()'
  ].join('\n');
  execFileSync('python3', ['-c', script, JSON.stringify(normalized)]);
}

describe('sqliteReader', () => {
  let tempDir;
  let dbPath;

  beforeEach(() => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sqlite-reader-test-'));
    dbPath = path.join(tempDir, 'test.sqlite');
  });

  afterEach(() => {
    if (tempDir && fs.existsSync(tempDir)) {
      fs.rmSync(tempDir, { recursive: true, force: true });
    }
  });

  describe('queryReadOnly()', () => {
    test('返回参数化查询命中的行（对象数组）', async () => {
      buildFixtureDb(dbPath, [
        'CREATE TABLE t (id INTEGER, name TEXT)',
        "INSERT INTO t VALUES (1, 'alice')",
        "INSERT INTO t VALUES (2, 'bob')"
      ]);

      const rows = await sqliteReader.queryReadOnly(
        dbPath,
        'SELECT id, name FROM t WHERE id = ? ORDER BY id',
        [2]
      );

      expect(rows).toEqual([{ id: 2, name: 'bob' }]);
    });

    test('无命中返回空数组', async () => {
      buildFixtureDb(dbPath, ['CREATE TABLE t (id INTEGER)']);
      const rows = await sqliteReader.queryReadOnly(dbPath, 'SELECT id FROM t', []);
      expect(rows).toEqual([]);
    });

    test('DB 文件不存在时 reject（只读模式不创建库）', async () => {
      await expect(
        sqliteReader.queryReadOnly(path.join(tempDir, 'missing.sqlite'), 'SELECT 1', [])
      ).rejects.toThrow();
    });

    test('只读模式：写语句被拒绝，不修改磁盘', async () => {
      buildFixtureDb(dbPath, ['CREATE TABLE t (id INTEGER)']);
      await expect(
        sqliteReader.queryReadOnly(dbPath, "INSERT INTO t VALUES (99)", [])
      ).rejects.toThrow();
    });
  });

  describe('readRuntimeEvents()', () => {
    // fixture schema 复刻 beta.2 实测 trajectory_runtime_events：
    //   列 session_id/seq/run_id/event_json/created_at，PK=(session_id, seq)。
    //   P0 已在服务器核对（2026-07-18）：seq 在 session 内全局单调，run_id 不入 PK →
    //   仅用 seq 做游标即正确，无需 (run_id, seq) 复合游标（推翻旧 M5 假设）。
    function seedRuntime(rows) {
      const stmts = [
        'CREATE TABLE trajectory_runtime_events (session_id TEXT, seq INTEGER, run_id TEXT, event_json TEXT, created_at INTEGER, PRIMARY KEY (session_id, seq))'
      ];
      for (const r of rows) {
        stmts.push({
          sql: 'INSERT INTO trajectory_runtime_events VALUES (?, ?, ?, ?, ?)',
          params: [r.session_id, r.seq, r.run_id || 'r1', JSON.stringify(r.event_json), r.created_at || 0]
        });
      }
      buildFixtureDb(dbPath, stmts);
    }

    test('cursor=null 返回该 session 全部事件，按 seq 有序 + 解析 event_json', async () => {
      seedRuntime([
        { session_id: 'A', seq: 0, event_json: { type: 'session.started' } },
        { session_id: 'A', seq: 1, event_json: { type: 'model.completed' } },
        { session_id: 'A', seq: 2, event_json: { type: 'session.ended' } },
        { session_id: 'B', seq: 0, event_json: { type: 'other.session' } }
      ]);

      const { events, cursor } = await sqliteReader.readRuntimeEvents(dbPath, 'A', null);

      expect(events.map((e) => e.type)).toEqual([
        'session.started',
        'model.completed',
        'session.ended'
      ]);
      expect(cursor).toEqual({ seq: 2 });
    });

    test('seq 游标：只取 seq 大于游标的增量事件', async () => {
      seedRuntime([
        { session_id: 'A', seq: 0, event_json: { type: 'a' } },
        { session_id: 'A', seq: 1, event_json: { type: 'b' } },
        { session_id: 'A', seq: 2, event_json: { type: 'c' } }
      ]);

      const { events, cursor } = await sqliteReader.readRuntimeEvents(dbPath, 'A', { seq: 0 });

      expect(events.map((e) => e.type)).toEqual(['b', 'c']);
      expect(cursor).toEqual({ seq: 2 });
    });

    test('无新事件时返回空数组并沿用旧游标', async () => {
      seedRuntime([
        { session_id: 'A', seq: 0, event_json: { type: 'a' } }
      ]);
      const { events, cursor } = await sqliteReader.readRuntimeEvents(dbPath, 'A', { seq: 0 });
      expect(events).toEqual([]);
      expect(cursor).toEqual({ seq: 0 });
    });
  });

  describe('readTranscriptEvents()', () => {
    // transcript_events：已终态化的历史事件，schema 无 run_id（PK=(session_id, seq)）。
    // 事件已是前端可直接渲染的形状（message / model_change / session）。
    function seedTranscript(rows) {
      const stmts = [
        'CREATE TABLE transcript_events (session_id TEXT, seq INTEGER, event_json TEXT, created_at INTEGER, PRIMARY KEY (session_id, seq))'
      ];
      for (const r of rows) {
        stmts.push({
          sql: 'INSERT INTO transcript_events VALUES (?, ?, ?, ?)',
          params: [r.session_id, r.seq, JSON.stringify(r.event), r.created_at || 0]
        });
      }
      buildFixtureDb(dbPath, stmts);
    }

    test('cursor=null 返回该 session 全部事件，按 seq 有序 + 解析 event_json', async () => {
      seedTranscript([
        { session_id: 'A', seq: 0, event: { type: 'session', version: 3 } },
        { session_id: 'A', seq: 1, event: { type: 'message', message: { role: 'user', content: '/status' } } },
        { session_id: 'A', seq: 2, event: { type: 'model_change', provider: 'x', modelId: 'y' } },
        { session_id: 'B', seq: 0, event: { type: 'session' } }
      ]);

      const { events, cursor } = await sqliteReader.readTranscriptEvents(dbPath, 'A', null);

      expect(events.map((e) => e.type)).toEqual(['session', 'message', 'model_change']);
      expect(cursor).toEqual({ seq: 2 });
    });

    test('seq 游标：只取 seq 大于游标的增量事件', async () => {
      seedTranscript([
        { session_id: 'A', seq: 0, event: { type: 'a' } },
        { session_id: 'A', seq: 1, event: { type: 'b' } },
        { session_id: 'A', seq: 2, event: { type: 'c' } }
      ]);

      const { events, cursor } = await sqliteReader.readTranscriptEvents(dbPath, 'A', { seq: 0 });

      expect(events.map((e) => e.type)).toEqual(['b', 'c']);
      expect(cursor).toEqual({ seq: 2 });
    });

    test('无命中返回空数组并沿用旧游标', async () => {
      seedTranscript([{ session_id: 'A', seq: 0, event: { type: 'a' } }]);
      const { events, cursor } = await sqliteReader.readTranscriptEvents(dbPath, 'A', { seq: 0 });
      expect(events).toEqual([]);
      expect(cursor).toEqual({ seq: 0 });
    });
  });
});
