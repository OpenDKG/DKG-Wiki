# Team Onboarding Guide (`mode: collaborative`)

Use Wiki.js 3.x under `/dkg/<graphSlug>/` as the human-readable, non-expiring UI and archive for your team's DKG Context Graphs, Working Memory (WM) drafts, Shared Working Memory (SWM) plans/handoffs/boards, and coding-agent coordination.

## 1. Team Leader Setup

1. Install and start a standard **Wiki.js 3.x** instance and a local **OriginTrail DKG V10 Edge Node** (`http://127.0.0.1:9200`).
2. Create a non-admin Wiki.js service-account Personal Access Token (`pages:read`, `pages`, `approvals` — never `manage:*` or `use:mcp`) and export both tokens:
   ```bash
   export WIKIJS_TOKEN="<your-wikijs-pat>"
   export DKG_TOKEN="<your-dkg-node-token>"
   ```
3. Run `wikijs-dkg setup` (`--site-id` is auto-discovered from Wiki.js if omitted) to create (or attach) the project's Context Graph + subgraphs and write a credential-free `wikijs-dkg.config.json`:
   ```bash
   wikijs-dkg setup \
     --wikijs-url https://wiki.example.org \
     --token-env WIKIJS_TOKEN \
     --dkg-url http://127.0.0.1:9200 \
     --dkg-token-env DKG_TOKEN \
     --context-graph opendkg \
     --create-context-graph "OpenDKG Team" \
     --subgraph plans --subgraph sessions \
     --live
   ```
4. Start syncing (`wikijs-dkg sync` or `wikijs-dkg serve`).
5. Copy the printed **Teammate Coding-Agent Onboarding Prompt** (or run `wikijs-dkg invite` anytime later) — it contains zero secrets and gives any new teammate's coding agent one-shot setup instructions.

## 2. How Collaboration Works Under `/dkg/<graphSlug>/`

| Wiki.js Path | DKG Layer | Behaviour |
| --- | --- | --- |
| `/dkg/<graphSlug>/_index` | Metadata | Auto-generated overview of mounted subgraphs and counts |
| `/dkg/<graphSlug>/<subgraph>/drafts/<slug>` | Working Memory (WM) | Personal/agent drafts (`publishState: 'draft'`). Edit in Wiki.js or via DKG WM. |
| `/dkg/<graphSlug>/<subgraph>/plans/<slug>` | SWM (durable) | Active & completed dev plans. Auto-refreshed while `status: active`. |
| `/dkg/<graphSlug>/<subgraph>/handoffs/<slug>` | SWM (durable) | Session handoffs. Most recent *N* (default 10) auto-refreshed before TTL expiry. |
| `/dkg/<graphSlug>/<subgraph>/decisions/<slug>` | SWM (durable) | Team decisions and ADRs. |
| `/dkg/<graphSlug>/<subgraph>/orchestration/_board` | SWM (read-only) | Live coordination board rendered from DKG tasks, results, and reviews. |

**Promoting a draft to team SWM:** Either **publish** the draft inside `drafts/`, or **move** it out of `drafts/` into `plans/`, `handoffs/`, or `decisions/`.

**Surviving SWM expiry:** When SWM TTL expires, Wiki.js keeps every page permanently (`Archived in Wiki.js (SWM expired)`). Active plans and recent handoffs are automatically re-hydrated into SWM; completed items stay archived unless restored on demand via `wikijs-dkg rehydrate --all` or MCP `wiki_rehydrate_to_swm`.

## 3. Teammate Join (One Prompt to Their Coding Agent)

A new developer installs Wiki.js access (their own non-admin PAT) and a local DKG Edge Node, exports `WIKIJS_TOKEN` and `DKG_TOKEN`, and passes the leader's prompt to their coding agent (or runs directly):

```bash
wikijs-dkg join \
  --wikijs-url https://wiki.example.org \
  --site-id <wiki-site-uuid> \
  --token-env WIKIJS_TOKEN \
  --dkg-url http://127.0.0.1:9200 \
  --dkg-token-env DKG_TOKEN \
  --context-graph "<context-graph-id>" \
  --graph-slug opendkg \
  --curator-peer "<curator-peer-id>" \
  --live
```

`join` connects their DKG Edge Node, requests Context Graph membership if needed, immediately **re-hydrates** active plans and recent handoffs from Wiki.js into their local SWM, and prints an MCP config connecting both **native Wiki.js `/_mcp`** and **`wikijs-dkg mcp --stdio`** so their agent has full team context right away alongside GitHub.
