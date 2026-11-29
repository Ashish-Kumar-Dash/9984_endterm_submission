import { Component, type ErrorInfo, type ReactNode } from 'react';

/**
 * Catches a render error below it and shows a message in its place. Without one, React unmounts the whole app on any
 * render error and the page goes blank. The error goes to the console only: no request, no log file, no server.
 */
export class ErrorBoundary extends Component<{ label: string; children: ReactNode }, { error: Error | null }> {
  override state: { error: Error | null } = { error: null };

  static getDerivedStateFromError(error: Error): { error: Error } {
    return { error };
  }

  override componentDidCatch(error: Error, info: ErrorInfo): void {
    console.error(`[ui] ${this.props.label} crashed:`, error, info.componentStack);
  }

  override render(): ReactNode {
    if (!this.state.error) return this.props.children;
    return (
      <div role="alert" className="flex h-full flex-col items-start gap-3 p-6 text-sm">
        <p className="font-semibold text-bad">The {this.props.label} hit an error and stopped drawing.</p>
        <p className="text-ink-2">A drawing error cannot sign or send anything. The Audit tab lists what this app sent.</p>
        <div className="flex gap-2">
          <button onClick={() => this.setState({ error: null })} className="rounded-lg border border-line px-3 py-1.5 hover:bg-raised">Try again</button>
          <button onClick={() => location.reload()} className="rounded-lg border border-line px-3 py-1.5 hover:bg-raised">Reload</button>
        </div>
      </div>
    );
  }
}
