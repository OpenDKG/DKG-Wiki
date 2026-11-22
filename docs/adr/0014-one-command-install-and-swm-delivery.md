# ADR-0014: One-command install, and local share is not peer delivery

- Status: Accepted
- Date: 2026-11-22
- Relates to ADR-0006 (SWM only) and ADR-0011 (Mode A default)

## Context

Two installation-shaped assumptions in the earlier plan were wrong:

1. **The ecosystem installer is not available.** `dkg-integrations` is pinned at
   `main = d4e575a2e5d5861d319beb03811dd726249bd9fe`. At that revision it is a
   registry of integration packages with per-integration docs and naming
   conventions; the automated `service` installer this project would have consumed
   is not present. Promising `dkg-integrations service install` would be a promise
   we cannot keep, and depending on an unshipped upstream is a blocked path, not a
   plan.
2. **A successful `swm/share` is not delivery.** Verified on DKG `10.0.27`: on a
   zero-chain graph the writer receives `201 swm-shared` (mock) or `207 wm-sealed`
   (EVM read-only), while member peers answer `503
   CONTEXT_GRAPH_AUTHORITY_UNAVAILABLE` and read `0` bindings
   (`FEASIBILITY_REPORT.md` §3.1). A local write and a remote copy are different
   facts and must not share a status field.

Both problems are about honesty in the first hour: an operator should be able to
install without a missing dependency, and should not be told knowledge reached peers
when it did not.

## Decision

1. **Ship the install path we control.**
   - An npm/CLI wizard: `wikijs-dkg init` writes configuration, validates the Wiki.js
     token scope and site id, checks DKG reachability on loopback, and prints the next
     command. `doctor` explains any failed check.
   - A Docker Compose bundle for Wiki.js + PostgreSQL + bridge, with health checks,
     an `.env` template and a documented DKG attach step. The DKG node is attached,
     not silently installed.
   - A registry entry and naming convention compatible with `dkg-integrations`, as a
     discoverability measure only.
2. **No lifecycle install scripts.** `preinstall`/`install`/`postinstall` stay absent
   and CI enforces it. The wizard runs as an explicit command.
3. **Do not depend on the unshipped `service` installer.** It may be adopted later;
   until it ships and is verified, the documented path is the CLI wizard plus
   Compose. If it appears, this ADR is revisited rather than silently switching.
4. **Separate the two delivery states in storage, status and UI.**
   - `local-shared`: the node confirmed `swmShared: true` for this KA.
   - `peer-delivered`: a peer ACK over `/api/chat`, or a verified pull from the
     peer's store.
   A local share with no ACK is reported as **not delivered**. A single-node Mode A
   deployment reports `peer-delivered: not-configured`, which is a normal state, not
   an error.
5. **A chain-registered Context Graph can improve delivery, but is not assumed.**
   If it is registered and peers accept the authority, `peer-delivered` may become
   normal. The install path and status model must work without it.

## Rationale

- **Install is the first trust signal.** If step one fails because of an upstream
  feature that does not exist, the rest of the documentation is suspect.
- **Compose is inspectable.** An operator can read the file, change a port, mount a
  volume, and back it up. A hidden installer is harder to audit.
- **Explicit commands beat lifecycle scripts** for a service that holds credentials
  and writes to a wiki.
- **The delivery distinction prevents a false replication claim.** It is also what
  makes a Mode A single-host deployment defensible: local knowledge works, remote
  access is a measured extra.
- **Ecosystem compatibility is a naming concern, not a runtime dependency.** Taking
  the convention without taking the unavailable installer keeps both benefits.

## Consequences

- The install guide has two supported paths (CLI and Compose) and no "magic" path.
  That is more text, but every step is testable.
- `wikijs-dkg init` must validate more than file syntax: token scope, site id, DKG
  reachability and graph membership. A wizard that only writes YAML is not enough.
- Status output gains a second delivery dimension; every consumer (CLI, MCP, metrics)
  must show both.
- If `dkg-integrations` later ships a `service` installer, adopting it is a new
  decision with its own verification, not a silent swap.
- A zero-chain deployment is explicitly supported. Operators who want cross-node
  delivery must register the graph and verify an ACK; the docs say so.

## Alternatives

| Alternative | Rejected because |
| --- | --- |
| Promise `dkg-integrations service install` | Not shipped at the pin; blocked and untestable |
| Wait for the upstream installer | Blocks Mode A install on someone else's roadmap |
| Helm chart only | Heavier than the single-host default; Compose covers the first run |
| Shell `curl \| bash` installer | Not auditable, and easy to make unsafe with credentials |
| Treat `swm/share` success as synced | False replication claim; the exact failure this ADR records |
| Hide delivery state behind one "ok" | Removes the operator's ability to see the real limit |
