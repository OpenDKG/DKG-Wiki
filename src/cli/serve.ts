import type { Config } from '../config/index.js'
import { startService } from '../service/server.js'
import type { CliIo } from './io.js'

export interface ServeArgs {
  host?: string
  port?: number
  dryRun: boolean
}

/** Long-running Mode A service; `dryRun` can only add planning. */
export async function runServe(config: Config, args: ServeArgs, io: CliIo): Promise<number> {
  const service = await startService(config, {
    ...(args.host === undefined ? {} : { host: args.host }),
    ...(args.port === undefined ? {} : { port: args.port }),
    dryRun: args.dryRun
  })
  const effective = config.dryRun || args.dryRun
  await new Promise<void>((resolve) => {
    const finish = (): void => {
      process.off('SIGINT', onSignal)
      process.off('SIGTERM', onSignal)
      void service.close().then(
        () => resolve(),
        () => resolve()
      )
    }
    const onSignal = (): void => finish()
    // Attach before announcing the URL: a supervisor may signal on first output.
    process.once('SIGINT', onSignal)
    process.once('SIGTERM', onSignal)
    io.out(
      `wikijs-dkg serve listening on ${service.url} (loopback only, mode ${config.mode}, ${
        effective ? 'planning' : 'live'
      })`
    )
  })
  return 0
}
