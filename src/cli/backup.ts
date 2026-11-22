import type { Config } from '../config/index.js'
import { createBackup, verifyBackup } from '../sync/backup.js'
import type { CliIo } from './io.js'

export interface BackupCreateArgs {
  outDir: string
  pgDumpPath?: string
  wikiConfigPath?: string
  assetsDir?: string
  json: boolean
}

export interface BackupVerifyArgs {
  manifestPath: string
  json: boolean
}

export async function runBackupCreate(
  config: Config,
  args: BackupCreateArgs,
  io: CliIo
): Promise<number> {
  const created = createBackup(config, {
    outDir: args.outDir,
    ...(args.pgDumpPath === undefined ? {} : { pgDumpPath: args.pgDumpPath }),
    ...(args.wikiConfigPath === undefined ? {} : { wikiConfigPath: args.wikiConfigPath }),
    ...(args.assetsDir === undefined ? {} : { assetsDir: args.assetsDir })
  })
  if (args.json) {
    io.out(JSON.stringify(created, null, 2))
    return 0
  }
  io.out(`wikijs-dkg backup created: ${created.manifestPath}`)
  io.out(`  mode: ${created.manifest.mode}, artefacts: ${created.manifest.artefacts.length}`)
  for (const artefact of created.manifest.artefacts) {
    io.out(`  ${artefact.kind} ${artefact.name} (${artefact.bytes} B, ${artefact.sha256.slice(0, 19)})`)
  }
  return 0
}

export async function runBackupVerify(args: BackupVerifyArgs, io: CliIo): Promise<number> {
  const verified = verifyBackup(args.manifestPath)
  if (args.json) {
    io.out(JSON.stringify(verified, null, 2))
    return 0
  }
  io.out(`wikijs-dkg backup verified: ${verified.manifestPath}`)
  io.out(`  mode: ${verified.mode}, artefacts verified: ${verified.artefactsVerified}`)
  return 0
}
