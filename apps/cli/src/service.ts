// SPDX-License-Identifier: GPL-3.0-or-later
import { mkdirSync, writeFileSync } from 'node:fs'
import { dirname, posix, resolve } from 'node:path'

export type ServiceTarget = 'systemd' | 'windows'

export interface ServiceConfigOptions {
  target: ServiceTarget
  serviceName?: string
  databaseUrl?: string
  host?: string
  port?: number
  workDir?: string
  webDir?: string
  nodeBin?: string
}

export interface ServiceConfigOutput {
  target: ServiceTarget
  filename: string
  content: string
}

function escapeSystemdValue(value: string): string {
  return value.replace(/\\/g, '\\\\').replace(/"/g, '\\"')
}

function escapePowerShellSingleQuoted(value: string): string {
  return value.replace(/'/g, "''")
}

/**
 * Generates an OS service definition for running `opendkg serve`:
 * - `systemd`: Linux systemd unit file (`opendkg.service`)
 * - `windows`: PowerShell Scheduled Task installer (`install-opendkg-service.ps1`)
 */
export function generateServiceConfig(options: ServiceConfigOptions): ServiceConfigOutput {
  const resolveTargetPath = options.target === 'systemd' ? posix.resolve : resolve
  const workDir = resolveTargetPath(options.workDir ?? '/opt/opendkg')
  const databaseUrl =
    options.databaseUrl ?? (options.target === 'systemd' ? posix.join(workDir, 'data/opendkg.db') : `${workDir}/data/opendkg.db`)
  const host = options.host ?? '127.0.0.1'
  const port = options.port ?? 3929
  const webDir = resolveTargetPath(
    options.webDir ?? (options.target === 'systemd' ? posix.join(workDir, 'apps/web/dist') : `${workDir}/apps/web/dist`)
  )
  const nodeBin = options.nodeBin ?? 'npx'

  if (options.target === 'systemd') {
    const unitName = (options.serviceName ?? 'opendkg').replace(/[^a-zA-Z0-9_.-]/g, '') || 'opendkg'
    const lines = [
      '[Unit]',
      'Description=OpenDKG Workspace API & Web Server',
      'After=network-online.target',
      'Wants=network-online.target',
      '',
      '[Service]',
      'Type=simple',
      `WorkingDirectory=${workDir}`,
      `Environment="NODE_ENV=production"`,
      `Environment="DATABASE_URL=${escapeSystemdValue(databaseUrl)}"`,
      `Environment="HOST=${escapeSystemdValue(host)}"`,
      `Environment="PORT=${String(port)}"`,
      `Environment="OPENDKG_WEB_DIR=${escapeSystemdValue(webDir)}"`,
      `ExecStart=${nodeBin} tsx apps/cli/src/main.ts serve --host ${host} --port ${String(port)} --web-dir "${escapeSystemdValue(webDir)}"`,
      'Restart=on-failure',
      'RestartSec=5',
      'NoNewPrivileges=true',
      '',
      '[Install]',
      'WantedBy=multi-user.target',
      ''
    ]
    return {
      target: 'systemd',
      filename: `${unitName}.service`,
      content: lines.join('\n')
    }
  }

  const taskName = (options.serviceName ?? 'OpenDKGWorkspace').replace(/[^a-zA-Z0-9_-]/g, '') || 'OpenDKGWorkspace'
  const psLines = [
    '# Windows Startup Service Installer for OpenDKG Workspace',
    'param(',
    '  [switch]$Uninstall,',
    `  [string]$TaskName = '${escapePowerShellSingleQuoted(taskName)}'`,
    ')',
    '',
    "$ErrorActionPreference = 'Stop'",
    '',
    'if ($Uninstall) {',
    '  if (Get-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue) {',
    '    Unregister-ScheduledTask -TaskName $TaskName -Confirm:$false',
    '    Write-Host "Removed scheduled task $TaskName."',
    '  } else {',
    '    Write-Host "Scheduled task $TaskName does not exist."',
    '  }',
    '  exit 0',
    '}',
    '',
    `$WorkDir = '${escapePowerShellSingleQuoted(workDir)}'`,
    `$DatabaseUrl = '${escapePowerShellSingleQuoted(databaseUrl)}'`,
    `$WebDir = '${escapePowerShellSingleQuoted(webDir)}'`,
    `$env:NODE_ENV = 'production'`,
    `$Command = "set DATABASE_URL=$DatabaseUrl&& set HOST=${host}&& set PORT=${String(port)}&& set OPENDKG_WEB_DIR=$WebDir&& ${nodeBin} tsx apps/cli/src/main.ts serve --host ${host} --port ${String(port)} --web-dir \`"$WebDir\`""`,
    '$Action = New-ScheduledTaskAction -Execute "cmd.exe" -Argument "/c $Command" -WorkingDirectory $WorkDir',
    '$Trigger = New-ScheduledTaskTrigger -AtStartup',
    '$Settings = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -RestartCount 3 -RestartInterval (New-TimeSpan -Minutes 1)',
    'Register-ScheduledTask -TaskName $TaskName -Action $Action -Trigger $Trigger -Settings $Settings -RunLevel Highest -Force | Out-Null',
    'Start-ScheduledTask -TaskName $TaskName',
    'Write-Host "Installed and started Windows scheduled task $TaskName on http://' + host + ':' + String(port) + '."',
    ''
  ]

  return {
    target: 'windows',
    filename: 'install-opendkg-service.ps1',
    content: psLines.join('\n')
  }
}

export function writeServiceConfig(
  options: ServiceConfigOptions & { outPath?: string }
): { target: ServiceTarget; path: string; bytes: number } {
  const generated = generateServiceConfig(options)
  const targetPath = resolve(options.outPath ?? generated.filename)
  mkdirSync(dirname(targetPath), { recursive: true })
  writeFileSync(targetPath, generated.content, 'utf8')
  return {
    target: generated.target,
    path: targetPath,
    bytes: Buffer.byteLength(generated.content, 'utf8')
  }
}
