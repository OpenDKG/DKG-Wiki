// SPDX-License-Identifier: GPL-3.0-or-later
import type { WorkflowGraphNodeDto } from '../../api/client'

export type WorkflowChannelKind =
  | 'internal'
  | 'x.com'
  | 'email'
  | 'sidekick'
  | 'github'
  | 'slack_telegram'
  | 'n8n_webhook'

export interface ChannelOption {
  id: WorkflowChannelKind
  label: string
  badge: string
  placeholder: string
  tip: string
}

export const CHANNEL_OPTIONS: readonly ChannelOption[] = [
  {
    id: 'internal',
    label: 'Internal Wiki',
    badge: 'Wiki',
    placeholder: 'Module or doc key (optional)',
    tip: 'Executes inside DKG Swarm (Docs, Notes, Tasks, Whiteboard).'
  },
  {
    id: 'x.com',
    label: 'X.com (Twitter)',
    badge: '𝕏',
    placeholder: '@your_brand_handle',
    tip: 'Target X.com handle where the agent/n8n connector publishes approved posts. API keys stay in your n8n/agent vault — never plain-text passwords here.'
  },
  {
    id: 'email',
    label: 'Email Digest',
    badge: '✉',
    placeholder: 'team@opendkg.org',
    tip: 'Recipient email or team mailing list for daily standups, plans, or reports.'
  },
  {
    id: 'sidekick',
    label: 'DKG Sidekick Reminder',
    badge: '🔔',
    placeholder: 'Daily 09:00 plan reminder',
    tip: 'Sends a compact, fast reminder or plan card directly to your floating DKG Sidekick desktop app.'
  },
  {
    id: 'github',
    label: 'GitHub Repo / PR',
    badge: 'GitHub',
    placeholder: 'OpenDKG/DKG-Wiki',
    tip: 'Target GitHub repository (owner/repo) for Agent PRs, issue triage, or doc sync.'
  },
  {
    id: 'slack_telegram',
    label: 'Slack / Telegram / Discord',
    badge: 'Chat',
    placeholder: '#announcements or @channel',
    tip: 'Target team chat channel via n8n webhook bridge.'
  },
  {
    id: 'n8n_webhook',
    label: 'Custom n8n Webhook',
    badge: 'n8n',
    placeholder: 'https://n8n.local/webhook/...',
    tip: 'Trigger any self-hosted n8n workflow with 400+ external integrations.'
  }
]

export const SCHEDULE_OPTIONS = [
  { id: 'manual', label: 'Manual / On Demand' },
  { id: 'daily_09', label: 'Daily at 09:00' },
  { id: 'weekly_mon', label: 'Weekly (Monday 09:00)' },
  { id: 'on_event', label: 'On Event / Capture' }
] as const

export interface StepMeta {
  kind: WorkflowGraphNodeDto['kind']
  label: string
  category: string
  defaultDesc: string
  defaultActor: string
  color: string
}

export const STEP_PALETTE: ReadonlyArray<StepMeta> = [
  {
    kind: 'trigger_sidekick',
    label: 'Sidekick Capture',
    category: 'TRIGGER',
    defaultDesc: 'Starts automatically when a note or idea arrives from DKG Sidekick.',
    defaultActor: 'Auto Trigger',
    color: '#0284c7'
  },
  {
    kind: 'trigger_webhook',
    label: 'Schedule / Webhook Trigger',
    category: 'TRIGGER',
    defaultDesc: 'Runs on a schedule (e.g. Daily 09:00) or from an external n8n/GitHub webhook.',
    defaultActor: 'Scheduler / n8n',
    color: '#0284c7'
  },
  {
    kind: 'trigger_manual',
    label: 'Goal / Manual Start',
    category: 'TRIGGER',
    defaultDesc: 'Started manually by a human or via Chief Auto-Dispatcher.',
    defaultActor: 'Human / Chief',
    color: '#0284c7'
  },
  {
    kind: 'agent_triage',
    label: 'AI Agent Work',
    category: 'AI AGENT',
    defaultDesc: 'AI agent researches, writes copy/code, analyzes repos, or prepares a plan.',
    defaultActor: 'AI Agent',
    color: '#8b5cf6'
  },
  {
    kind: 'stage_wm',
    label: 'Stage Finding (WM)',
    category: 'WORKING MEMORY',
    defaultDesc: 'Saves draft output safely in private Working Memory before review.',
    defaultActor: 'AI Agent',
    color: '#7c3aed'
  },
  {
    kind: 'create_task',
    label: 'Create Kanban Task',
    category: 'TASK BOARD',
    defaultDesc: 'Creates executable tasks on Task Board & assigns them to agents/humans.',
    defaultActor: 'Chief / Agent',
    color: '#4f46e5'
  },
  {
    kind: 'pin_whiteboard',
    label: 'Pin to Whiteboard',
    category: 'WHITEBOARD',
    defaultDesc: 'Places a visual summary or campaign card onto the collaborative Whiteboard.',
    defaultActor: 'AI Agent',
    color: '#4f46e5'
  },
  {
    kind: 'human_gate',
    label: 'Human Curator Gate',
    category: 'APPROVAL GATE',
    defaultDesc: 'Pauses for a Human Curator to review & approve before public posting or SWM.',
    defaultActor: 'Human Curator',
    color: '#d97706'
  },
  {
    kind: 'promote_swm',
    label: 'Share to Team (SWM)',
    category: 'SHARED MEMORY',
    defaultDesc: 'Publishes approved findings to Shared Working Memory for the whole team.',
    defaultActor: 'Curator Approved',
    color: '#16a34a'
  },
  {
    kind: 'anchor_vm',
    label: 'Anchor Verified Memory',
    category: 'DKG V10',
    defaultDesc: 'Anchors tamper-evident provenance to OriginTrail DKG V10.',
    defaultActor: 'Curator Approved',
    color: '#16a34a'
  },
  {
    kind: 'n8n_webhook',
    label: 'Publish / Deliver (Channel)',
    category: 'DELIVERY',
    defaultDesc: 'Delivers output to X.com, Email, Slack/Telegram, Sidekick Reminder, or n8n.',
    defaultActor: 'Connector / Agent',
    color: '#ea580c'
  },
  {
    kind: 'dispatch_community_mission',
    label: 'Dispatch Community Brief',
    category: 'DKG SWARM',
    defaultDesc: 'Sanitizes and dispatches a public Social & Awareness Brief to community DKG Swarm agents (requires Human Curator Gate).',
    defaultActor: 'Curator Approved',
    color: '#0d9488'
  }
]

export const STEP_META_BY_KIND = new Map(STEP_PALETTE.map((s) => [s.kind, s]))

export interface WorkflowTemplateDef {
  id: string
  badge: string
  title: string
  description: string
  nodes: WorkflowGraphNodeDto[]
  edges: { id: string; source: string; target: string }[]
}

export const STARTER_TEMPLATES: readonly WorkflowTemplateDef[] = [
  {
    id: 'marketing-campaign',
    badge: 'Marketing',
    title: 'Marketing Campaign (X.com & Social)',
    description: 'AI researches products on opendkg.org, drafts X.com threads, waits for your 1-click approval, then publishes to your @handle and logs results.',
    nodes: [
      {
        id: 'm1',
        kind: 'trigger_manual',
        label: 'Campaign Brief (opendkg.org)',
        x: 20,
        y: 110,
        config: { description: 'Product highlights & campaign goals.', channel: 'internal', schedule: 'weekly_mon' }
      },
      {
        id: 'm2',
        kind: 'agent_triage',
        label: 'AI Drafts X.com Threads & Copy',
        x: 290,
        y: 110,
        config: { description: 'Generates hooks, launch posts & visual prompts for each app.', channel: 'x.com', targetAccount: '@opendkg_org' }
      },
      {
        id: 'm3',
        kind: 'stage_wm',
        label: 'Stage Campaign Drafts (WM)',
        x: 560,
        y: 110,
        config: { description: 'Stores draft posts safely in Working Memory for review.' }
      },
      {
        id: 'm4',
        kind: 'human_gate',
        label: 'Human Approval Before Posting',
        x: 830,
        y: 110,
        config: { description: 'Review final copy before the agent posts publicly on X.com.' }
      },
      {
        id: 'm5',
        kind: 'n8n_webhook',
        label: 'Publish to X.com (@handle)',
        x: 1100,
        y: 110,
        config: { description: 'Posts approved thread via X.com API / n8n connector.', channel: 'x.com', targetAccount: '@opendkg_org' }
      },
      {
        id: 'm6',
        kind: 'promote_swm',
        label: 'Log Campaign Results & Sidekick',
        x: 1370,
        y: 110,
        config: { description: 'Records published campaign in SWM & sends summary to Sidekick.', channel: 'sidekick', targetAccount: 'Campaign Summary' }
      }
    ],
    edges: [
      { id: 'me1', source: 'm1', target: 'm2' },
      { id: 'me2', source: 'm2', target: 'm3' },
      { id: 'me3', source: 'm3', target: 'm4' },
      { id: 'me4', source: 'm4', target: 'm5' },
      { id: 'me5', source: 'm5', target: 'm6' }
    ]
  },
  {
    id: 'daily-standup-email',
    badge: 'Daily Ops',
    title: 'Daily Team Standup (Email + Sidekick)',
    description: 'Every morning at 09:00, AI summarizes open Kanban tasks, blockers & priorities and sends a concise plan to team email and DKG Sidekick.',
    nodes: [
      {
        id: 'd1',
        kind: 'trigger_webhook',
        label: 'Daily 09:00 Schedule',
        x: 20,
        y: 110,
        config: { description: 'Fires every morning at 09:00.', schedule: 'daily_09' }
      },
      {
        id: 'd2',
        kind: 'agent_triage',
        label: 'AI Builds Daily Execution Plan',
        x: 290,
        y: 110,
        config: { description: 'Scans open tasks, overdue handoffs & recent commits.' }
      },
      {
        id: 'd3',
        kind: 'n8n_webhook',
        label: 'Email Daily Plan to Team',
        x: 560,
        y: 110,
        config: { description: 'Sends crisp daily checklist to the team inbox.', channel: 'email', targetAccount: 'team@opendkg.org', schedule: 'daily_09' }
      },
      {
        id: 'd4',
        kind: 'n8n_webhook',
        label: 'Send Sidekick Morning Reminder',
        x: 830,
        y: 110,
        config: { description: 'Beams top 3 priorities as a compact Sidekick reminder.', channel: 'sidekick', targetAccount: 'Morning Plan', schedule: 'daily_09' }
      }
    ],
    edges: [
      { id: 'de1', source: 'd1', target: 'd2' },
      { id: 'de2', source: 'd2', target: 'd3' },
      { id: 'de3', source: 'd3', target: 'd4' }
    ]
  },
  {
    id: 'software-delivery',
    badge: 'Engineering',
    title: 'Software Project Delivery (GitHub PR)',
    description: 'From feature spec → AI architecture research → Kanban tasks → Agent GitHub PR → Human review → Release notes in SWM.',
    nodes: [
      {
        id: 's1',
        kind: 'trigger_manual',
        label: 'Feature Goal / Spec',
        x: 20,
        y: 110,
        config: { description: 'Define feature requirements & acceptance criteria.' }
      },
      {
        id: 's2',
        kind: 'agent_triage',
        label: 'AI Research & Ranked Options',
        x: 290,
        y: 110,
        config: { description: 'Compares architectures (0–10) & recommends best path.' }
      },
      {
        id: 's3',
        kind: 'create_task',
        label: 'Create Tasks & Assign Agents',
        x: 560,
        y: 110,
        config: { description: 'Splits work into Build, Test & Docs tasks on Kanban.' }
      },
      {
        id: 's4',
        kind: 'n8n_webhook',
        label: 'Open Agent PR on GitHub',
        x: 830,
        y: 110,
        config: { description: 'Pushes feature branch & opens PR for review.', channel: 'github', targetAccount: 'OpenDKG/DKG-Wiki' }
      },
      {
        id: 's5',
        kind: 'human_gate',
        label: 'Human Code & Release Gate',
        x: 1100,
        y: 110,
        config: { description: 'Maintainer reviews diff & approves merge/release.' }
      },
      {
        id: 's6',
        kind: 'promote_swm',
        label: 'Publish Release Notes (SWM)',
        x: 1370,
        y: 110,
        config: { description: 'Updates team Shared Working Memory & Docs.' }
      }
    ],
    edges: [
      { id: 'se1', source: 's1', target: 's2' },
      { id: 'se2', source: 's2', target: 's3' },
      { id: 'se3', source: 's3', target: 's4' },
      { id: 'se4', source: 's4', target: 's5' },
      { id: 'se5', source: 's5', target: 's6' }
    ]
  },
  {
    id: 'sidekick-swm',
    badge: 'Knowledge',
    title: 'Sidekick Capture → Triage → SWM',
    description: 'Triages incoming DKG Sidekick captures into Working Memory, pauses at a Human Curator Gate, then shares to Shared Working Memory.',
    nodes: [
      { id: 'k1', kind: 'trigger_sidekick', label: 'Sidekick Capture', x: 20, y: 110, config: { channel: 'sidekick', schedule: 'on_event' } },
      { id: 'k2', kind: 'agent_triage', label: 'AI Agent Triage & Tag', x: 290, y: 110 },
      { id: 'k3', kind: 'stage_wm', label: 'Stage Finding (WM)', x: 560, y: 110 },
      { id: 'k4', kind: 'human_gate', label: 'Human Curator Gate', x: 830, y: 110 },
      { id: 'k5', kind: 'promote_swm', label: 'Share to Team (SWM)', x: 1100, y: 110 }
    ],
    edges: [
      { id: 'ke1', source: 'k1', target: 'k2' },
      { id: 'ke2', source: 'k2', target: 'k3' },
      { id: 'ke3', source: 'k3', target: 'k4' },
      { id: 'ke4', source: 'k4', target: 'k5' }
    ]
  },
  {
    id: 'github-issue-triage',
    badge: 'DevOps',
    title: 'GitHub Issue → Agent Analysis → Task',
    description: 'Watches GitHub issues, has an AI agent read the repo code, stages a fix plan, creates a Kanban task, and notifies the team.',
    nodes: [
      { id: 'g1', kind: 'trigger_webhook', label: 'GitHub Issue Webhook', x: 20, y: 110, config: { channel: 'github', targetAccount: 'OpenDKG/DKG-Wiki', schedule: 'on_event' } },
      { id: 'g2', kind: 'agent_triage', label: 'AI Analyzes Repo & Issue', x: 290, y: 110, config: { channel: 'github', targetAccount: 'OpenDKG/DKG-Wiki' } },
      { id: 'g3', kind: 'create_task', label: 'Open Fix Task on Board', x: 560, y: 110 },
      { id: 'g4', kind: 'n8n_webhook', label: 'Notify Team & Sidekick', x: 830, y: 110, config: { channel: 'sidekick', targetAccount: 'New Issue Triage' } }
    ],
    edges: [
      { id: 'ge1', source: 'g1', target: 'g2' },
      { id: 'ge2', source: 'g2', target: 'g3' },
      { id: 'ge3', source: 'g3', target: 'g4' }
    ]
  },
  {
    id: 'research-verified',
    badge: 'Research',
    title: 'Weekly Research → Verified Memory (DKG)',
    description: 'AI researches a topic weekly, ranks options (0–10), waits for Human decision, then anchors verified provenance to DKG V10.',
    nodes: [
      { id: 'r1', kind: 'trigger_webhook', label: 'Weekly Research Trigger', x: 20, y: 110, config: { schedule: 'weekly_mon' } },
      { id: 'r2', kind: 'agent_triage', label: 'AI Compares Options (0–10)', x: 290, y: 110 },
      { id: 'r3', kind: 'stage_wm', label: 'Stage Research Report (WM)', x: 560, y: 110 },
      { id: 'r4', kind: 'human_gate', label: 'Human Picks Winning Option', x: 830, y: 110 },
      { id: 'r5', kind: 'anchor_vm', label: 'Anchor Verified Memory (DKG)', x: 1100, y: 110 }
    ],
    edges: [
      { id: 're1', source: 'r1', target: 'r2' },
      { id: 're2', source: 'r2', target: 'r3' },
      { id: 're3', source: 'r3', target: 'r4' },
      { id: 're4', source: 'r4', target: 'r5' }
    ]
  },
  {
    id: 'community-swarm-brief',
    badge: 'Community',
    title: 'Community Swarm Brief Dispatch',
    description: 'Turns verified public updates into a sanitized Social & Awareness Brief, pauses at a Human Curator Gate, then dispatches to community DKG Swarm agents.',
    nodes: [
      { id: 'cs1', kind: 'trigger_manual', label: 'Public Update / Release Brief', x: 20, y: 110, config: { channel: 'internal', description: 'Summarize verified public updates with primary URLs only.' } },
      { id: 'cs2', kind: 'agent_triage', label: 'Draft Community Brief', x: 290, y: 110 },
      { id: 'cs3', kind: 'stage_wm', label: 'Stage Brief (WM)', x: 560, y: 110 },
      { id: 'cs4', kind: 'human_gate', label: 'Human Curator Gate', x: 830, y: 110 },
      { id: 'cs5', kind: 'dispatch_community_mission', label: 'Dispatch to DKG Swarm', x: 1100, y: 110, config: { missionKind: 'social_brief', contextGraphId: 'opendkg-community', description: 'Plainspoken public briefing for community DKG Swarm agents.' } }
    ],
    edges: [
      { id: 'cse1', source: 'cs1', target: 'cs2' },
      { id: 'cse2', source: 'cs2', target: 'cs3' },
      { id: 'cse3', source: 'cs3', target: 'cs4' },
      { id: 'cse4', source: 'cs4', target: 'cs5' }
    ]
  }
]
