import React from 'react'

interface ErrorBoundaryFallbackProps {
  error: Error
  reset: () => void
}

interface ErrorBoundaryProps {
  children: React.ReactNode
  /** Optional custom fallback element or render function. */
  fallback?: React.ReactNode | ((props: ErrorBoundaryFallbackProps) => React.ReactNode)
  /** Called when the user clicks Retry (e.g. to close or reset parent state). */
  onReset?: () => void
  /** Optional label for the boundary in default fallback text / dev logs. */
  label?: string
}

interface ErrorBoundaryState {
  error: Error | null
}

/**
 * React error boundary for wrapping lazy `<Suspense>` chunks and modal trees
 * so a chunk-load error or component crash degrades to a clean retryable UI
 * instead of blanking the canvas.
 */
export class ErrorBoundary extends React.Component<ErrorBoundaryProps, ErrorBoundaryState> {
  state: ErrorBoundaryState = { error: null }

  static getDerivedStateFromError(error: Error): ErrorBoundaryState {
    return { error }
  }

  componentDidCatch(error: Error, info: React.ErrorInfo): void {
    if (import.meta.env.DEV) {
      console.error(`[ErrorBoundary${this.props.label ? `:${this.props.label}` : ''}]`, error, info)
    }
  }

  private handleReset = () => {
    this.setState({ error: null })
    this.props.onReset?.()
  }

  render() {
    const { error } = this.state
    if (!error) return this.props.children

    if (this.props.fallback !== undefined) {
      return typeof this.props.fallback === 'function'
        ? this.props.fallback({ error, reset: this.handleReset })
        : this.props.fallback
    }

    return (
      <div
        role="alert"
        className="fixed inset-0 z-[150] flex items-center justify-center bg-black/60 backdrop-blur-sm p-4"
      >
        <div className="bg-black/90 border border-white/20 rounded-lg shadow-xl p-6 max-w-sm w-full text-center">
          <h2 className="text-base font-semibold text-white mb-2">
            {this.props.label ? `Couldn't load ${this.props.label}` : 'Something went wrong'}
          </h2>
          <p className="text-xs text-white/70 mb-4">
            A display error occurred. Please try again.
          </p>
          <button
            type="button"
            onClick={this.handleReset}
            className="px-4 py-2 bg-blue-600 hover:bg-blue-700 text-white text-sm font-medium rounded-md transition-colors"
          >
            Retry
          </button>
        </div>
      </div>
    )
  }
}
