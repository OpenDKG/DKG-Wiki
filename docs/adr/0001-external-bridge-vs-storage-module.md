# ADR-0001: External bridge instead of a Wiki.js storage module

- Status: Accepted
- Date: 2026-11-21

## Context

Wiki.js 3.x supports pluggable storage targets for page content. Integrating DKG
could be attempted as a storage module: Wiki.js would call out to the DKG node
whenever it reads or writes a page. The alternative is a separate process that
synchronises through public APIs.

Verified constraints (Wiki.js `3.5.0` @ `860f83ac…`):

- Wiki.js is **AGPL-3.0**. A linked module inside its process is at best ambiguous
  under AGPL for an Apache-2.0 project, and at worst a derivative work.
- A storage module is a content backend: it must answer "give me this page's body
  now". DKG Knowledge Assets have an asynchronous lifecycle (draft → seal → share,
  with durable recovery). Forcing that into a synchronous read path means the wiki
  page renders depend on a replicated network.
- Module APIs are internal to Wiki.js and change between minor versions; the
  documented, contract-tested surface is REST at `/_api`.

## Decision

Build `wikijs-dkg` as an **external Node service** that uses only:

- Wiki.js REST `/_api` (site-scoped) with a PAT,
- Wiki.js webhooks as change hints,
- the DKG node's Knowledge Asset lifecycle HTTP API.

No fork, no module, no database access, no GraphQL.

## Consequences

Positive:

- Clean licence boundary: HTTP client to AGPL software, Apache-2.0 code.
- Wiki.js upgrades cannot break the bridge through internal APIs; contract tests
  pin the REST surface instead.
- Capture can be asynchronous, retried, and recovered — the DKG lifecycle fits.
- The bridge is independently deployable, observable, and testable.

Negative:

- Propagation between installations lags a local edit by at most one sync cycle
  (seconds to minutes).
- A second process to run and monitor.
- Wiki pages cannot be *served from* DKG; the graph is a replication and memory
  layer, not the rendering source. This is accepted: the value is durable shared
  memory, not CDN fallback.

## Alternatives considered

| Alternative | Rejected because |
| --- | --- |
| Storage module | AGPL coupling, synchronous read path, unstable internal API |
| Fork with built-in DKG | Unbounded maintenance; AGPL obligations extend to the fork |
| Sidecar that proxies all wiki traffic | Fragile, duplicates auth, no benefit over REST |
