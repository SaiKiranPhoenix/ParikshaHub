import { Component, type ErrorInfo, type ReactNode } from 'react';

interface ErrorBoundaryState {
  hasError: boolean;
  message: string;
}

export class ErrorBoundary extends Component<{ children: ReactNode }, ErrorBoundaryState> {
  override state: ErrorBoundaryState = {
    hasError: false,
    message: ''
  };

  static getDerivedStateFromError(error: Error): ErrorBoundaryState {
    return {
      hasError: true,
      message: error.message || 'Unexpected rendering error'
    };
  }

  override componentDidCatch(_error: Error, _info: ErrorInfo): void {
    // Error captured safely in React boundary without leaking PII to logs
  }

  override render(): ReactNode {
    if (this.state.hasError) {
      return (
        <div role="alert" className="mx-auto mt-10 max-w-xl rounded-xl border border-red-200 bg-red-50 p-6">
          <h2 className="text-lg font-semibold text-red-900">Something went wrong</h2>
          <p className="mt-1 text-sm text-red-800">{this.state.message}</p>
          <button
            type="button"
            onClick={() => {
              this.setState({ hasError: false, message: '' });
            }}
            className="mt-4 rounded-lg bg-red-700 px-3 py-1.5 text-xs font-medium text-white hover:bg-red-800"
          >
            Recover View
          </button>
        </div>
      );
    }
    return this.props.children;
  }
}
