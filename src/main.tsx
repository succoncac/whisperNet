import { createRoot } from 'react-dom/client';
import { registerSW } from 'virtual:pwa-register';
import App from './App.tsx';
import ErrorBoundary from './ErrorBoundary.tsx';
import './index.css';

// Safe service worker registration (production only) and cleanup of stale dev registrations
try {
  if (typeof window !== 'undefined' && 'serviceWorker' in navigator) {
    if (import.meta.env.DEV) {
      navigator.serviceWorker
        .getRegistrations()
        .then((regs) => {
          for (const reg of regs) {
            reg.unregister().catch(() => {});
          }
        })
        .catch(() => {});
    } else {
      registerSW({
        immediate: true,
        onRegisteredSW(_swUrl, r) {
          if (r) {
            setInterval(() => {
              r.update().catch(() => {});
            }, 60 * 60 * 1000);
          }
        },
        onRegisterError(error) {
          console.warn('PWA registration skipped or failed:', error);
        },
      });
    }
  }
} catch {
  // Gracefully continue without service worker
}

const rootElement = document.getElementById('root');
if (rootElement) {
  createRoot(rootElement).render(
    <ErrorBoundary>
      <App />
    </ErrorBoundary>
  );
}
