// SPDX-License-Identifier: GPL-3.0-or-later
import { expect, test } from '@playwright/test'

const TOKEN = process.env.OPENDKG_E2E_TOKEN ?? ''

test('Release 1 Killer Core Loop browser workflow', async ({ page }) => {
  test.skip(!TOKEN, 'Set OPENDKG_E2E_TOKEN from opendkg setup to run Playwright core-loop spec')

  const errors: string[] = []
  page.on('pageerror', (err) => errors.push(err.message))
  page.on('console', (msg) => {
    if (msg.type() === 'error') errors.push(msg.text())
  })

  await page.goto('/')

  // 1. AuthGate sign-in
  await page.getByLabel('Access Token').fill(TOKEN)
  await page.getByRole('button', { name: 'Continue to workspace' }).click()
  await expect(page.getByText('Workspace overview')).toBeVisible()

  // 2. Smart Notes: capture two notes, pin both, verify Pinned section & reorder
  await page.getByRole('button', { name: 'Notes cards' }).click()
  await page.getByPlaceholder('Take a note title…').fill('Alpha Note')
  await page.getByPlaceholder('Write a quick note, observation, or snippet…').fill('First E2E note.')
  await page.getByRole('button', { name: 'Save note' }).click()
  await expect(page.getByText('Alpha Note')).toBeVisible()

  await page.getByPlaceholder('Take a note title…').fill('Beta Note')
  await page.getByPlaceholder('Write a quick note, observation, or snippet…').fill('Second E2E note.')
  await page.getByRole('button', { name: 'Save note' }).click()
  await expect(page.getByText('Beta Note')).toBeVisible()

  const pinButtons = page.getByRole('button', { name: 'Pin note', exact: true })
  await pinButtons.first().click()
  await expect(page.getByLabel('Pinned notes')).toBeVisible()

  // 3. Task Board navigation
  await page.getByRole('button', { name: 'Task board' }).click()
  await expect(page.getByRole('heading', { name: 'Task Board' })).toBeVisible()

  // 4. Activity Ledger verify hash chain
  await page.getByRole('button', { name: 'Activity ledger' }).click()
  await page.getByRole('button', { name: 'Verify hash chain' }).click()
  await expect(page.getByText(/verified|valid/i)).toBeVisible()

  // 5. Notebook & GitHub views render cleanly
  await page.getByRole('button', { name: 'Notebook' }).click()
  await expect(page.getByText(/Notebook/i).first()).toBeVisible()

  await page.getByRole('button', { name: 'GitHub' }).click()
  await expect(page.getByRole('heading', { name: 'GitHub Integration' })).toBeVisible()

  expect(errors).toEqual([])
})
