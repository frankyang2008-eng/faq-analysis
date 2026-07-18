'use strict';

const { execFile } = require('child_process');
const log = require('../utils/logger').createLogger('sqliteReader');

/**
 * sqliteReader — 只读访问 OpenClaw 每 agent 会话库（openclaw-agent.sqlite）
 *
 * 设计约束（见 docs/plans/2026-07-18-session-sqlite-migration-plan.md §6）：
 *   - 只读：用 `file:<db>?mode=ro` URI 打开，绝不写；不阻塞在写的 gateway、不损坏 WAL
 *   - 零镜像改动：复用容器现成 python3 stdlib（sqlite3），不装 better-sqlite3 / sqlite3 CLI
 *   - 短开短闭：每次调用独立进程，用后即关
 *   - 强制超时：CLI 挂起不拖垮 HTTP worker
 */

const DEFAULT_TIMEOUT_MS = 5000;

// beta.2 schema 契约（P0 已在服务器实测 2026-07-18）：
//   trajectory_runtime_events(session_id, seq, run_id, event_json, created_at) — 实时运行期事件（L3）
//   transcript_events(session_id, seq, event_json, created_at)                 — 已终态化历史事件（L2）
//   两表 PK 均为 (session_id, seq)，seq 在同一 session 内全局单调递增 → 只需 seq 单游标。
const RUNTIME_TABLE = 'trajectory_runtime_events';
const TRANSCRIPT_TABLE = 'transcript_events';
const COL_SESSION_ID = 'session_id';
const COL_SEQ = 'seq';
const COL_EVENT_JSON = 'event_json';

// 只读查询用的 python 脚本：从 argv 读 dbPath / sql / params(JSON)，
// 以只读 URI 打开，输出 JSON 行数组到 stdout。任何异常非零退出 + stderr。
const READ_SCRIPT = `
import sqlite3, sys, json
db_path = sys.argv[1]
sql = sys.argv[2]
params = json.loads(sys.argv[3]) if len(sys.argv) > 3 and sys.argv[3] else []
uri = "file:" + db_path + "?mode=ro"
con = sqlite3.connect(uri, uri=True, timeout=2)
try:
    con.row_factory = sqlite3.Row
    cur = con.execute(sql, params)
    rows = [dict(r) for r in cur.fetchall()]
    sys.stdout.write(json.dumps(rows))
finally:
    con.close()
`;

/**
 * 执行一次只读参数化查询。
 * @param {string} dbPath - SQLite 库绝对路径
 * @param {string} sql - 参数化 SQL（用 ? 占位）
 * @param {Array} [params] - 参数数组
 * @param {object} [opts] - { timeout }
 * @returns {Promise<Array<object>>} 行对象数组
 */
function queryReadOnly(dbPath, sql, params = [], opts = {}) {
  const timeout = opts.timeout || DEFAULT_TIMEOUT_MS;
  return new Promise((resolve, reject) => {
    execFile(
      'python3',
      ['-c', READ_SCRIPT, dbPath, sql, JSON.stringify(params || [])],
      { encoding: 'utf-8', timeout, maxBuffer: 64 * 1024 * 1024 },
      (err, stdout, stderr) => {
        if (err) {
          const detail = (stderr || err.message || '').trim().slice(0, 500);
          log.warn({ dbPath, err: detail }, 'sqliteReader 只读查询失败');
          return reject(new Error(`sqliteReader query failed: ${detail}`));
        }
        try {
          resolve(JSON.parse(stdout || '[]'));
        } catch (parseErr) {
          reject(new Error(`sqliteReader 输出解析失败: ${parseErr.message}`));
        }
      }
    );
  });
}

/**
 * 通用：按 seq 单游标增量读取某 session 的事件表（session_id/seq/event_json）。
 *
 * 游标为何只需 seq（P0 校对结论）：这两张表 PK 均为 (session_id, seq)，seq 在同一
 * session 内全局单调递增（跨 run 也不重置），故 seq 单游标即可保证不漏读/不重放。
 *
 * @param {string} dbPath - openclaw-agent.sqlite 绝对路径
 * @param {string} table - 事件表名（trajectory_runtime_events / transcript_events）
 * @param {string} sessionId - 目标 session_id
 * @param {{seq: number}|null} [cursor] - 上次读到的位置；null=从头
 * @param {object} [opts] - { timeout }
 * @returns {Promise<{events: Array<object>, cursor: {seq}|null}>}
 */
async function readSeqEvents(dbPath, table, sessionId, cursor = null, opts = {}) {
  let sql =
    `SELECT ${COL_SEQ} AS seq, ${COL_EVENT_JSON} AS event_json ` +
    `FROM ${table} WHERE ${COL_SESSION_ID} = ?`;
  const params = [sessionId];

  if (cursor && cursor.seq != null) {
    sql += ` AND ${COL_SEQ} > ?`;
    params.push(cursor.seq);
  }
  sql += ` ORDER BY ${COL_SEQ}`;

  const rows = await queryReadOnly(dbPath, sql, params, opts);

  const events = [];
  let nextCursor = cursor || null;
  for (const row of rows) {
    try {
      events.push(JSON.parse(row.event_json));
    } catch (_) {
      // 单行解析失败不整体失败（容错未知/损坏行）
    }
    nextCursor = { seq: row.seq };
  }

  return { events, cursor: nextCursor };
}

/**
 * 读取某 session 的实时运行期事件（trajectory_runtime_events）。
 * 事件格式同旧 trajectory.jsonl（session.started / model.completed / session.ended …）。
 */
function readRuntimeEvents(dbPath, sessionId, cursor = null, opts = {}) {
  return readSeqEvents(dbPath, RUNTIME_TABLE, sessionId, cursor, opts);
}

/**
 * 读取某 session 的已终态化历史事件（transcript_events）。
 * 事件已是前端可直接渲染的形状（message / model_change / session …），无需再适配。
 */
function readTranscriptEvents(dbPath, sessionId, cursor = null, opts = {}) {
  return readSeqEvents(dbPath, TRANSCRIPT_TABLE, sessionId, cursor, opts);
}

module.exports = { queryReadOnly, readRuntimeEvents, readTranscriptEvents, _internal: { READ_SCRIPT } };
