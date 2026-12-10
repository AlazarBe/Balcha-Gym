import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import './i18n/i18n.js'
import './index.css'
import App from './App.jsx'
import { migrateStorageData } from './utils/storageMigration.js'

try {
  migrateStorageData();
} catch {
  const migrationWarning = 'Application data migration could not complete. Your existing data was preserved; the app will continue with recovery data available.';
  console.warn(migrationWarning);

  const warning = document.createElement('div');
  warning.setAttribute('role', 'alert');
  warning.style.cssText = 'position:fixed;z-index:9999;left:12px;right:12px;bottom:12px;padding:12px 16px;border:1px solid #b45309;background:#fff7ed;color:#7c2d12;border-radius:10px;font-family:sans-serif;font-size:14px;';
  warning.textContent = migrationWarning;
  document.body.appendChild(warning);
}


createRoot(document.getElementById('root')).render(
  <StrictMode>
    <App />
  </StrictMode>,
)
