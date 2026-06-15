const pino = require('pino');

const level = process.env.LOG_LEVEL || 'info';

const isDev = process.env.NODE_ENV !== 'production';

const logger = pino({
  level,
  ...(isDev && {
    transport: {
      target: 'pino-pretty',
      options: {
        colorize: true,
        translateTime: 'SYS:standard',
        ignore: 'pid,hostname'
      }
    }
  }),
  serializers: {
    err: pino.stdSerializers.err
  }
});

function createLogger(name) {
  return logger.child({ module: name });
}

module.exports = { logger, createLogger };
