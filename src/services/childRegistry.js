'use strict';

const log = require('../utils/logger').createLogger('childRegistry');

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
  log.info({ taskId }, 'abort: 发送 SIGTERM');
  child.kill('SIGTERM');
  // killed 仅表示信号已发出，须用 exitCode/signalCode 判进程是否真正退出
  const timer = setTimeout(() => {
    if (child.exitCode === null && child.signalCode === null) {
      log.warn({ taskId }, 'abort: 5s 内未退出，升级 SIGKILL');
      child.kill('SIGKILL');
    }
  }, 5000);
  if (timer.unref) timer.unref();
  return true;
}

function listRunning() {
  return Array.from(children.keys());
}

module.exports = { register, unregister, get, abort, listRunning };
