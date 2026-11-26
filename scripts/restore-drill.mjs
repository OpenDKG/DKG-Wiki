// SPDX-License-Identifier: GPL-3.0-or-later
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { createNodeStore } from '../packages/db/src/index.js'
import { doctor, exportToFile, importFromFile, openFromUrl, setup } from '../apps/cli/src/index.js'

export async function runRestoreDrill(options = {}) {
  const workDir = mkdtempSync(join(tmpdir(), 'opendkg-restore-drill-'))
  const sourceDb = join(workDir, 'source.db')
  const dumpFile = join(workDir, 'backup.json')
  const targetUrl = options.postgresUrl ?? join(workDir, 'restored.db')

  try {
    const boot = await setup({
      databaseUrl: sourceDb,
      workspaceName: 'Restore Drill',
      workspaceSlug: 'restore-drill',
      adminName: 'Drill Admin',
      projectName: 'Core',
      moduleName: 'Platform'
    })

    const sourceHandle = openFromUrl(sourceDb)
    const sourceNodes = createNodeStore(sourceHandle)
    await sourceNodes.create({
      type: 'page',
      workspaceId: boot.workspace.id,
      projectId: boot.project.id,
      moduleId: boot.module.id,
      key: 'docs/drill-spec',
      title: 'Drill Spec',
      body: '# Drill Spec\n\nParity verified across restore.',
      status: 'draft',
      createdBy: boot.principal.id
    })
    await sourceNodes.create({
      type: 'note',
      workspaceId: boot.workspace.id,
      projectId: boot.project.id,
      moduleId: boot.module.id,
      key: 'note/drill-note',
      title: 'Drill Note',
      body: 'Pinned observation for backup restore drill.',
      status: 'active',
      createdBy: boot.principal.id,
      meta: { tags: ['drill'], pinned: true }
    })
    await sourceNodes.create({
      type: 'task',
      workspaceId: boot.workspace.id,
      projectId: boot.project.id,
      moduleId: boot.module.id,
      key: 'task/drill-task',
      title: 'Verify restore parity',
      status: 'backlog',
      createdBy: boot.principal.id
    })
    await sourceNodes.close()

    const exported = await exportToFile(sourceDb, dumpFile)
    const imported = await importFromFile(targetUrl, dumpFile)
    if (imported.rows !== exported.rows) {
      throw new Error(`Row count mismatch after restore: exported=${exported.rows}, imported=${imported.rows}`)
    }

    const report = await doctor(targetUrl)
    if (!report.ok) {
      throw new Error(`Doctor check failed on restored DB: ${JSON.stringify(report)}`)
    }

    const restoredHandle = openFromUrl(targetUrl)
    const restoredNodes = createNodeStore(restoredHandle)
    const pages = await restoredNodes.list({ workspaceId: boot.workspace.id, type: 'page' })
    const notes = await restoredNodes.list({ workspaceId: boot.workspace.id, type: 'note' })
    const tasks = await restoredNodes.list({ workspaceId: boot.workspace.id, type: 'task' })
    await restoredNodes.close()

    if (pages.length !== 1 || notes.length !== 1 || tasks.length !== 1) {
      throw new Error(`Restored entity counts mismatch: pages=${pages.length}, notes=${notes.length}, tasks=${tasks.length}`)
    }
    if (pages[0]?.body !== '# Drill Spec\n\nParity verified across restore.') {
      throw new Error('Restored page body mismatch')
    }

    return {
      ok: true,
      sourceRows: exported.rows,
      restoredRows: imported.rows,
      targetDialect: report.database.dialect,
      nodeCount: pages.length + notes.length + tasks.length
    }
  } finally {
    rmSync(workDir, { recursive: true, force: true })
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const usePg = process.argv.includes('--postgres')
  const postgresUrl = usePg ? process.env.TEST_POSTGRES_URL : undefined
  if (usePg && !postgresUrl) {
    console.error('--postgres passed but TEST_POSTGRES_URL is not set')
    process.exit(1)
  }
  runRestoreDrill({ postgresUrl })
    .then((result) => console.log(JSON.stringify(result, null, 2)))
    .catch((error) => {
      console.error(error instanceof Error ? error.message : String(error))
      process.exit(1)
    })
}
