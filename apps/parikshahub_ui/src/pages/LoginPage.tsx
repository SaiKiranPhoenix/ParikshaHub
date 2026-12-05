import { useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { useNavigate } from 'react-router-dom';
import { DEMO_ACCOUNTS_FALLBACK, type DemoAccountInfo } from '../api/client.js';
import { useAuth } from '../auth/AuthContext.js';

export function LoginPage() {
  const { api, setSession } = useAuth();
  const navigate = useNavigate();

  const [mode, setMode] = useState<'OTP' | 'STAFF'>('OTP');
  const [identifier, setIdentifier] = useState('9000000001');
  const [otp, setOtp] = useState('');
  const [devCodeHint, setDevCodeHint] = useState<string | null>(null);
  const [username, setUsername] = useState('controller');
  const [password, setPassword] = useState('Demo@Pass2026!');
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const demoQuery = useQuery({
    queryKey: ['demo-accounts'],
    queryFn: async () => {
      try {
        const res = await api.getDemoAccounts();
        return res.accounts;
      } catch {
        return [...DEMO_ACCOUNTS_FALLBACK];
      }
    }
  });

  const demoAccounts: readonly DemoAccountInfo[] = demoQuery.data ?? DEMO_ACCOUNTS_FALLBACK;

  async function handleRequestOtp() {
    setErrorMsg(null);
    setBusy(true);
    try {
      await api.requestOtp(identifier);
      const inbox = await api.getDevInbox(identifier);
      const latest = inbox.messages[inbox.messages.length - 1];
      if (latest) {
        setDevCodeHint(latest.code);
        setOtp(latest.code);
      }
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Failed to request OTP');
    } finally {
      setBusy(false);
    }
  }

  async function handleVerifyOtp(e: React.SyntheticEvent) {
    e.preventDefault();
    setErrorMsg(null);
    setBusy(true);
    try {
      const tokens = await api.verifyOtp(identifier, otp);
      setSession(tokens);
      void navigate('/candidate');
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Invalid OTP');
    } finally {
      setBusy(false);
    }
  }

  async function handleStaffLogin(e: React.SyntheticEvent) {
    e.preventDefault();
    setErrorMsg(null);
    setBusy(true);
    try {
      const tokens = await api.staffLogin(username, password);
      setSession(tokens);
      void navigate('/staff');
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Staff login failed');
    } finally {
      setBusy(false);
    }
  }

  function applyDemoAccount(acct: DemoAccountInfo) {
    setErrorMsg(null);
    if (acct.loginType === 'OTP') {
      setMode('OTP');
      setIdentifier(acct.identifierOrUsername);
    } else {
      setMode('STAFF');
      setUsername(acct.identifierOrUsername);
      setPassword(acct.passwordOrHint);
    }
  }

  return (
    <div className="grid gap-6 lg:grid-cols-2">
      <section className="rounded-xl border border-slate-200 bg-white p-6 shadow-sm">
        <h1 className="text-xl font-semibold text-slate-900">Sign in to ParikshaHub</h1>
        <p className="mt-1 text-sm text-slate-600">
          Candidate OTP or Saptagiri Board Staff credentials (Ed25519 JWT with refresh rotation).
        </p>

        <div className="mt-4 flex gap-2 border-b border-slate-200 pb-3">
          <button
            type="button"
            onClick={() => {
              setMode('OTP');
            }}
            className={`rounded-lg px-3 py-1.5 text-sm font-medium ${
              mode === 'OTP' ? 'bg-indigo-600 text-white' : 'bg-slate-100 text-slate-700'
            }`}
          >
            Candidate OTP
          </button>
          <button
            type="button"
            onClick={() => {
              setMode('STAFF');
            }}
            className={`rounded-lg px-3 py-1.5 text-sm font-medium ${
              mode === 'STAFF' ? 'bg-indigo-600 text-white' : 'bg-slate-100 text-slate-700'
            }`}
          >
            Staff Login
          </button>
        </div>

        {errorMsg ? (
          <div className="mt-4 rounded-lg border border-red-200 bg-red-50 px-3 py-2 text-sm text-red-700">
            {errorMsg}
          </div>
        ) : null}

        {mode === 'OTP' ? (
          <form onSubmit={(e) => void handleVerifyOtp(e)} className="mt-4 space-y-4">
            <div>
              <label className="block text-sm font-medium text-slate-700">
                Mobile or Email Identifier
              </label>
              <div className="mt-1 flex gap-2">
                <input
                  type="text"
                  value={identifier}
                  onChange={(e) => {
                    setIdentifier(e.target.value);
                  }}
                  className="w-full rounded-lg border border-slate-300 px-3 py-2 text-sm"
                  placeholder="9000000001"
                  required
                />
                <button
                  type="button"
                  disabled={busy}
                  onClick={() => void handleRequestOtp()}
                  className="shrink-0 rounded-lg bg-slate-800 px-3 py-2 text-sm font-medium text-white hover:bg-slate-700 disabled:opacity-50"
                >
                  Send OTP
                </button>
              </div>
              {devCodeHint ? (
                <p className="mt-1 text-xs text-emerald-700">
                  Dev Inbox OTP auto-filled: <span className="font-mono font-bold">{devCodeHint}</span>
                </p>
              ) : null}
            </div>

            <div>
              <label className="block text-sm font-medium text-slate-700">6-digit OTP</label>
              <input
                type="text"
                value={otp}
                onChange={(e) => {
                  setOtp(e.target.value);
                }}
                className="mt-1 w-full rounded-lg border border-slate-300 px-3 py-2 font-mono text-sm"
                placeholder="6-digit OTP"
                required
              />
            </div>

            <button
              type="submit"
              disabled={busy}
              className="w-full rounded-lg bg-indigo-600 px-4 py-2 text-sm font-medium text-white hover:bg-indigo-700 disabled:opacity-50"
            >
              Verify OTP & Enter Candidate Portal
            </button>
          </form>
        ) : (
          <form onSubmit={(e) => void handleStaffLogin(e)} className="mt-4 space-y-4">
            <div>
              <label className="block text-sm font-medium text-slate-700">Staff Username</label>
              <input
                type="text"
                value={username}
                onChange={(e) => {
                  setUsername(e.target.value);
                }}
                className="mt-1 w-full rounded-lg border border-slate-300 px-3 py-2 text-sm"
                required
              />
            </div>

            <div>
              <label className="block text-sm font-medium text-slate-700">Password</label>
              <input
                type="password"
                value={password}
                onChange={(e) => {
                  setPassword(e.target.value);
                }}
                className="mt-1 w-full rounded-lg border border-slate-300 px-3 py-2 text-sm"
                required
              />
            </div>

            <button
              type="submit"
              disabled={busy}
              className="w-full rounded-lg bg-indigo-600 px-4 py-2 text-sm font-medium text-white hover:bg-indigo-700 disabled:opacity-50"
            >
              Sign In as Staff
            </button>
          </form>
        )}
      </section>

      <section className="rounded-xl border border-slate-200 bg-white p-6 shadow-sm">
        <h2 className="text-lg font-semibold text-slate-900">Demo Deployment Credentials (UI-03)</h2>
        <p className="mt-1 text-sm text-slate-600">
          Click any role below to populate the login form for live verification.
        </p>

        <div className="mt-4 max-h-96 overflow-y-auto rounded-lg border border-slate-200">
          <table className="w-full text-left text-xs">
            <thead className="bg-slate-50 text-slate-600">
              <tr>
                <th className="px-3 py-2">Role</th>
                <th className="px-3 py-2">Account</th>
                <th className="px-3 py-2">Password / Hint</th>
                <th className="px-3 py-2">Action</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-100">
              {demoAccounts.map((acct) => (
                <tr key={acct.role} className="hover:bg-slate-50">
                  <td className="px-3 py-2 font-mono font-medium text-indigo-700">{acct.role}</td>
                  <td className="px-3 py-2 font-mono">{acct.identifierOrUsername}</td>
                  <td className="px-3 py-2 font-mono text-slate-600">{acct.passwordOrHint}</td>
                  <td className="px-3 py-2">
                    <button
                      type="button"
                      onClick={() => {
                        applyDemoAccount(acct);
                      }}
                      className="rounded bg-slate-100 px-2 py-1 font-medium text-slate-800 hover:bg-slate-200"
                    >
                      Use
                    </button>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </section>
    </div>
  );
}
