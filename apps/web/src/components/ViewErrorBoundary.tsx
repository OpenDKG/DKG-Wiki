// SPDX-License-Identifier: GPL-3.0-or-later
import { Component, type ErrorInfo, type ReactNode } from 'react'

interface Props {
  resetKey: string
  children: ReactNode
}

interface State {
  error: Error | null
}

export class ViewErrorBoundary extends Component<Props, State> {
  override state: State = { error: null }

  static getDerivedStateFromError(error: Error): State {
    return { error }
  }

  override componentDidUpdate(prevProps: Props): void {
    if (prevProps.resetKey !== this.props.resetKey && this.state.error) {
      this.setState({ error: null })
    }
  }

  override componentDidCatch(error: Error, info: ErrorInfo): void {
    console.error('[ViewErrorBoundary]', error, info.componentStack)
  }

  override render(): ReactNode {
    if (this.state.error) {
      return (
        <section className="w-full max-w-xl mx-auto p-6">
          <div
            className="rounded-xl border p-5 space-y-3"
            style={{ backgroundColor: 'var(--surface-1)', borderColor: 'var(--danger)' }}
          >
            <h2 className="text-base font-semibold">Something went wrong on this screen</h2>
            <p className="text-xs" style={{ color: 'var(--text-secondary)' }}>
              {this.state.error.message || 'An unexpected display error occurred.'}
            </p>
            <button
              type="button"
              onClick={() => this.setState({ error: null })}
              className="px-3.5 py-1.5 rounded-[6px] text-xs font-medium text-white cursor-pointer"
              style={{ backgroundColor: 'var(--accent)' }}
            >
              Try again
            </button>
          </div>
        </section>
      )
    }
    return this.props.children
  }
}
