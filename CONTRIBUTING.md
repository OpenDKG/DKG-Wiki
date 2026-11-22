# Contributing

## Scope

This repository targets **Wiki.js `>=3.2.0`** (verified against `3.5.0`) and
**OriginTrail DKG `>=10.0.23`** (verified against `v10.0.27`). Wiki.js 2.x,
GraphQL, and the retired `/api/assertion/*` DKG surface are out of scope; see
`docs/adr/0002-wikijs-3x-only.md` and `docs/adr/0004-ka-lifecycle-over-import-file.md`.

## Local setup

```bash
corepack enable
pnpm install --frozen-lockfile
pnpm typecheck && pnpm test
```

Node `>=22.13.0`. `better-sqlite3` builds a native module; pnpm is allowed to run
its build script via `pnpm.onlyBuiltDependencies` in `package.json`.

## Rules that a reviewer will enforce

1. **No lifecycle scripts.** `preinstall`, `install`, and `postinstall` stay absent
   from `package.json`; CI fails otherwise.
2. **Private content never leaves encrypted surfaces.** Markdown bodies go into
   SWM Knowledge Assets (sender-key encrypted) or E2E-encrypted `/api/chat`
   payloads. `wm/import-file` and any unencrypted bulk route are forbidden.
3. **No copyleft dependency.** Apache-2.0 compatible only; update
   `THIRD_PARTY_NOTICES.md` in the same pull request that adds a dependency.
4. **Facts carry a pinned ref.** Any claim about upstream behaviour in `docs/`
   must name the commit or tag it was verified against. Proposals are labelled as
   proposals.
5. **Tests.** New non-trivial logic ships with a unit test; anything that talks to
   Wiki.js or DKG ships with a fixture or a contract test from
   `docs/TEST_PLAN.md`.

## Commits

Conventional commits (`feat:`, `fix:`, `docs:`, `test:`, `chore:`). One logical
change per commit. Do not include tokens, `.env` files, node data directories, or
wiki content in a commit.

## Reporting security issues

Do not open a public issue. Follow `SECURITY.md`.
