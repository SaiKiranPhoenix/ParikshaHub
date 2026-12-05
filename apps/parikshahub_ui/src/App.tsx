import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { BrowserRouter, Link, Navigate, Route, Routes } from 'react-router-dom';
import type { Role } from '@parikshahub/contracts';
import { AuthProvider, useAuth } from './auth/AuthContext.js';
import { ErrorBoundary } from './components/ErrorBoundary.js';
import { CandidatePortalPage } from './pages/CandidatePortalPage.js';
import { LoginPage } from './pages/LoginPage.js';
import { ResultLookupPage, VerifyQrPage } from './pages/PublicLookupPage.js';
import { StaffConsolePage } from './pages/StaffConsolePage.js';

const queryClient = new QueryClient({
  defaultOptions: {
    queries: {
      retry: 1,
      refetchOnWindowFocus: false
    }
  }
});

function RequireRole({
  roles,
  children
}: {
  roles: readonly Role[];
  children: React.ReactNode;
}) {
  const { session } = useAuth();
  if (!session) {
    return <Navigate to="/login" replace />;
  }
  if (!roles.includes(session.user.role)) {
    return (
      <div className="rounded-xl border border-amber-200 bg-amber-50 p-6 text-sm text-amber-900">
        Access denied for role <span className="font-mono font-semibold">{session.user.role}</span>.
      </div>
    );
  }
  return <>{children}</>;
}

const STAFF_ROLES: readonly Role[] = [
  'controller',
  'finance',
  'subject_expert',
  'scanning_ops',
  'reviewer',
  'department',
  'helpdesk',
  'chairman',
  'sysops',
  'admin',
  'hub'
];

export function AppShell() {
  const { session, logout } = useAuth();

  return (
    <div className="min-h-screen bg-slate-50">
      <header className="border-b border-slate-200 bg-white">
        <div className="mx-auto flex max-w-6xl flex-wrap items-center justify-between gap-4 px-4 py-3">
          <div className="flex items-center gap-6">
            <Link to="/" className="text-lg font-bold tracking-tight text-indigo-700">
              ParikshaHub
            </Link>
            <nav className="flex flex-wrap gap-4 text-sm font-medium text-slate-700">
              <Link to="/results" className="hover:text-indigo-700">
                Public Results
              </Link>
              <Link to="/verify" className="hover:text-indigo-700">
                Verify QR
              </Link>
              {session?.user.role === 'candidate' ? (
                <Link to="/candidate" className="hover:text-indigo-700">
                  Candidate Portal
                </Link>
              ) : null}
              {session && STAFF_ROLES.includes(session.user.role) ? (
                <Link to="/staff" className="hover:text-indigo-700">
                  Staff Console
                </Link>
              ) : null}
            </nav>
          </div>
          <div className="flex items-center gap-3 text-sm">
            {session ? (
              <>
                <span className="rounded-full bg-indigo-50 px-3 py-1 font-mono text-xs text-indigo-700">
                  {session.user.role}
                </span>
                <button
                  type="button"
                  onClick={logout}
                  className="rounded-lg border border-slate-300 px-3 py-1 text-xs font-medium text-slate-700 hover:bg-slate-100"
                >
                  Sign Out
                </button>
              </>
            ) : (
              <Link
                to="/login"
                className="rounded-lg bg-indigo-600 px-3 py-1.5 text-xs font-medium text-white hover:bg-indigo-700"
              >
                Sign In
              </Link>
            )}
          </div>
        </div>
      </header>

      <main className="mx-auto max-w-6xl px-4 py-6">
        <Routes>
          <Route path="/" element={<LoginPage />} />
          <Route path="/login" element={<LoginPage />} />
          <Route path="/results" element={<ResultLookupPage />} />
          <Route path="/verify" element={<VerifyQrPage />} />
          <Route path="/v/:token" element={<VerifyQrPage />} />
          <Route
            path="/candidate"
            element={
              <RequireRole roles={['candidate']}>
                <CandidatePortalPage />
              </RequireRole>
            }
          />
          <Route
            path="/staff"
            element={
              <RequireRole roles={STAFF_ROLES}>
                <StaffConsolePage />
              </RequireRole>
            }
          />
        </Routes>
      </main>
    </div>
  );
}

export function App() {
  return (
    <QueryClientProvider client={queryClient}>
      <AuthProvider>
        <ErrorBoundary>
          <BrowserRouter>
            <AppShell />
          </BrowserRouter>
        </ErrorBoundary>
      </AuthProvider>
    </QueryClientProvider>
  );
}
