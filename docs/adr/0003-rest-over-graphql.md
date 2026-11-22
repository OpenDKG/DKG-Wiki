# ADR-0003: REST and webhooks, never GraphQL or direct database access

- Status: Accepted
- Date: 2026-11-21

## Context

In Wiki.js 2.x most operations went through GraphQL. In 3.x the GraphQL endpoint is
gone; the server is Fastify and the documented surface is REST at `/_api`, scoped
per site, with PATs (verified at `3.5.0`). The wiki's Postgres database is
reachable, and reading it would be faster than REST.

## Decision

1. All wiki reads and writes go through `/_api`.
2. Webhooks are used only as change notifications, never as a content source.
3. The bridge never connects to the wiki database.

## Rationale

- **Correctness.** REST applies permissions, page rules, recycle bin, and search
  rules. A direct query silently bypasses all four and would expose drafts or
  restricted pages.
- **Stability.** REST is documented and OpenAPI-described at `/_api`; the schema is
  a public contract. The database schema is not.
- **Multi-site.** 3.x is site-scoped; the REST path carries the site id explicitly,
  which the bridge already requires.
- **Least surprise.** An operator can see and revoke a token. They cannot easily
  see which internal tables an integration reads.

## Consequences

- Some bulk operations are slower than SQL; a full scan of 10k pages is hours of
  REST calls. Mitigation: incremental polling via `/_api/pages/recent` and a
  resumable cursor; full scans are rare and rate-limited.
- No access to raw revision blobs beyond what the history endpoint returns.
- Webhook limits (no signature, no ordering) are handled in ADR-0007.

## Alternatives

| Alternative | Rejected because |
| --- | --- |
| GraphQL | Removed in 3.x |
| Postgres read replica | Bypasses authorization; unsupported schema dependency |
| Scraping rendered HTML | Loses Markdown, brittle against themes |
