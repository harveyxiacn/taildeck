import React from 'react';

interface State {
  hasError: boolean;
  errorMessage: string;
}

export class ErrorBoundary extends React.Component<{ children: React.ReactNode }, State> {
  state: State = { hasError: false, errorMessage: '' };

  static getDerivedStateFromError(error: Error): State {
    return { hasError: true, errorMessage: error?.message || String(error) };
  }

  render() {
    if (this.state.hasError) {
      return (
        <div className="flex min-h-screen items-center justify-center bg-[#0b0f17] p-6 text-slate-200">
          <div className="max-w-lg rounded-2xl border border-rose-500/40 bg-[#111827] p-6 shadow-2xl">
            <h2 className="text-base font-semibold text-rose-300">TailDeck 界面渲染遇到异常</h2>
            <p className="mt-2 font-mono text-xs text-slate-300">{this.state.errorMessage}</p>
            <button
              onClick={() => window.location.reload()}
              className="mt-4 rounded-lg bg-sky-600 px-4 py-2 text-xs font-medium text-white hover:bg-sky-500"
            >
              重新加载工作台
            </button>
          </div>
        </div>
      );
    }
    return this.props.children;
  }
}
