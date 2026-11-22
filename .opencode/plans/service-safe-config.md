# Service prerequisite: safe sync execution and credential references

## Scope and evidence

Approved execution under Revised Master Engineering Directive, Milestone D. Base: reviewed MCP `477c32867da29a6d74205a9df417a8b481322680` now merged to main. Read-only runtime audit found `runSync` checks only `args.dryRun`, while config defaults `dryRun: true`; CLI passes false without flag. `init` serializes resolved Config tokens. Fix these before an automatic runner. Do not implement service/backup/peer transport in this increment.

## Review blocker checklist

- [x] Resolve the optional webhook reference through the same `parseConfig` preflight as the Wiki/DKG credentials when it is configured.
- [x] Fail absent, empty, too-short and malformed webhook references before any client, network request or file write, with sanitized errors.
- [x] Keep an absent optional webhook flag polling-only, with no webhook environment requirement.
- [x] Persist the webhook reference only; never persist the resolved value.
- [x] Add init CLI tests for absent, empty, too-short, malformed and valid custom references, including sentinel absence, zero network on failure and reload with the environment.

## Changes

1. Effective planning at the shared `runSync` boundary: `config.dryRun || args.dryRun`. No flag may increase authority; live sync requires explicit config `dryRun: false`. Existing planning bookkeeping (workspace registration, local scan/diff cursors) is documented, not misrepresented as filesystem read-only.
2. Credential-only env references: Wiki tokenEnv/webhookTokenEnv, DKG tokenEnv. Validate missing, empty, malformed references and literal-plus-reference ambiguity without exposing values. Preserve literal-token existing config compatibility, but new `init` output stores references only, never resolved tokens. Resolve references in config loading into existing runtime clients. No arbitrary interpolation or secret-file writes.
3. Init accepts token-reference flags and env; legacy literal CLI inputs may validate but are not persisted. Output explains env references needed on subsequent commands, no token echoes. Read-only sample updated; optional webhook stays optional. No automatic sharing, graph administration, service start, or Wiki deployment.

## Affected callers/files/tests

- src/config/index.ts; configSchema/parseConfig/loadConfig/loadConfigFromEnv callers
- src/cli/index.ts/init.ts/sync.ts; library runSync consumers
- tests/unit/config.test.ts; tests/integration/cli.test.ts; integration outbound/proposal/MCP and unit MCP live fixture configs
- wikijs-dkg.config.example.json; README.md; SECURITY.md; docs/protocols/AUTHORIZATION_MODEL.md; docs/TEST_PLAN.md; relevant install notes
- package start entry currently library-only; defer runtime entry change to service increment

## Acceptance

- Default config and `init` output cannot issue upstream mutations via ordinary sync; an existing pending outbox is not drained in planning. Explicit false + absent flag retains live behavior; explicit flag always plans. Test inbound proposals/chat/head/recovery write paths, not only PATCH.
- References resolve only supported credential fields; no literals in new init config/output. Missing/ambiguous refs fail before HTTP, sentinel absent from errors/logs/config. Different env vars per workspace supported.
- Optional webhook refs need not exist unless configured. Existing literal configs still load with honest compatibility/security documentation.
- All federation and authorization regressions preserved; live fixtures explicitly opt in to `dryRun: false`.
- Sole writer on dedicated branch; independent review required; no migrations, destructive actions or production access.

## Exact proof commands

```sh
pnpm check:forbidden
pnpm typecheck
pnpm exec vitest run tests/unit/config.test.ts tests/integration/cli.test.ts
pnpm test
pnpm build
node dist/cli/index.js --help
git status --short --branch
git rev-parse HEAD
```

Container/service proof, backup restore and real peer delivery remain untested/deferred, never implied by mocked gates.
