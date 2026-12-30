import React from 'react';
import ReactDOM from 'react-dom/client';
import { ErrorBoundary } from './components/ErrorBoundary';
import { HubShell } from './components/HubShell';
import { applyThemeToDocument, loadSavedThemePref } from './lib/themes';
import './index.css';

// Apply saved theme immediately before first paint to prevent flash
applyThemeToDocument(loadSavedThemePref());

ReactDOM.createRoot(document.getElementById('root')!).render(
  <React.StrictMode>
    <ErrorBoundary>
      <HubShell />
    </ErrorBoundary>
  </React.StrictMode>
);
