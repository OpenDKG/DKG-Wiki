import { pino } from 'pino'

export const logger = pino({
  name: 'wikijs-dkg',
  level: process.env.LOG_LEVEL ?? 'info',
  redact: {
    paths: [
      'token',
      'webhookToken',
      'wikijs.token',
      'wikijs.webhookToken',
      'authorization',
      'req.headers.authorization'
    ],
    censor: '[redacted]'
  }
})
