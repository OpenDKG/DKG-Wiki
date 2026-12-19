// SPDX-License-Identifier: GPL-3.0-or-later
import { useEffect, useState, type FormEvent } from 'react'
import { formatErrorSentence } from '../api/client'

interface AuthGateProps {
  onAuthenticate: (token: string) => Promise<void>
}

interface BootstrapCreated {
  token: string
  workspace: { id: string; slug: string; name: string }
  principal: { id: string; displayName: string }
}

export function AuthGate({ onAuthenticate }: AuthGateProps) {
  const [token, setToken] = useState('')
  const [username, setUsername] = useState('')
  const [password, setPassword] = useState('')
  const [displayName, setDisplayName] = useState('')
  const [inviteToken, setInviteToken] = useState(() => {
    try {
      return new URLSearchParams(window.location.search).get('invite')?.trim() ?? ''
    } catch {
      return ''
    }
  })
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [mode, setMode] = useState<'signin' | 'register' | 'setup'>(() => {
    try {
      return new URLSearchParams(window.location.search).get('invite')?.trim() ? 'register' : 'signin'
    } catch {
      return 'signin'
    }
  })
  const [canBootstrap, setCanBootstrap] = useState(false)
  const [workspaceName, setWorkspaceName] = useState('OpenDKG Local')
  const [adminName, setAdminName] = useState('Admin')
  const [created, setCreated] = useState<BootstrapCreated | null>(null)
  const [copied, setCopied] = useState(false)
  const [handleCheck, setHandleCheck] = useState<{
    checking: boolean
    available: boolean | null
    globalChecked: boolean
    reason?: string
  }>({ checking: false, available: null, globalChecked: false })

  useEffect(() => {
    if (mode !== 'register' && mode !== 'setup') return
    const clean = username.trim().replace(/^@+/, '').toLowerCase()
    if (clean.length < 3) {
      setHandleCheck({ checking: false, available: null, globalChecked: false })
      return
    }
    let active = true
    setHandleCheck((prev) => ({ ...prev, checking: true }))
    const timer = setTimeout(() => {
      void fetch(`/api/v1/auth/check-handle?username=${encodeURIComponent(clean)}`, {
        headers: { accept: 'application/json' }
      })
        .then((res) => (res.ok ? res.json() : null))
        .then((data: { available?: boolean; globalChecked?: boolean; reason?: string } | null) => {
          if (!active || !data) return
          setHandleCheck({
            checking: false,
            available: Boolean(data.available),
            globalChecked: Boolean(data.globalChecked),
            reason: data.reason
          })
        })
        .catch(() => {
          if (active) setHandleCheck({ checking: false, available: null, globalChecked: false })
        })
    }, 350)
    return () => {
      active = false
      clearTimeout(timer)
    }
  }, [username, mode])

  useEffect(() => {
    let active = true
    void fetch('/api/v1/bootstrap/status', { headers: { accept: 'application/json' } })
      .then((res) => (res.ok ? (res.json() as Promise<{ initialized?: boolean }>) : null))
      .then((data) => {
        if (!active || !data) return
        if (data.initialized === false) {
          setCanBootstrap(true)
          setMode('setup')
        }
      })
      .catch(() => {
        // Default to standard sign-in if status check is unavailable.
      })
    return () => {
      active = false
    }
  }, [])

  const submitPasswordLogin = async (event: FormEvent) => {
    event.preventDefault()
    if (!username.trim() || !password) {
      setError('Enter your username and password.')
      return
    }
    setBusy(true)
    setError(null)
    try {
      const res = await fetch('/api/v1/auth/login', {
        method: 'POST',
        headers: { 'content-type': 'application/json', accept: 'application/json' },
        body: JSON.stringify({ username: username.trim(), password })
      })
      const data = (await res.json().catch(() => null)) as { token?: string; detail?: string; title?: string } | null
      if (!res.ok || !data?.token) {
        setError(data?.detail ?? data?.title ?? `Sign in failed (${res.status})`)
        return
      }
      await onAuthenticate(data.token)
    } catch (err) {
      setError(formatErrorSentence(err))
    } finally {
      setBusy(false)
    }
  }

  const submitRegister = async (event: FormEvent) => {
    event.preventDefault()
    if (!username.trim() || password.length < 6) {
      setError('Choose a username (3+ chars) and a password of at least 6 characters.')
      return
    }
    setBusy(true)
    setError(null)
    try {
      const res = await fetch('/api/v1/auth/register', {
        method: 'POST',
        headers: { 'content-type': 'application/json', accept: 'application/json' },
        body: JSON.stringify({
          username: username.trim(),
          password,
          displayName: displayName.trim() || undefined,
          inviteToken: inviteToken.trim() || undefined,
          workspaceName: canBootstrap ? workspaceName.trim() || 'OpenDKG Workspace' : undefined
        })
      })
      const data = (await res.json().catch(() => null)) as { token?: string; detail?: string; title?: string } | null
      if (!res.ok || !data?.token) {
        setError(data?.detail ?? data?.title ?? `Registration failed (${res.status})`)
        return
      }
      await onAuthenticate(data.token)
    } catch (err) {
      setError(formatErrorSentence(err))
    } finally {
      setBusy(false)
    }
  }

  const submitTokenSignIn = async (event: FormEvent) => {
    event.preventDefault()
    const trimmed = token.trim()
    if (!trimmed) {
      setError('Enter an access token generated by opendkg init.')
      return
    }
    setBusy(true)
    setError(null)
    try {
      await onAuthenticate(trimmed)
    } catch (err) {
      setError(formatErrorSentence(err))
    } finally {
      setBusy(false)
    }
  }

  const submitBootstrap = async (event: FormEvent) => {
    event.preventDefault()
    setBusy(true)
    setError(null)
    try {
      if (username.trim() && password.length >= 6) {
        const regRes = await fetch('/api/v1/auth/register', {
          method: 'POST',
          headers: { 'content-type': 'application/json', accept: 'application/json' },
          body: JSON.stringify({
            username: username.trim(),
            password,
            displayName: adminName.trim() || undefined,
            workspaceName: workspaceName.trim() || 'OpenDKG Local'
          })
        })
        const regData = (await regRes.json().catch(() => null)) as
          | (BootstrapCreated & { detail?: string; title?: string })
          | null
        if (!regRes.ok || !regData?.token) {
          setError(regData?.detail ?? regData?.title ?? `Setup failed (${regRes.status})`)
          return
        }
        setCreated(regData)
        setCanBootstrap(false)
        return
      }

      const res = await fetch('/api/v1/bootstrap/init', {
        method: 'POST',
        headers: { 'content-type': 'application/json', accept: 'application/json' },
        body: JSON.stringify({
          workspaceName: workspaceName.trim() || 'OpenDKG Local',
          adminName: adminName.trim() || 'Admin'
        })
      })
      const data = (await res.json().catch(() => null)) as (BootstrapCreated & { detail?: string; title?: string }) | null
      if (!res.ok || !data?.token) {
        if (res.status === 409) {
          setCanBootstrap(false)
          setMode('signin')
        }
        setError(data?.detail ?? data?.title ?? `Setup failed (${res.status})`)
        return
      }
      setCreated(data)
      setCanBootstrap(false)
    } catch (err) {
      setError(formatErrorSentence(err))
    } finally {
      setBusy(false)
    }
  }

  const copyToken = async () => {
    if (!created?.token) return
    try {
      await navigator.clipboard.writeText(created.token)
      setCopied(true)
      setTimeout(() => setCopied(false), 1800)
    } catch {
      // Clipboard API unavailable
    }
  }

  const enterWorkspace = async () => {
    if (!created?.token) return
    setBusy(true)
    setError(null)
    try {
      await onAuthenticate(created.token)
    } catch (err) {
      setError(formatErrorSentence(err))
    } finally {
      setBusy(false)
    }
  }

  return (
    <div
      className="min-h-screen flex items-center justify-center p-5 sm:p-8 swarm-auth-backdrop"
      style={{ color: 'var(--text-primary)' }}
    >
      <div className="w-full max-w-lg space-y-4">
        <div className="flex items-center justify-center gap-3 select-none">
          <svg width="36" height="36" viewBox="0 0 32 32" fill="none" aria-hidden="true">
            <rect width="32" height="32" rx="8" fill="#111827" stroke="#3B82F6" strokeOpacity="0.6" />
            <circle cx="16" cy="9" r="3" fill="#22D3EE" />
            <circle cx="9.5" cy="21" r="3" fill="#3B82F6" />
            <circle cx="22.5" cy="21" r="3" fill="#3B82F6" />
            <path d="M16 12L10.9 18.5M16 12L21.1 18.5M12.5 21H19.5" stroke="#93C5FD" strokeWidth="1.7" strokeLinecap="round" />
          </svg>
          <span className="text-xl font-bold tracking-tight" style={{ color: 'var(--text-primary)' }}>
            DKG Swarm
          </span>
          <span
            className="text-xs font-semibold uppercase tracking-wider px-2.5 py-0.5 rounded-full border"
            style={{ color: 'var(--cyan)', borderColor: 'rgba(34, 211, 238, 0.4)', backgroundColor: 'rgba(34, 211, 238, 0.1)' }}
          >
            OpenDKG
          </span>
        </div>

        <div className="w-full rounded-2xl border p-7 sm:p-8 swarm-auth-card">
        {created ? (
          <div className="space-y-4">
            <div>
              <div className="text-xs uppercase tracking-wider font-semibold" style={{ color: 'var(--success)' }}>
                Workspace Ready
              </div>
              <h1 className="text-xl font-semibold mt-1">Your workspace is ready</h1>
              <p className="text-sm mt-1" style={{ color: 'var(--text-secondary)' }}>
                <strong>{created.workspace.name}</strong> has been initialized. You can sign in anytime with your username &amp; password, or copy this token for{' '}
                <strong>DKG Sidekick</strong> and MCP agents.
              </p>
            </div>

            <div
              className="rounded-[8px] border p-3 space-y-2"
              style={{ backgroundColor: 'var(--surface-2)', borderColor: 'var(--border)' }}
            >
              <code className="block text-xs font-mono break-all select-all" style={{ color: 'var(--text-primary)' }}>
                {created.token}
              </code>
              <button
                type="button"
                onClick={() => void copyToken()}
                className="px-3 py-1 rounded-[6px] border text-xs font-medium cursor-pointer"
                style={{ borderColor: 'var(--border)', color: 'var(--text-primary)', backgroundColor: 'var(--surface-1)' }}
              >
                {copied ? 'Copied!' : 'Copy token'}
              </button>
            </div>

            {error && (
              <div
                role="alert"
                className="rounded-[6px] border px-3 py-2 text-xs"
                style={{ borderColor: 'var(--danger)', color: 'var(--danger)', backgroundColor: 'var(--surface-2)' }}
              >
                {error}
              </div>
            )}

            <button
              type="button"
              disabled={busy}
              onClick={() => void enterWorkspace()}
              className="w-full rounded-[6px] px-4 py-2 text-sm font-medium text-white disabled:opacity-60 cursor-pointer"
              style={{ backgroundColor: 'var(--accent)' }}
            >
              {busy ? 'Opening workspace…' : 'Continue to workspace'}
            </button>
          </div>
        ) : mode === 'setup' && canBootstrap ? (
          <>
            <div className="mb-5">
              <div className="text-xs uppercase tracking-wider font-semibold" style={{ color: 'var(--accent)' }}>
                DKG Swarm · First-Run Setup
              </div>
              <h1 className="text-xl font-semibold mt-1">Create your workspace &amp; account</h1>
              <p className="text-sm mt-1" style={{ color: 'var(--text-secondary)' }}>
                Set up your admin account with a username and password — permanently saved and anchored to DKG identity provenance.
              </p>
            </div>

            <form onSubmit={submitBootstrap} className="space-y-3">
              <div>
                <label htmlFor="setup-workspace" className="block text-xs font-medium mb-1">
                  Workspace Name
                </label>
                <input
                  id="setup-workspace"
                  type="text"
                  value={workspaceName}
                  onChange={(event) => setWorkspaceName(event.target.value)}
                  placeholder="My Team Workspace"
                  className="w-full rounded-[6px] border px-3 py-2 text-sm outline-none"
                  style={{ backgroundColor: 'var(--surface-2)', borderColor: 'var(--border)', color: 'var(--text-primary)' }}
                />
              </div>

              <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
                <div>
                  <label htmlFor="setup-username" className="block text-xs font-medium mb-1">
                    Username
                  </label>
                  <input
                    id="setup-username"
                    type="text"
                    value={username}
                    onChange={(event) => setUsername(event.target.value)}
                    placeholder="alex"
                    autoComplete="username"
                    className="w-full rounded-[6px] border px-3 py-2 text-sm outline-none"
                    style={{ backgroundColor: 'var(--surface-2)', borderColor: 'var(--border)', color: 'var(--text-primary)' }}
                  />
                </div>
                <div>
                  <label htmlFor="setup-admin" className="block text-xs font-medium mb-1">
                    Display Name
                  </label>
                  <input
                    id="setup-admin"
                    type="text"
                    value={adminName}
                    onChange={(event) => setAdminName(event.target.value)}
                    placeholder="Alex Mercer"
                    className="w-full rounded-[6px] border px-3 py-2 text-sm outline-none"
                    style={{ backgroundColor: 'var(--surface-2)', borderColor: 'var(--border)', color: 'var(--text-primary)' }}
                  />
                </div>
              </div>

              <div>
                <label htmlFor="setup-password" className="block text-xs font-medium mb-1">
                  Password (min 6 characters)
                </label>
                <input
                  id="setup-password"
                  type="password"
                  value={password}
                  onChange={(event) => setPassword(event.target.value)}
                  placeholder="••••••••"
                  autoComplete="new-password"
                  className="w-full rounded-[6px] border px-3 py-2 text-sm outline-none"
                  style={{ backgroundColor: 'var(--surface-2)', borderColor: 'var(--border)', color: 'var(--text-primary)' }}
                />
              </div>

              {error && (
                <div
                  role="alert"
                  className="rounded-[6px] border px-3 py-2 text-xs"
                  style={{ borderColor: 'var(--danger)', color: 'var(--danger)', backgroundColor: 'var(--surface-2)' }}
                >
                  {error}
                </div>
              )}

              <button
                type="submit"
                disabled={busy}
                className="w-full rounded-[6px] px-4 py-2 text-sm font-medium text-white disabled:opacity-60 cursor-pointer"
                style={{ backgroundColor: 'var(--accent)' }}
              >
                {busy ? 'Creating workspace…' : 'Create Workspace & Account'}
              </button>

              <button
                type="button"
                onClick={() => {
                  setError(null)
                  setMode('signin')
                }}
                className="w-full text-center text-xs py-1 cursor-pointer"
                style={{ color: 'var(--text-secondary)' }}
              >
                Already have an account or access token? Sign in
              </button>
            </form>
          </>
        ) : (
          <>
            <div className="mb-5">
              <div className="text-xs uppercase tracking-wider font-semibold" style={{ color: 'var(--accent)' }}>
                DKG Swarm
              </div>
              <h1 className="text-2xl font-bold mt-1 tracking-tight">
                {mode === 'register' ? 'Create your account' : 'Sign in to your workspace'}
              </h1>
              <p className="text-sm mt-1.5 leading-relaxed" style={{ color: 'var(--text-secondary)' }}>
                {mode === 'register'
                  ? 'Pick a username and password to join the shared workspace for people and AI agents.'
                  : 'Sign in with your username and password, or paste an access token for CLI or AI tools.'}
              </p>
            </div>

            {/* Clean Mode Tabs */}
            <div
              className="grid grid-cols-2 rounded-xl border p-1 mb-5"
              style={{ backgroundColor: 'var(--surface-2)', borderColor: 'var(--border)' }}
            >
              <button
                type="button"
                onClick={() => {
                  setError(null)
                  setMode('signin')
                }}
                className="rounded-lg py-2.5 text-sm font-semibold cursor-pointer"
                style={{
                  backgroundColor: mode === 'signin' ? 'var(--accent)' : 'transparent',
                  color: mode === 'signin' ? '#ffffff' : 'var(--text-secondary)'
                }}
              >
                Sign In
              </button>
              <button
                type="button"
                onClick={() => {
                  setError(null)
                  setMode('register')
                }}
                className="rounded-lg py-2.5 text-sm font-semibold cursor-pointer"
                style={{
                  backgroundColor: mode === 'register' ? 'var(--accent)' : 'transparent',
                  color: mode === 'register' ? '#ffffff' : 'var(--text-secondary)'
                }}
              >
                Create Account
              </button>
            </div>

            {mode === 'register' ? (
              <form onSubmit={submitRegister} className="space-y-4">
                {inviteToken.trim() && (
                  <div
                    className="rounded-xl border px-4 py-3 text-sm font-medium"
                    style={{ borderColor: 'var(--success)', color: 'var(--success)', backgroundColor: 'var(--surface-2)' }}
                  >
                    Public Swarm Invite Active — pick a username &amp; password to join DKG Swarm.
                  </div>
                )}
                <div>
                  <label htmlFor="reg-invite" className="block text-sm font-medium mb-1.5">
                    Invite Code <span className="text-xs font-normal" style={{ color: 'var(--text-disabled)' }}>(required for private workspaces)</span>
                  </label>
                  <input
                    id="reg-invite"
                    type="text"
                    value={inviteToken}
                    onChange={(event) => setInviteToken(event.target.value)}
                    placeholder="inv_... (paste invite code or open invite link)"
                    className="w-full rounded-xl border px-3.5 py-2.5 text-sm font-mono outline-none"
                    style={{ backgroundColor: 'var(--surface-2)', borderColor: 'var(--border)', color: 'var(--text-primary)' }}
                  />
                </div>
                <div>
                  <label htmlFor="reg-username" className="block text-sm font-medium mb-1.5">
                    Username
                  </label>
                  <input
                    id="reg-username"
                    type="text"
                    value={username}
                    onChange={(event) => setUsername(event.target.value)}
                    placeholder="alex (or @alex)"
                    autoComplete="username"
                    className="w-full rounded-xl border px-3.5 py-2.5 text-base outline-none"
                    style={{ backgroundColor: 'var(--surface-2)', borderColor: 'var(--border)', color: 'var(--text-primary)' }}
                  />
                  {username.trim().length >= 3 && (
                    <div
                      className="text-xs mt-1.5"
                      style={{
                        color: handleCheck.checking
                          ? 'var(--text-disabled)'
                          : handleCheck.available === true
                            ? 'var(--success)'
                            : handleCheck.available === false
                              ? 'var(--danger)'
                              : 'var(--text-disabled)'
                      }}
                    >
                      {handleCheck.checking
                        ? 'Checking global OpenDKG handle availability…'
                        : handleCheck.available === true
                          ? handleCheck.globalChecked
                            ? '✓ Available globally on OpenDKG (Swarm + Sidekick)'
                            : '✓ Available locally'
                          : handleCheck.available === false
                            ? `✗ ${handleCheck.reason ?? 'Username already taken'}`
                            : null}
                    </div>
                  )}
                </div>
                <div>
                  <label htmlFor="reg-display" className="block text-sm font-medium mb-1.5">
                    Display Name (optional)
                  </label>
                  <input
                    id="reg-display"
                    type="text"
                    value={displayName}
                    onChange={(event) => setDisplayName(event.target.value)}
                    placeholder="Alex Mercer"
                    className="w-full rounded-xl border px-3.5 py-2.5 text-base outline-none"
                    style={{ backgroundColor: 'var(--surface-2)', borderColor: 'var(--border)', color: 'var(--text-primary)' }}
                  />
                </div>
                <div>
                  <label htmlFor="reg-password" className="block text-sm font-medium mb-1.5">
                    Password (min 6 characters)
                  </label>
                  <input
                    id="reg-password"
                    type="password"
                    value={password}
                    onChange={(event) => setPassword(event.target.value)}
                    placeholder="••••••••"
                    autoComplete="new-password"
                    className="w-full rounded-xl border px-3.5 py-2.5 text-base outline-none"
                    style={{ backgroundColor: 'var(--surface-2)', borderColor: 'var(--border)', color: 'var(--text-primary)' }}
                  />
                </div>

                {error && (
                  <div
                    role="alert"
                    className="rounded-xl border px-4 py-3 text-sm"
                    style={{ borderColor: 'var(--danger)', color: 'var(--danger)', backgroundColor: 'var(--surface-2)' }}
                  >
                    {error}
                  </div>
                )}

                <button
                  type="submit"
                  disabled={busy}
                  className="w-full rounded-xl px-4 py-3 text-base font-semibold text-white disabled:opacity-60 cursor-pointer"
                  style={{ backgroundColor: 'var(--accent)' }}
                >
                  {busy ? 'Creating account…' : 'Create Account & Join'}
                </button>
              </form>
            ) : (
              <div className="space-y-5">
                <form onSubmit={submitPasswordLogin} className="space-y-4">
                  <div>
                    <label htmlFor="login-username" className="block text-sm font-medium mb-1.5">
                      Username
                    </label>
                    <input
                      id="login-username"
                      type="text"
                      value={username}
                      onChange={(event) => setUsername(event.target.value)}
                      placeholder="alex"
                      autoComplete="username"
                      className="w-full rounded-xl border px-3.5 py-2.5 text-base outline-none"
                      style={{ backgroundColor: 'var(--surface-2)', borderColor: 'var(--border)', color: 'var(--text-primary)' }}
                    />
                  </div>
                  <div>
                    <label htmlFor="login-password" className="block text-sm font-medium mb-1.5">
                      Password
                    </label>
                    <input
                      id="login-password"
                      type="password"
                      value={password}
                      onChange={(event) => setPassword(event.target.value)}
                      placeholder="••••••••"
                      autoComplete="current-password"
                      className="w-full rounded-xl border px-3.5 py-2.5 text-base outline-none"
                      style={{ backgroundColor: 'var(--surface-2)', borderColor: 'var(--border)', color: 'var(--text-primary)' }}
                    />
                  </div>
                  <button
                    type="submit"
                    disabled={busy}
                    className="w-full rounded-xl px-4 py-3 text-base font-semibold text-white disabled:opacity-60 cursor-pointer"
                    style={{ backgroundColor: 'var(--accent)' }}
                  >
                    {busy ? 'Signing in…' : 'Sign In'}
                  </button>
                </form>

                <div className="flex items-center gap-3 text-xs" style={{ color: 'var(--text-disabled)' }}>
                  <div className="flex-1 h-px" style={{ backgroundColor: 'var(--border)' }} />
                  <span>or use Access Token (CLI / Agent)</span>
                  <div className="flex-1 h-px" style={{ backgroundColor: 'var(--border)' }} />
                </div>

                <form onSubmit={submitTokenSignIn} className="space-y-3">
                  <div>
                    <label htmlFor="opendkg-token" className="block text-sm font-medium mb-1.5">
                      Access Token
                    </label>
                    <input
                      id="opendkg-token"
                      type="password"
                      value={token}
                      onChange={(event) => setToken(event.target.value)}
                      placeholder="opd_..."
                      autoComplete="off"
                      className="w-full rounded-xl border px-3.5 py-2.5 text-sm font-mono outline-none"
                      style={{ backgroundColor: 'var(--surface-2)', borderColor: 'var(--border)', color: 'var(--text-primary)' }}
                    />
                  </div>

                  {error && (
                    <div
                      role="alert"
                      className="rounded-xl border px-4 py-3 text-sm"
                      style={{ borderColor: 'var(--danger)', color: 'var(--danger)', backgroundColor: 'var(--surface-2)' }}
                    >
                      {error}
                    </div>
                  )}

                  <button
                    type="submit"
                    disabled={busy}
                    className="w-full rounded-xl border px-4 py-2.5 text-sm font-semibold disabled:opacity-60 cursor-pointer"
                    style={{
                      borderColor: 'var(--border)',
                      backgroundColor: 'var(--surface-2)',
                      color: 'var(--text-primary)'
                    }}
                  >
                    {busy ? 'Verifying…' : 'Continue to workspace'}
                  </button>
                </form>

                {canBootstrap && (
                  <button
                    type="button"
                    onClick={() => {
                      setError(null)
                      setMode('setup')
                    }}
                    className="w-full text-center text-xs py-1 cursor-pointer"
                    style={{ color: 'var(--accent)' }}
                  >
                    New workspace? Run First-Run Setup
                  </button>
                )}
              </div>
            )}
          </>
        )}
      </div>

        <p className="text-center text-xs" style={{ color: 'var(--text-secondary)' }}>
          <a
            href="https://opendkg.org/dkgswarm/"
            target="_blank"
            rel="noopener noreferrer"
            className="hover:underline"
            style={{ color: 'var(--text-secondary)' }}
          >
            Overview &amp; Live Swarm Feed ↗
          </a>
        </p>
      </div>
    </div>
  )
}
