'use strict';

const OpenClawEngine = require('./OpenClawEngine');

const engines = { openclaw: new OpenClawEngine() };

// PiEngine 惰性加载，避免 pi 模块在纯 openclaw 环境引入额外依赖失败
let piEngine = null;
function getPiEngine() {
  if (!piEngine) {
    const PiEngine = require('./PiEngine');
    piEngine = new PiEngine();
  }
  return piEngine;
}

// DshEngine 惰性加载，避免 dsh-sdk 依赖在纯 openclaw/pi 环境加载失败
let dshEngine = null;
function getDshEngine() {
  if (!dshEngine) {
    const DshEngine = require('./DshEngine');
    dshEngine = new DshEngine();
  }
  return dshEngine;
}

function getEngine(name) {
  const key = name || 'openclaw';
  if (key === 'openclaw') return engines.openclaw;
  if (key === 'pi') return getPiEngine();
  if (key === 'dsh') return getDshEngine();
  throw new Error(`unknown engine: ${key}`);
}

module.exports = { getEngine };
