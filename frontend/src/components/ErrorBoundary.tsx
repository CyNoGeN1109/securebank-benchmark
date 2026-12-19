import { Component, type ErrorInfo, type ReactNode } from 'react';

interface State {
  failed: boolean;
}

/** Catches render errors. Never displays the error message or stack to the user. */
export class ErrorBoundary extends Component<{ children: ReactNode }, State> {
  override state: State = { failed: false };

  static getDerivedStateFromError(): State {
    return { failed: true };
  }

  override componentDidCatch(_error: Error, _info: ErrorInfo): void {
    // Intentionally not logged to the console in production builds to avoid leaking data.
  }

  override render() {
    if (this.state.failed) {
      return (
        <div className="fatal">
          <h1>Something went wrong</h1>
          <p>Please reload the page. If the problem continues, contact support.</p>
          <button type="button" className="btn btn-primary" onClick={() => window.location.assign('/dashboard')}>
            Back to dashboard
          </button>
        </div>
      );
    }
    return this.props.children;
  }
}
