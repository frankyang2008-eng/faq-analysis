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

function getEngine(name) {
  const key = name || 'openclaw';
  if (key === 'openclaw') return engines.openclaw;
  if (key === 'pi') return getPiEngine();
  throw new Error(`unknown engine: ${key}`);
}

module.exports = { getEngine };
