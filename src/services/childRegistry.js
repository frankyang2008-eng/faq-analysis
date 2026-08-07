'use strict';

// 共享子进程注册表：taskId -> ChildProcess。两个引擎共用，abortTask 不再访问引擎内部 Map。
const children = new Map();

function register(taskId, child) {
  children.set(taskId, child);
}

function unregister(taskId) {
  children.delete(taskId);
}

function get(taskId) {
  return children.get(taskId);
}

function abort(taskId) {
  const child = children.get(taskId);
  if (!child) return false;
  child.kill('SIGTERM');
  setTimeout(() => { if (!child.killed) child.kill('SIGKILL'); }, 5000);
  return true;
}

function listRunning() {
  return Array.from(children.keys());
}

module.exports = { register, unregister, get, abort, listRunning };
