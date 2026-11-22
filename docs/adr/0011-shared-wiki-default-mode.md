# ADR-0011: Shared Wiki is the default mode; federation is preserved as Mode C

- Status: Accepted
- Date: 2026-11-22
- Supersedes the default-mode assumption in ADR-0001, ADR-0005 and the P1–P7
  roadmap framing. Those ADRs remain correct for why the bridge is external, how
  revisions are shaped, and how the graph is written.

## Context

The first design treated several independent Wiki.js installations sharing one
Context Graph as the normal deployment: no authoritative site, a revision DAG,
divergence retained as `proposed`, and an explicit merge. That produced real,
tested machinery (P0–P4), but it also made every user pay for a problem most teams do
not have.

What a team actually runs is one wiki. It has one authoritative database, one set of
page rules, and humans who expect an edit to be the current text. The value they
want from DKG is not "replicate my wiki to another wiki"; it is "my agents can read
what we agreed on, and can suggest changes without breaking it". Making federation
the default forced merge semantics, conflict states and a second authority model onto
a deployment that needs none of them.

At the same time, deleting the federation code would throw away verified work: the
revision envelope, verification, echo suppression, DAG decisions and the live
upstream evidence are the hard parts. Two teams may genuinely want them later.

## Decision

1. **Mode A — Shared Wiki — is the default.** One authoritative Wiki.js 3.x +
   PostgreSQL, one bridge, one DKG node, one Shared Context Graph. Wiki.js is the
   system of record for accepted text.
2. **Agents read the graph; they do not overwrite the wiki.** Contributions are Wiki.js
   suggestions, comments or drafts. A human approval makes text part of the wiki;
   the next capture exports the approved revision.
3. **Mode B — Protected Shared Wiki — is Mode A plus backup and verified restore**
   (`mode: protected`). It protects Postgres, Wiki.js config, assets and bridge
   SQLite. It is not a replication feature.
4. **Mode C — Federated Wiki — is preserved and optional** (`mode: federated`). The
   existing revision-DAG, divergence, merge and late-joiner work stays in the
   repository, reachable only through that mode. It is enabled by an explicit
   operator decision and is deferred as a product mode.
5. **Mode is authorization, not a preference.** A non-federated mode (`shared` or
   `protected`) with `inbound.mode: federated-apply` is refused at startup. Changing
   mode means editing the configuration and restarting.

## Rationale

- **Match the common case.** Most teams have one wiki. A default that assumes three
  makes the simple deployment explain a conflict model it never uses.
- **One authority is easier to reason about.** "The wiki is current; the graph is
  memory" is one sentence. "Both are current, and here is a DAG" is a training
  problem for every new user and every new agent.
- **The federation code is the expensive part to rebuild.** Keeping it behind a mode
  is cheaper than deleting and re-deriving it, and preserves the verified upstream
  evidence attached to it.
- **Modes are honest.** A user can see which guarantees are active. A federated user
  gets the DAG; a shared user is never shown a `proposed` branch they cannot act on.
- **No data loss in the transition.** Existing federation workspaces keep their
  revision store. `mode` is a root configuration field, not a database column, and
  it defaults to `shared`; the v2 → v3 SQLite migration only added
  `revisions.operation`.

## Consequences

- Documentation, tests and the CLI must name the mode they describe; a statement
  without a mode is ambiguous.
- The bridge's inbound apply path exists but is unreachable in shared mode. That is
  intentional dead weight in the short term; tests assert it stays unreachable.
- Mode A has no conflict UI because it has no concurrent authorities. A concurrent
  human edit is ordinary wiki history.
- The `globalPageId` and `revisionId` model is kept in Mode A (it gives stable
  citations), even though cross-site identity is not needed. Removing it would be a
  larger change than keeping it.
- A later decision to promote Mode C needs its own ADR; it must not be re-enabled by
  flipping a default.

## Alternatives

| Alternative | Rejected because |
| --- | --- |
| Keep federation as the default and document "you can use one wiki" | Still imposes merge semantics and a second authority on everyone |
| Delete the federation code | Throws away verified work and the upstream evidence; a future need would restart it |
| Two products in two repositories | Duplicates canonicalizer, store and DKG client; drift is certain |
| Make Mode A a separate branch/fork | Same duplication, plus merge burden on every fix |
| Infer mode from configuration shape | Ambiguous and dangerous; authorization must be explicit |
