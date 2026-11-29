import { MotionConfig } from 'motion/react';
import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { App } from './App.tsx';
import { ErrorBoundary } from './ErrorBoundary.tsx';
import './styles.css';

// A new server link pasted into this tab changes only the fragment, which does not reload the page: reload, so the app
// starts over with the new launch token instead of calling the restarted server with the old one.
addEventListener('hashchange', () => {
  if (new URLSearchParams(location.hash.slice(1)).has('token')) location.reload();
});

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <MotionConfig reducedMotion="user">
      <ErrorBoundary label="app">
        <App />
      </ErrorBoundary>
    </MotionConfig>
  </StrictMode>,
);
