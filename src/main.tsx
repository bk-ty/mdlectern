import React from 'react';
import { createRoot } from 'react-dom/client';
import 'github-markdown-css/github-markdown-light.css';
import './styles.css';
import App from './App';
import { ErrorBoundary } from './ErrorBoundary';

createRoot(document.getElementById('root') as HTMLElement).render(
  <React.StrictMode>
    <ErrorBoundary label="mdlectern hit an unexpected error">
      <App />
    </ErrorBoundary>
  </React.StrictMode>,
);
