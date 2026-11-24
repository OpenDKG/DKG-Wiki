# 07 — GITHUB INTEGRATION

- **Issue:** [#36](https://github.com/OpenDKG/DKG-Wiki/issues/36) · Wave 3 · **Release 1**
- **Status:** Draft for review.

---

## 1. Position

GitHub is the source of truth for repositories, issues, pull requests, reviews and commits. The workspace does not mirror code and does not become a second issue tracker.

What the workspace adds: **context around** a GitHub object — the module it belongs to, the task that produced it, the handoff that delivered it, the decision it implements, and the discussion that led there. Those links are workspace nodes; the GitHub side stays GitHub.

If the App is uninstalled, the workspace keeps its links and loses live state. Nothing else breaks.

---

## 2. GitHub App

| Aspect | Decision |
| --- | --- |
| Model | one App owned by the OpenDKG account, installed per organisation or user |
| Repo selection | explicit per installation; the workspace never asks for "all repositories" by default |
| Auth | App private key → JWT → installation access token, cached in memory until 5 minutes before expiry |
| Token storage | installation tokens are never persisted; the private key lives outside the database |
| Webhooks | App-level secret, HMAC-SHA256 verification before parsing |

**Requested permissions (minimum viable):**

| Permission | Level | Why |
| --- | --- | --- |
| Metadata | read | installation and repo discovery |
| Issues | read & write | mirror state, comment, label |
| Pull requests | read & write | mirror state, comment, open when allowed |
| Contents | read | read PR file lists and commit metadata, never write |
| Checks | read | show CI state |
| Discussions | read & write (optional) | link design threads to decisions |
| Administration | **none** | branch protection and settings are out of scope |

Write access is requested only for the two surfaces the product actually writes: issue comments and PR comments. Everything else is read.

---

## 3. Capabilities and policy

The workspace never exposes a raw "GitHub write" switch. Each action is a separate capability, granted per agent or human, evaluated by `authorize()`:

| Capability | Effect | Default |
| --- | --- | --- |
| `github.read` | see linked issues/PRs/checks | on with module read |
| `github.comment` | post a comment | agent: off until granted |
| `github.modify_labels_state` | change labels, close/reopen | agent: off |
| `github.open_pr` | create a pull request | agent: requires approval per action |
| `github.merge_pr` | merge | **humans only, always** |

An action that exceeds the grant is refused with the exact missing capability, not a generic 403.

---

## 4. Data model

```ts
interface GithubInstallation {
  id: string                     // installation id
  accountLogin: string
  workspaceId: string
  suspendedAt: string | null
  repositories: GithubRepository[]
}

interface GithubRepository {
  id: string                     // repo id
  fullName: string               // OpenDKG/DKG-Wiki
  moduleId: string | null        // mapping to one module (or null = workspace-wide)
  defaultBranch: string
  lastSyncedAt: string
}

interface GithubObject {         // a mirrored issue or pull request
  id: string
  kind: 'issue' | 'pull_request'
  repoId: string
  number: number
  state: 'open' | 'closed' | 'merged'
  title: string
  authorLogin: string
  updatedAt: string
  checks: 'unknown' | 'pending' | 'passing' | 'failing'
  reviewState: 'none' | 'pending' | 'approved' | 'changes_requested'
  bodyDigest: string             // sha256 of the body; the body itself is fetched on demand
}
```

Mirrored objects are **projections**, not nodes. A workspace node (`github_issue`, `github_pull_request`) is created only when someone links it to a task, page or decision — otherwise the repo panel reads the projection and stays cheap.

`bodyDigest` exists so the UI can detect a body change without storing untrusted text.

---

## 5. Webhooks

| Event | Use |
| --- | --- |
| `issues` | state, labels, assignee changes |
| `issue_comment` | new comment → activity in linked thread |
| `pull_request` | opened, synchronize, review requested, closed/merged |
| `pull_request_review` | approval or change request |
| `check_run`, `check_suite` | CI state on the mirrored PR |
| `installation`, `installation_repositories` | install, suspend, repo added/removed |
| `push` | commit list for a PR branch, no code storage |

Rules:

1. Verify HMAC before parsing; a failed check is dropped and counted.
2. Deduplicate on `X-GitHub-Delivery`; a replay is a no-op.
3. Acknowledge in under 10 s; process in the worker.
4. Never trust the payload for authorization — resolve permissions from the installation and workspace, not from the event body.
5. Payload bodies are untrusted content (see `09` §4).

**Reconciler:** every 10 minutes, diff each linked repo's open issues/PRs by `updated_at` against the projection. Webhooks are the fast path; the poll is how we survive a missed delivery, and it is the only path when a firewall blocks inbound webhooks (common in Local mode).

---

## 6. Views

| Surface | Content |
| --- | --- |
| Repo panel | open issues and PRs, checks, review state, assignee; filter by module |
| Issue drawer | title, body (fetched on demand), comments, linked workspace nodes, actions |
| PR drawer | state, checks, reviews, changed files summary, linked task and handoff |
| Module home | "what is open" includes linked issues and PRs |
| Inbox | review requests and failing checks on linked PRs |

Clicking through to GitHub is always available and never hidden. We do not pretend to replace the code review UI.

---

## 7. Sync and rate limits

- Budget: 80 % of the installation's hourly allowance reserved for user-triggered actions; background sync stops at 20 % remaining.
- Conditional requests with `If-None-Match`; unchanged responses cost no quota on most endpoints.
- One in-flight sync per repository; a second request coalesces.
- Backoff on 403 with `Retry-After`; a 401 forces a token refresh before retry.

---

## 8. Failure modes

| Failure | Behaviour |
| --- | --- |
| Installation revoked | panel shows "disconnected", links survive, actions refused with a reconnect prompt |
| Private key invalid | startup readiness fails; no silent degradation |
| Webhook secret mismatch | deliveries dropped and counted; a banner appears in settings |
| Token expired mid-flight | one refresh, one retry, then a visible error |
| Missed webhook | reconciler corrects within 10 minutes |
| Rate limited | background sync pauses, foreground actions queue |
| PR body too large | stored as digest only; body fetched on demand |

---

## 9. Security

- The App private key is a file with restricted permissions or an OS keychain entry; never in the database, never in a log.
- Installation tokens are memory-only and scoped to the selected repositories.
- Agent comments are attributed: the App posts as itself, and the workspace ledger records which agent authored the comment.
- Merge, branch protection and settings are unreachable from any agent path.
- Every GitHub write is an `events` row with the PR/issue number, the acting principal, the capability used and the approval id.

---

## 10. Test plan

1. HMAC failure, replay and unknown event are dropped without side effects.
2. Install → repo select → issue mirror → link to task → comment → ledger entry.
3. Agent without `github.comment` is refused; with it, comment is attributed correctly.
4. Merge attempt from an agent is refused even with every other capability.
5. Token expiry mid-sync recovers once and surfaces the second failure.
6. Reconciler repairs a deliberately dropped webhook.
7. Uninstall degrades the panel and keeps links intact.

---

## 11. Open questions

1. **One module per repo, or many?** A monorepo mapping to several modules is realistic; the model currently allows one.
2. **Discussion threads** — worth R1 cost, or defer to R2?
3. **PR body caching** — digest-only is safe but costs a fetch per open; measure.
4. **Self-hosted without inbound webhooks** — is polling every 10 minutes acceptable, or should the interval be configurable per repo?
