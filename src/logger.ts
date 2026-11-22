import { pino, type DestinationStream, type Logger } from 'pino'

/** Secrets and credential-bearing headers, at the root and one level down. */
export const redactPaths = [
  'token',
  'accessToken',
  'refreshToken',
  'apiKey',
  'secret',
  'password',
  'authorization',
  'cookie',
  'webhookToken',
  'wikijs.token',
  'wikijs.webhookToken',
  'dkg.token',
  '*.token',
  '*.accessToken',
  '*.refreshToken',
  '*.apiKey',
  '*.secret',
  '*.password',
  '*.authorization',
  '*.cookie',
  '*.webhookToken',
  '*.headers.authorization',
  '*.headers.cookie',
  'headers',
  'headers.authorization',
  'headers.cookie',
  'req.headers.authorization',
  'req.headers.cookie',
  'workspaces[*].wikijs.token',
  'workspaces[*].wikijs.webhookToken',
  'workspaces[*].dkg.token'
]

export function createLogger(
  options: { level?: string; destination?: DestinationStream } = {}
): Logger {
  return pino(
    {
      name: 'wikijs-dkg',
      level: options.level ?? process.env.LOG_LEVEL ?? 'info',
      redact: { paths: redactPaths, censor: '[redacted]' }
    },
    options.destination
  )
}

export const logger = createLogger()
