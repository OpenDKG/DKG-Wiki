// SPDX-License-Identifier: GPL-3.0-or-later
import { useCallback, useEffect, useState, type FormEvent } from 'react'
import {
  formatErrorSentence,
  type ApiClient,
  type FinanceEntryDto,
  type FinanceEntryKindDto,
  type FinanceSummaryResponseDto
} from '../api/client'

interface FinanceViewProps {
  api: ApiClient
  workspaceId: string
  projectId: string
  initialTab?: 'treasury' | 'public'
  onChanged?: () => Promise<void>
}

const KIND_META: Record<FinanceEntryKindDto, { label: string; color: string }> = {
  income: { label: 'Income', color: 'var(--success)' },
  expense: { label: 'Expense', color: 'var(--danger)' },
  budget: { label: 'Budget', color: 'var(--accent)' },
  grant: { label: 'Grant', color: '#8b5cf6' },
  bounty: { label: 'Bounty', color: 'var(--warning)' }
}

function fmtMoney(amount: number, currency = 'USD'): string {
  const num = Number.isFinite(amount) ? amount.toLocaleString(undefined, { maximumFractionDigits: 2 }) : '0'
  return `${num} ${currency}`
}

export function FinanceView(props: FinanceViewProps) {
  const [data, setData] = useState<FinanceSummaryResponseDto | null>(null)
  const [tab, setTab] = useState<'treasury' | 'public'>(props.initialTab ?? 'treasury')

  useEffect(() => {
    if (props.initialTab) setTab(props.initialTab)
  }, [props.initialTab])
  const [filterKind, setFilterKind] = useState<'all' | FinanceEntryKindDto>('all')
  const [publicFilter, setPublicFilter] = useState<'all' | 'grant' | 'bounty' | 'open'>('all')
  const [showForm, setShowForm] = useState(false)

  // New entry form
  const [kind, setKind] = useState<FinanceEntryKindDto>('bounty')
  const [title, setTitle] = useState('')
  const [amount, setAmount] = useState('')
  const [currency, setCurrency] = useState('USD')
  const [category, setCategory] = useState('Engineering')
  const [visibility, setVisibility] = useState<'admin_only' | 'public'>('public')
  const [recipient, setRecipient] = useState('')
  const [description, setDescription] = useState('')

  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [notice, setNotice] = useState<string | null>(null)

  const load = useCallback(async () => {
    if (!props.workspaceId) return
    setError(null)
    try {
      const res = await props.api.getFinanceSummary(props.workspaceId)
      setData(res)
      if (!res.isAdminOrOwner) setTab('public')
    } catch (err) {
      setError(formatErrorSentence(err))
    }
  }, [props.api, props.workspaceId])

  useEffect(() => {
    void load()
  }, [load])

  const handleCreate = async (ev: FormEvent) => {
    ev.preventDefault()
    if (!props.projectId || !title.trim()) return
    const numAmount = Number(amount)
    if (!Number.isFinite(numAmount) || numAmount < 0) {
      setError('Enter a valid non-negative amount.')
      return
    }
    setBusy(true)
    setError(null)
    setNotice(null)
    try {
      await props.api.createFinanceEntry({
        workspaceId: props.workspaceId,
        projectId: props.projectId,
        kind,
        title: title.trim(),
        description: description.trim(),
        amount: numAmount,
        currency,
        category: category.trim() || 'General',
        visibility: kind === 'grant' || kind === 'bounty' ? visibility : 'admin_only',
        recipient: recipient.trim()
      })
      setTitle('')
      setAmount('')
      setDescription('')
      setRecipient('')
      setShowForm(false)
      setNotice(`Added ${KIND_META[kind].label} "${title.trim()}".`)
      await load()
      await props.onChanged?.()
    } catch (err) {
      setError(formatErrorSentence(err))
    } finally {
      setBusy(false)
    }
  }

  const updateStatus = async (entry: FinanceEntryDto, status: FinanceEntryDto['status']) => {
    setBusy(true)
    setError(null)
    try {
      await props.api.updateFinanceEntry(entry.id, { status })
      setNotice(`Updated "${entry.title}" → ${status}.`)
      await load()
    } catch (err) {
      setError(formatErrorSentence(err))
    } finally {
      setBusy(false)
    }
  }

  const toggleVisibility = async (entry: FinanceEntryDto) => {
    setBusy(true)
    setError(null)
    try {
      const next = entry.visibility === 'public' ? 'admin_only' : 'public'
      await props.api.updateFinanceEntry(entry.id, { visibility: next })
      setNotice(`Set "${entry.title}" visibility to ${next === 'public' ? 'Public Board' : 'Admin Only'}.`)
      await load()
    } catch (err) {
      setError(formatErrorSentence(err))
    } finally {
      setBusy(false)
    }
  }

  const handleClaim = async (entry: FinanceEntryDto) => {
    setBusy(true)
    setError(null)
    try {
      await props.api.claimFinanceEntry(entry.id)
      setNotice(`Claimed "${entry.title}" — submitted for Admin/Owner review!`)
      await load()
    } catch (err) {
      setError(formatErrorSentence(err))
    } finally {
      setBusy(false)
    }
  }

  const handleDelete = async (entry: FinanceEntryDto) => {
    setBusy(true)
    setError(null)
    try {
      await props.api.deleteFinanceEntry(entry.id)
      setNotice(`Deleted "${entry.title}".`)
      await load()
    } catch (err) {
      setError(formatErrorSentence(err))
    } finally {
      setBusy(false)
    }
  }

  const isAdmin = Boolean(data?.isAdminOrOwner)
  const totals = data?.totals ?? null
  const privateList = (data?.privateItems ?? []).filter((e) => filterKind === 'all' || e.kind === filterKind)
  const publicList = (data?.publicItems ?? []).filter((e) => {
    if (publicFilter === 'open') return e.status === 'open'
    if (publicFilter === 'grant' || publicFilter === 'bounty') return e.kind === publicFilter
    return true
  })

  return (
    <section className="w-full p-5 space-y-5" data-testid="finance-view">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h1 className="text-xl font-semibold">Finance, Treasury, Grants &amp; Bounties</h1>
          <p className="text-xs mt-0.5" style={{ color: 'var(--text-secondary)' }}>
            Private team budgets, income &amp; expenses (Owners &amp; Admins only) + Public Grants &amp; Bounties board for all members.
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <div className="flex rounded-[6px] border overflow-hidden text-xs" style={{ borderColor: 'var(--border)' }}>
            <button
              type="button"
              onClick={() => setTab('treasury')}
              className="px-3 py-1.5 font-medium cursor-pointer"
              style={{
                backgroundColor: tab === 'treasury' ? 'var(--accent)' : 'var(--surface-1)',
                color: tab === 'treasury' ? '#fff' : 'var(--text-secondary)'
              }}
            >
              🔒 Treasury &amp; Budgets {isAdmin ? '' : '(Admin Only)'}
            </button>
            <button
              type="button"
              onClick={() => setTab('public')}
              className="px-3 py-1.5 font-medium cursor-pointer"
              style={{
                backgroundColor: tab === 'public' ? 'var(--accent)' : 'var(--surface-1)',
                color: tab === 'public' ? '#fff' : 'var(--text-secondary)'
              }}
            >
              🌍 Public Grants &amp; Bounties ({data?.publicItems.length ?? 0})
            </button>
          </div>

          {isAdmin && (
            <button
              type="button"
              onClick={() => setShowForm((v) => !v)}
              className="px-3 py-1.5 rounded-[6px] text-xs font-semibold text-white cursor-pointer"
              style={{ backgroundColor: 'var(--accent)' }}
            >
              {showForm ? 'Close Form' : '+ Add Entry / Grant / Bounty'}
            </button>
          )}
        </div>
      </div>

      {error && (
        <div role="alert" className="rounded-[6px] border px-3 py-2 text-xs" style={{ borderColor: 'var(--danger)', color: 'var(--danger)', backgroundColor: 'var(--surface-2)' }}>
          {error}
        </div>
      )}
      {notice && (
        <div role="status" className="rounded-[6px] border px-3 py-2 text-xs" style={{ borderColor: 'var(--success)', color: 'var(--success)', backgroundColor: 'var(--surface-2)' }}>
          {notice}
        </div>
      )}

      {/* Admin/Owner New Entry Form */}
      {isAdmin && showForm && (
        <form
          onSubmit={(e) => void handleCreate(e)}
          className="rounded-[10px] border p-4 space-y-3 text-xs"
          style={{ backgroundColor: 'var(--surface-1)', borderColor: 'var(--accent)' }}
        >
          <div className="font-semibold text-sm">New Financial Entry, Grant or Bounty</div>
          <div className="grid grid-cols-1 md:grid-cols-4 gap-3">
            <div>
              <label className="block mb-1" style={{ color: 'var(--text-secondary)' }}>Type</label>
              <select
                value={kind}
                onChange={(e) => {
                  const next = e.target.value as FinanceEntryKindDto
                  setKind(next)
                  setVisibility(next === 'grant' || next === 'bounty' ? 'public' : 'admin_only')
                }}
                className="w-full rounded-[6px] border px-2.5 py-1.5"
                style={{ backgroundColor: 'var(--surface-2)', borderColor: 'var(--border)', color: 'var(--text-primary)' }}
              >
                <option value="income">Income / Revenue</option>
                <option value="expense">Expense / Cost</option>
                <option value="budget">Budget Allocation</option>
                <option value="grant">Team Grant</option>
                <option value="bounty">Contributor Bounty</option>
              </select>
            </div>
            <div className="md:col-span-2">
              <label className="block mb-1" style={{ color: 'var(--text-secondary)' }}>Title</label>
              <input
                type="text"
                required
                value={title}
                onChange={(e) => setTitle(e.target.value)}
                placeholder="e.g. DKG Node Integration Bounty or Q2 Cloud Infra Budget"
                className="w-full rounded-[6px] border px-2.5 py-1.5"
                style={{ backgroundColor: 'var(--surface-2)', borderColor: 'var(--border)', color: 'var(--text-primary)' }}
              />
            </div>
            <div className="flex gap-2">
              <div className="flex-1">
                <label className="block mb-1" style={{ color: 'var(--text-secondary)' }}>Amount</label>
                <input
                  type="number"
                  step="any"
                  min="0"
                  required
                  value={amount}
                  onChange={(e) => setAmount(e.target.value)}
                  placeholder="1500"
                  className="w-full rounded-[6px] border px-2.5 py-1.5"
                  style={{ backgroundColor: 'var(--surface-2)', borderColor: 'var(--border)', color: 'var(--text-primary)' }}
                />
              </div>
              <div className="w-24">
                <label className="block mb-1" style={{ color: 'var(--text-secondary)' }}>Currency</label>
                <select
                  value={currency}
                  onChange={(e) => setCurrency(e.target.value)}
                  className="w-full rounded-[6px] border px-2 py-1.5"
                  style={{ backgroundColor: 'var(--surface-2)', borderColor: 'var(--border)', color: 'var(--text-primary)' }}
                >
                  <option value="USD">USD</option>
                  <option value="EUR">EUR</option>
                  <option value="USDC">USDC</option>
                  <option value="TRAC">TRAC</option>
                </select>
              </div>
            </div>
          </div>

          <div className="grid grid-cols-1 md:grid-cols-3 gap-3">
            <div>
              <label className="block mb-1" style={{ color: 'var(--text-secondary)' }}>Category</label>
              <input
                type="text"
                value={category}
                onChange={(e) => setCategory(e.target.value)}
                placeholder="Engineering, Marketing, Infrastructure, Community…"
                className="w-full rounded-[6px] border px-2.5 py-1.5"
                style={{ backgroundColor: 'var(--surface-2)', borderColor: 'var(--border)', color: 'var(--text-primary)' }}
              />
            </div>
            <div>
              <label className="block mb-1" style={{ color: 'var(--text-secondary)' }}>Recipient / Vendor (optional)</label>
              <input
                type="text"
                value={recipient}
                onChange={(e) => setRecipient(e.target.value)}
                placeholder="@handle, team, or vendor"
                className="w-full rounded-[6px] border px-2.5 py-1.5"
                style={{ backgroundColor: 'var(--surface-2)', borderColor: 'var(--border)', color: 'var(--text-primary)' }}
              />
            </div>
            <div>
              <label className="block mb-1" style={{ color: 'var(--text-secondary)' }}>Visibility</label>
              <select
                value={kind === 'grant' || kind === 'bounty' ? visibility : 'admin_only'}
                disabled={kind !== 'grant' && kind !== 'bounty'}
                onChange={(e) => setVisibility(e.target.value as 'admin_only' | 'public')}
                className="w-full rounded-[6px] border px-2.5 py-1.5 disabled:opacity-60"
                style={{ backgroundColor: 'var(--surface-2)', borderColor: 'var(--border)', color: 'var(--text-primary)' }}
              >
                <option value="admin_only">🔒 Admin &amp; Owner Only</option>
                {(kind === 'grant' || kind === 'bounty') && (
                  <option value="public">🌍 Public Grants &amp; Bounties Board</option>
                )}
              </select>
            </div>
          </div>

          <div>
            <label className="block mb-1" style={{ color: 'var(--text-secondary)' }}>Description / Acceptance Criteria</label>
            <textarea
              rows={2}
              value={description}
              onChange={(e) => setDescription(e.target.value)}
              placeholder="Deliverables, payout conditions, or budget notes…"
              className="w-full rounded-[6px] border px-2.5 py-1.5"
              style={{ backgroundColor: 'var(--surface-2)', borderColor: 'var(--border)', color: 'var(--text-primary)' }}
            />
          </div>

          <div className="flex justify-end gap-2">
            <button
              type="button"
              onClick={() => setShowForm(false)}
              className="px-3 py-1.5 rounded-[6px] border cursor-pointer"
              style={{ borderColor: 'var(--border)' }}
            >
              Cancel
            </button>
            <button
              type="submit"
              disabled={busy}
              className="px-4 py-1.5 rounded-[6px] font-semibold text-white cursor-pointer"
              style={{ backgroundColor: 'var(--accent)' }}
            >
              Save Entry
            </button>
          </div>
        </form>
      )}

      {tab === 'treasury' ? (
        !isAdmin ? (
          <div
            className="rounded-[12px] border p-8 text-center space-y-3"
            style={{ backgroundColor: 'var(--surface-1)', borderColor: 'var(--border)' }}
          >
            <div className="text-lg font-semibold">🔒 Private Treasury — Owners &amp; Admins Only</div>
            <p className="text-xs max-w-md mx-auto" style={{ color: 'var(--text-secondary)' }}>
              Your current workspace role is <strong>{data?.role ?? 'member'}</strong>. Internal budgets, revenue, and expenses are restricted to Workspace Owners and Admins.
            </p>
            <button
              type="button"
              onClick={() => setTab('public')}
              className="px-4 py-1.5 rounded-[6px] text-xs font-semibold text-white cursor-pointer"
              style={{ backgroundColor: 'var(--accent)' }}
            >
              View Public Grants &amp; Bounties →
            </button>
          </div>
        ) : (
          <div className="space-y-5">
            {/* KPI Summary Strip */}
            {totals && (
              <div className="grid grid-cols-2 lg:grid-cols-5 gap-3">
                {[
                  { label: 'Net Balance', val: fmtMoney(totals.netBalance), color: totals.netBalance >= 0 ? 'var(--success)' : 'var(--danger)' },
                  { label: 'Total Income', val: fmtMoney(totals.totalIncome), color: 'var(--success)' },
                  { label: 'Total Expenses', val: fmtMoney(totals.totalExpense), color: 'var(--danger)' },
                  { label: 'Planned Budget', val: fmtMoney(totals.totalBudget), color: 'var(--accent)' },
                  { label: 'Grants & Open Bounties', val: fmtMoney(totals.grantsCommitted + totals.bountiesOpen), color: '#8b5cf6' }
                ].map((kpi) => (
                  <div
                    key={kpi.label}
                    className="rounded-[10px] border p-3.5 space-y-1"
                    style={{ backgroundColor: 'var(--surface-1)', borderColor: 'var(--border)' }}
                  >
                    <div className="text-[11px] uppercase tracking-wider font-semibold" style={{ color: 'var(--text-secondary)' }}>
                      {kpi.label}
                    </div>
                    <div className="text-lg font-bold tabular-nums" style={{ color: kpi.color }}>
                      {kpi.val}
                    </div>
                  </div>
                ))}
              </div>
            )}

            {/* Category Breakdown Bar Chart */}
            {totals && totals.categories.length > 0 && (
              <div
                className="rounded-[10px] border p-4 space-y-3"
                style={{ backgroundColor: 'var(--surface-1)', borderColor: 'var(--border)' }}
              >
                <div className="text-xs font-semibold uppercase tracking-wider" style={{ color: 'var(--text-secondary)' }}>
                  Budget vs Expense &amp; Income by Category
                </div>
                <div className="space-y-2.5">
                  {totals.categories.map((cat) => {
                    const max = Math.max(cat.budget, cat.expense, cat.income, 1)
                    return (
                      <div key={cat.name} className="space-y-1 text-xs">
                        <div className="flex items-center justify-between">
                          <span className="font-medium">{cat.name}</span>
                          <span className="font-mono text-[11px]" style={{ color: 'var(--text-secondary)' }}>
                            Income: {fmtMoney(cat.income)} · Expense: {fmtMoney(cat.expense)} · Budget: {fmtMoney(cat.budget)}
                          </span>
                        </div>
                        <div className="grid grid-cols-3 gap-1.5 h-2">
                          <div className="rounded overflow-hidden" style={{ backgroundColor: 'var(--surface-2)' }}>
                            <div className="h-full" style={{ width: `${(cat.income / max) * 100}%`, backgroundColor: 'var(--success)' }} />
                          </div>
                          <div className="rounded overflow-hidden" style={{ backgroundColor: 'var(--surface-2)' }}>
                            <div className="h-full" style={{ width: `${(cat.expense / max) * 100}%`, backgroundColor: 'var(--danger)' }} />
                          </div>
                          <div className="rounded overflow-hidden" style={{ backgroundColor: 'var(--surface-2)' }}>
                            <div className="h-full" style={{ width: `${(cat.budget / max) * 100}%`, backgroundColor: 'var(--accent)' }} />
                          </div>
                        </div>
                      </div>
                    )
                  })}
                </div>
              </div>
            )}

            {/* Filter & Full Treasury Table */}
            <div className="space-y-2.5">
              <div className="flex flex-wrap items-center gap-1.5">
                {(['all', 'income', 'expense', 'budget', 'grant', 'bounty'] as const).map((k) => (
                  <button
                    key={k}
                    type="button"
                    onClick={() => setFilterKind(k)}
                    className="px-2.5 py-1 rounded-[6px] border text-xs capitalize cursor-pointer"
                    style={{
                      backgroundColor: filterKind === k ? 'var(--accent)' : 'var(--surface-1)',
                      borderColor: filterKind === k ? 'var(--accent)' : 'var(--border)',
                      color: filterKind === k ? '#fff' : 'var(--text-secondary)'
                    }}
                  >
                    {k}
                  </button>
                ))}
              </div>

              <div
                className="rounded-[10px] border overflow-x-auto"
                style={{ backgroundColor: 'var(--surface-1)', borderColor: 'var(--border)' }}
              >
                {privateList.length === 0 ? (
                  <div className="p-6 text-center text-xs" style={{ color: 'var(--text-secondary)' }}>
                    No financial entries yet. Click <strong>+ Add Entry / Grant / Bounty</strong> above to start tracking your team treasury.
                  </div>
                ) : (
                  <table className="w-full text-xs text-left border-collapse">
                    <thead>
                      <tr className="border-b" style={{ borderColor: 'var(--border)', color: 'var(--text-secondary)' }}>
                        <th className="px-3 py-2">Type</th>
                        <th className="px-3 py-2">Title &amp; Category</th>
                        <th className="px-3 py-2">Amount</th>
                        <th className="px-3 py-2">Visibility</th>
                        <th className="px-3 py-2">Status</th>
                        <th className="px-3 py-2 text-right">Actions</th>
                      </tr>
                    </thead>
                    <tbody>
                      {privateList.map((e) => (
                        <tr key={e.id} className="border-b" style={{ borderColor: 'var(--border)' }}>
                          <td className="px-3 py-2">
                            <span
                              className="px-1.5 py-0.5 rounded text-[10px] font-bold uppercase"
                              style={{ backgroundColor: 'var(--surface-2)', color: KIND_META[e.kind].color }}
                            >
                              {KIND_META[e.kind].label}
                            </span>
                          </td>
                          <td className="px-3 py-2">
                            <div className="font-semibold">{e.title}</div>
                            <div className="text-[11px]" style={{ color: 'var(--text-disabled)' }}>
                              {e.category}
                              {e.recipient ? ` · ${e.recipient}` : ''}
                              {e.claimedByName ? ` · Claimed by ${e.claimedByName}` : ''}
                            </div>
                          </td>
                          <td className="px-3 py-2 font-mono font-semibold" style={{ color: KIND_META[e.kind].color }}>
                            {fmtMoney(e.amount, e.currency)}
                          </td>
                          <td className="px-3 py-2">
                            {e.kind === 'grant' || e.kind === 'bounty' ? (
                              <button
                                type="button"
                                onClick={() => void toggleVisibility(e)}
                                className="px-2 py-0.5 rounded border text-[11px] cursor-pointer"
                                style={{ borderColor: 'var(--border)', color: e.visibility === 'public' ? 'var(--success)' : 'var(--text-secondary)' }}
                              >
                                {e.visibility === 'public' ? '🌍 Public' : '🔒 Admin'}
                              </button>
                            ) : (
                              <span className="text-[11px]" style={{ color: 'var(--text-disabled)' }}>🔒 Admin</span>
                            )}
                          </td>
                          <td className="px-3 py-2 font-mono uppercase text-[11px]">{e.status.replace('_', ' ')}</td>
                          <td className="px-3 py-2 text-right space-x-1.5 whitespace-nowrap">
                            {e.status !== 'paid' && (
                              <button
                                type="button"
                                disabled={busy}
                                onClick={() => void updateStatus(e, 'paid')}
                                className="px-2 py-0.5 rounded border cursor-pointer"
                                style={{ borderColor: 'var(--success)', color: 'var(--success)' }}
                              >
                                ✓ Mark Paid
                              </button>
                            )}
                            <button
                              type="button"
                              disabled={busy}
                              onClick={() => void handleDelete(e)}
                              className="px-2 py-0.5 rounded border cursor-pointer"
                              style={{ borderColor: 'var(--danger)', color: 'var(--danger)' }}
                            >
                              Delete
                            </button>
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                )}
              </div>
            </div>
          </div>
        )
      ) : (
        /* Public Grants & Bounties Board (Visible to ALL workspace members) */
        <div className="space-y-4">
          <div className="flex flex-wrap items-center gap-1.5">
            {(
              [
                ['all', `All Public (${data?.publicItems.length ?? 0})`],
                ['open', 'Open to Claim'],
                ['grant', 'Grants'],
                ['bounty', 'Bounties']
              ] as const
            ).map(([id, label]) => (
              <button
                key={id}
                type="button"
                onClick={() => setPublicFilter(id)}
                className="px-3 py-1 rounded-[6px] border text-xs cursor-pointer"
                style={{
                  backgroundColor: publicFilter === id ? 'var(--accent)' : 'var(--surface-1)',
                  borderColor: publicFilter === id ? 'var(--accent)' : 'var(--border)',
                  color: publicFilter === id ? '#fff' : 'var(--text-secondary)'
                }}
              >
                {label}
              </button>
            ))}
          </div>

          {publicList.length === 0 ? (
            <div
              className="rounded-[10px] border p-8 text-center text-xs"
              style={{ backgroundColor: 'var(--surface-1)', borderColor: 'var(--border)', color: 'var(--text-secondary)' }}
            >
              No public grants or bounties published yet.
              {isAdmin && ' Click "+ Add Entry / Grant / Bounty" above and choose Public visibility to fund one!'}
            </div>
          ) : (
            <div className="grid grid-cols-1 md:grid-cols-2 xl:grid-cols-3 gap-4">
              {publicList.map((item) => (
                <article
                  key={item.id}
                  className="rounded-[12px] border p-4 space-y-3 flex flex-col justify-between"
                  style={{ backgroundColor: 'var(--surface-1)', borderColor: 'var(--border)' }}
                >
                  <div className="space-y-2">
                    <div className="flex items-center justify-between gap-2">
                      <span
                        className="px-2 py-0.5 rounded text-[10px] font-bold uppercase"
                        style={{ backgroundColor: 'var(--surface-2)', color: KIND_META[item.kind].color }}
                      >
                        {KIND_META[item.kind].label} · {item.category}
                      </span>
                      <span className="text-sm font-bold font-mono" style={{ color: 'var(--success)' }}>
                        {fmtMoney(item.amount, item.currency)}
                      </span>
                    </div>
                    <h2 className="text-sm font-semibold leading-snug">{item.title}</h2>
                    {item.description && (
                      <p className="text-xs leading-relaxed whitespace-pre-wrap" style={{ color: 'var(--text-secondary)' }}>
                        {item.description}
                      </p>
                    )}
                    <div className="text-[11px]" style={{ color: 'var(--text-disabled)' }}>
                      Status: <strong className="uppercase">{item.status.replace('_', ' ')}</strong>
                      {item.claimedByName && ` · Claimed by ${item.claimedByName}`}
                    </div>
                  </div>

                  <div className="flex flex-wrap items-center gap-2 pt-2 border-t" style={{ borderColor: 'var(--border)' }}>
                    {item.status === 'open' && (
                      <button
                        type="button"
                        disabled={busy}
                        onClick={() => void handleClaim(item)}
                        className="px-3 py-1 rounded-[6px] text-xs font-semibold text-white cursor-pointer"
                        style={{ backgroundColor: 'var(--accent)' }}
                      >
                        ✋ Claim / Apply
                      </button>
                    )}
                    {isAdmin && item.status !== 'paid' && (
                      <button
                        type="button"
                        disabled={busy}
                        onClick={() => void updateStatus(item, 'paid')}
                        className="px-2.5 py-1 rounded-[6px] border text-xs cursor-pointer"
                        style={{ borderColor: 'var(--success)', color: 'var(--success)' }}
                      >
                        ✓ Approve &amp; Pay
                      </button>
                    )}
                  </div>
                </article>
              ))}
            </div>
          )}
        </div>
      )}
    </section>
  )
}
