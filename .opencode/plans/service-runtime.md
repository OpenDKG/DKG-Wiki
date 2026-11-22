# Installable service runtime — Milestone D, first increment

## Scope

Approved product plan execution after safe-config review and merge. One Mode A bridge process wraps existing `runSync`, webhook handling, and content-free workspace status. No MCP auth relaxation, no backup/restore, no new peer-delivery guarantees, no production deployment. Docker packaging is a subsequent independently reviewed increment.

## Verified context

- `runSync` has all-workspace policy/known mappings; slicing config would break cross-graph restrictions.
- Safe-config change makes `config.dryRun || args.dryRun` authoritative; service must use it rather than bypassing dry-run.
- CLI sync owns stores per cycle. `recoverInflightOutbox` currently runs before its cleanup try/finally; move it within cleanup protection. `openCaptureContext` must close store if workspace registration throws.
- Webhook handler accepts one token across provided workspaces; do not authenticate multiple per-workspace secrets using first token.
- MCP server remains separate, loopback-only. HTTP runtime status never serializes raw sync JSON (paths, titles, upstream messages).

## Smallest complete implementation

1. Add `startService(config, options)` and `serve` CLI using node:http/timers/AbortController only. Default host `127.0.0.1`; explicit `::1` allowed, no wildcard/LAN binding. Strict request authority/proxy checks reuse safe helper where appropriate, never weaken MCP.
2. One startup cycle and serialized poll lane. Honor workspace intervals with full config retained for policies/known mappings; choose due workspace IDs via internal `runSync` selection if needed. At most one active cycle, one coalesced pending wakeup; no unbounded webhook queue. Polling continues without webhook token.
3. Before live work each cycle, prove current DKG identity/graph membership and valid least-privilege Wiki auth; fail closed, degraded readiness on unavailability. No graph creation/join/admin calls. No network error text or body in logs/status. Do not treat empty peers as error or local share as peer delivery.
4. `GET /healthz`: liveness only. `GET /readyz`: 503 starting/degraded/stopping, 200 after successful permitted cycle. Planning readiness is explicitly planner-only. `GET /status`: process state, mode/inbound/effectiveDryRun, cycle timing/counters, sanitized error codes and content-free per-workspace summaries. Extract shared collector from cli/workspace.ts, do not parse CLI text.
5. `POST /webhook`: existing bounded authenticated handler, discard content and coalesce trigger; respect token routing per workspace/site. Disable endpoint without token. Reject ambiguous token/site configuration or give token-scoped routes, never let one workspace token authorize another. Planning may record delivery hints but may not mark approval/rejection as authoritative or trigger live mutations. Acknowledge promptly, no long sync in request.
6. Graceful idempotent `close()`: stopping=true, cancel timers/new triggers, stop HTTP acceptance, finish current mutation and stop between work items/workspaces, await owned operations, close stores, remove listeners. Signal handling in CLI. No unsafe cancellation/retry of an already-issued write. Document shutdown bound and known API timeout limits; abortable boundaries in sync/outbox/inbound if needed.
7. Fix package `start` to CLI (library index exports do not start service); `start` semantics documented, no auto-share. Update README, ARCHITECTURE, BACKLOG, TEST_PLAN, INSTALL service guide, CLI help with actual status. No Docker image claims yet.

## Affected callers/tests

- src/cli/index.ts, new cli/serve.ts, cli/sync.ts, cli/workspace.ts
- new src/service/server.ts (minimal lifecycle), existing sync/webhook.ts and shared scope/membership validation
- sync/inbound/outbox/capture loops only for explicit stopping checkpoints, preserve locks and claims
- package.json scripts; README.md; docs/INSTALL.md; docs/TEST_PLAN.md; docs/architecture/ARCHITECTURE.md
- tests/unit/service.test.ts and tests/integration/service.test.ts, config/CLI/webhook regression suites

## Acceptance

- Default init/config safe planning, even with pending outbox/proposals/chat; no upstream mutation. Explicit live opt-in works and repeated cycle is no-op.
- Startup poll; multiple workspace cadence without lost policy context; no overlapping cycles; burst coalescing; webhook token boundaries and no body trust.
- Upstream outage -> degraded -> recovered; revoked membership stops live work; no raw secret/body/path sent in status/errors.
- close twice safe; close during active cycle runs no further items; bind/start failure leaves no stores/timers; signal subprocess test exits cleanly with durable queue intact.
- No shared-mode automatic page apply; all existing MCP/privacy/concurrency/federation tests preserved.

## Proof commands

```sh
pnpm check:forbidden
pnpm typecheck
pnpm exec vitest run tests/unit/service.test.ts tests/integration/service.test.ts tests/unit/webhook.test.ts tests/integration/cli.test.ts
pnpm test
pnpm build
node dist/cli/index.js --help
git status --short --branch
git rev-parse HEAD
```

No container, live Wiki/DKG, full network loss/process-kill, backup or remote-delivery acceptance is claimed by fake-service tests. Separate follow-up requires actual disposable runtime evidence.
