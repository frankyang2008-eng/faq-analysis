'use strict';
class DshEngine {
  constructor() { this.name = 'dsh'; }
  buildCommand() { throw new Error('not implemented'); }
  parseCliResult() { throw new Error('not implemented'); }
  getSessionInspector() { throw new Error('not implemented'); }
  getRestartRecoveryStrategy() { return 'fail-fast'; }
  nudge() { throw new Error('not implemented'); }
  safeRunAnalysis() { throw new Error('not implemented'); }
}
module.exports = DshEngine;
