import { lazy, StrictMode, Suspense, useEffect } from 'react';
import { createRoot } from 'react-dom/client';
import { BrowserRouter, Route, Routes, useNavigate } from 'react-router-dom';
import { AuthProvider, useAuth } from './auth';
import { Layout } from './components/Layout';
import { LoginPage } from './pages/LoginPage';
import { ClientsPage } from './pages/ClientsPage';
import { ClientPage } from './pages/ClientPage';
import { ApplicationPage } from './pages/ApplicationPage';
import { UsersPage } from './pages/UsersPage';
import { AuditPage } from './pages/AuditPage';
import { UsagePage } from './pages/UsagePage';
import { AccountPage } from './pages/AccountPage';
import { SettingsPage } from './pages/SettingsPage';
import { HomePage } from './pages/HomePage';
import { OrgSettingsPage } from './pages/OrgSettingsPage';
import { unsavedEdits } from './push';

// The IDE pulls in Monaco (large); load it only when a workspace is opened.
const WorkspacePage = lazy(() => import('./pages/WorkspacePage'));
import './styles.css';
import './ide.css';

function App() {
  const { me, loading } = useAuth();
  if (loading) return <div className="center muted">Loading…</div>;
  if (!me) return <LoginPage />;
  return (
    <Routes>
      <Route path="/workspaces/:id" element={<Suspense fallback={<div className="center muted">Loading editor…</div>}><WorkspacePage /></Suspense>} />
      <Route element={<Layout />}>
        <Route path="/" element={<HomePage />} />
        <Route path="/clients" element={<ClientsPage />} />
        <Route path="/clients/:id" element={<ClientPage />} />
        <Route path="/applications/:id" element={<ApplicationPage />} />
        <Route path="/users" element={<UsersPage />} />
        <Route path="/audit" element={<AuditPage />} />
        <Route path="/organisation" element={<OrgSettingsPage />} />
        <Route path="/usage" element={<UsagePage />} />
        <Route path="/account" element={<AccountPage />} />
        <Route path="/settings" element={<SettingsPage />} />
        <Route path="*" element={<p className="muted">Page not found.</p>} />
      </Route>
    </Routes>
  );
}

/** A tapped notification (public/sw.js) opens its page here when the app is already open. */
function NotificationLinks() {
  const navigate = useNavigate();
  useEffect(() => {
    if (!('serviceWorker' in navigator)) return;
    const onMessage = ({ data }: MessageEvent<{ type?: string; url?: string }>) => {
      if (data?.type !== 'open' || !data.url) return;
      const leaves = new URL(data.url, location.origin).pathname !== location.pathname;
      if (leaves && unsavedEdits.current && !confirm('You have unsaved edits in this workspace. Leave it and lose them?')) return;
      navigate(data.url);
    };
    navigator.serviceWorker.addEventListener('message', onMessage);
    return () => navigator.serviceWorker.removeEventListener('message', onMessage);
  }, [navigate]);
  return null;
}

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <BrowserRouter>
      <NotificationLinks />
      <AuthProvider>
        <App />
      </AuthProvider>
    </BrowserRouter>
  </StrictMode>,
);
