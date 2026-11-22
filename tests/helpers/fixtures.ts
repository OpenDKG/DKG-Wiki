import { readFileSync } from 'node:fs'

export function fixture(...path: string[]): unknown {
  return JSON.parse(fixtureText(...path))
}

export function fixtureText(...path: string[]): string {
  return readFileSync(new URL(`../fixtures/${path.join('/')}`, import.meta.url), 'utf8')
}

export function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' }
  })
}
