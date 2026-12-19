import { createElement, useContext, useEffect } from 'react';
import { createRoot } from 'react-dom/client';
import { AuthProvider } from '../../src/context/AuthContext.jsx';
import { AuthContext } from '../../src/context/authContext.js';

function CaptureAuthContext() {
  const context = useContext(AuthContext);
  useEffect(() => {
    globalThis.__testAuthContext = context;
  }, [context]);
  return createElement('div', { 'data-testid': 'auth-context-harness' });
}

export function mountAuthContextHarness() {
  const container = document.createElement('div');
  document.body.appendChild(container);
  const root = createRoot(container);
  root.render(createElement(
    AuthProvider,
    null,
    createElement(CaptureAuthContext),
  ));
  globalThis.__unmountAuthContextHarness = () => {
    root.unmount();
    container.remove();
    delete globalThis.__testAuthContext;
    delete globalThis.__unmountAuthContextHarness;
  };
}
