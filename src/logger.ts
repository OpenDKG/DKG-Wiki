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
      'dkg.token',
      'workspaces[*].wikijs.token',
      'workspaces[*].wikijs.webhookToken',
      'workspaces[*].dkg.token',
      'authorization',
      'req.headers.authorization'
    ],
    censor: '[redacted]'
  }
})
