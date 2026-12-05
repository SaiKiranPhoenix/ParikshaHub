import { useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useAuth } from '../auth/AuthContext.js';

export function StaffConsolePage() {
  const { api, session } = useAuth();
  const queryClient = useQueryClient();
  const [advanceSec, setAdvanceSec] = useState(60);
  const [webhookSample, setWebhookSample] = useState('{"type":"SELECTION_PUBLISHED","revision":1}');
  const [webhookDigest, setWebhookDigest] = useState<string | null>(null);
  const [feedback, setFeedback] = useState<string | null>(null);
  const role = session?.user.role ?? 'controller';

  const clockQuery = useQuery({
    queryKey: ['staff-clock'],
    queryFn: () => api.getClock(),
    refetchInterval: 5000
  });

  async function handleAdvanceClock() {
    setFeedback(null);
    try {
      const snap = await api.advanceClock(advanceSec);
      await queryClient.invalidateQueries({ queryKey: ['staff-clock'] });
      setFeedback(`VirtualClock advanced to ${snap.nowIso}`);
    } catch (err) {
      setFeedback(err instanceof Error ? err.message : 'Clock advance failed');
    }
  }

  async function handleFreezeToggle(freeze: boolean) {
    setFeedback(null);
    try {
      const snap = freeze ? await api.freezeClock() : await api.resumeClock();
      await queryClient.invalidateQueries({ queryKey: ['staff-clock'] });
      setFeedback(`Clock is now ${snap.frozen ? 'FROZEN' : 'RUNNING'} at ${snap.nowIso}`);
    } catch (err) {
      setFeedback(err instanceof Error ? err.message : 'Clock state change failed');
    }
  }

  async function handleRunAllocation(dryRun: boolean) {
    setFeedback(null);
    try {
      const res = await api.triggerAllocation('01950000-0000-7000-8000-000000000001', dryRun);
      setFeedback(`Allocation ${dryRun ? 'dry-run' : 'live run'} response: ${JSON.stringify(res).slice(0, 120)}`);
    } catch (err) {
      setFeedback(err instanceof Error ? err.message : 'Allocation trigger failed');
    }
  }

  async function handleReconcilePayments() {
    setFeedback(null);
    try {
      const res = await api.reconcilePayments();
      setFeedback(`Finance reconciliation checked; updated ${String(res.reconciledCount)} stale attempts`);
    } catch (err) {
      setFeedback(err instanceof Error ? err.message : 'Reconciliation failed');
    }
  }

  async function handleAuditCheck() {
    setFeedback(null);
    try {
      const res = await api.getAuditVerify();
      setFeedback(
        `Audit hash chain: ${res.ok ? 'INTACT' : 'BROKEN'} (records=${String(res.total)}, root=${res.merkleRoot.slice(0, 12)})`
      );
    } catch (err) {
      setFeedback(err instanceof Error ? err.message : 'Audit check failed');
    }
  }

  async function handleComputeWebhookSha() {
    const buf = new TextEncoder().encode(webhookSample);
    const digest = await crypto.subtle.digest('SHA-256', buf);
    const hex = Array.from(new Uint8Array(digest))
      .map((b) => b.toString(16).padStart(2, '0'))
      .join('');
    setWebhookDigest(hex);
  }

  return (
    <div className="space-y-6">
      <div className="rounded-xl border border-slate-200 bg-white p-6 shadow-sm">
        <h1 className="text-xl font-semibold text-slate-900">Saptagiri Staff Operations Console</h1>
        <p className="mt-1 text-sm text-slate-600">
          Signed in as <span className="font-mono font-medium">{session?.user.displayName}</span> (role:{' '}
          <span className="font-mono font-semibold text-indigo-700">{role}</span>)
        </p>

        {feedback ? (
          <div className="mt-4 rounded-lg border border-indigo-200 bg-indigo-50 px-3 py-2 text-sm text-indigo-800">
            {feedback}
          </div>
        ) : null}

        <div className="mt-4 rounded-lg border border-slate-200 bg-slate-50 p-4 text-sm">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div>
              <p className="font-medium text-slate-800">Virtual Clock Control (UI-18)</p>
              <p className="font-mono text-xs text-slate-600">
                Current: {clockQuery.data?.nowIso ?? 'connecting...'}{' '}
                {clockQuery.data?.frozen ? '(FROZEN)' : '(RUNNING)'}
              </p>
            </div>
            {role === 'sysops' || role === 'admin' ? (
              <div className="flex flex-wrap items-center gap-2">
                <input
                  type="number"
                  aria-label="Clock advance seconds"
                  value={advanceSec}
                  onChange={(e) => {
                    setAdvanceSec(Number(e.target.value));
                  }}
                  className="w-24 rounded-lg border border-slate-300 px-2 py-1 text-sm"
                />
                <button
                  type="button"
                  onClick={() => void handleAdvanceClock()}
                  className="rounded-lg bg-slate-900 px-3 py-1.5 text-xs font-medium text-white hover:bg-slate-800"
                >
                  Advance (s)
                </button>
                <button
                  type="button"
                  onClick={() => void handleFreezeToggle(true)}
                  className="rounded-lg border border-slate-300 bg-white px-2.5 py-1.5 text-xs font-medium text-slate-700 hover:bg-slate-100"
                >
                  Freeze
                </button>
                <button
                  type="button"
                  onClick={() => void handleFreezeToggle(false)}
                  className="rounded-lg border border-slate-300 bg-white px-2.5 py-1.5 text-xs font-medium text-slate-700 hover:bg-slate-100"
                >
                  Resume
                </button>
              </div>
            ) : (
              <span className="text-xs text-slate-500">Clock mutation requires sysops/admin role</span>
            )}
          </div>
        </div>
      </div>

      <div className="grid gap-6 md:grid-cols-2">
        <section className="rounded-xl border border-slate-200 bg-white p-5 shadow-sm">
          <h2 className="text-base font-semibold text-slate-900">Controller & Allocation (UI-10)</h2>
          <p className="mt-1 text-xs text-slate-600">
            Deterministic seat allocation (`allocation_svc`), overflow inspection, and centre cancellation relocation.
          </p>
          <div className="mt-3 flex gap-2">
            <button
              type="button"
              disabled={role !== 'controller' && role !== 'admin'}
              onClick={() => void handleRunAllocation(true)}
              className="rounded-lg bg-indigo-600 px-3 py-1.5 text-xs font-medium text-white disabled:opacity-40"
            >
              Trigger Allocation Dry-Run
            </button>
            <button
              type="button"
              disabled={role !== 'controller' && role !== 'admin'}
              onClick={() => void handleRunAllocation(false)}
              className="rounded-lg bg-slate-800 px-3 py-1.5 text-xs font-medium text-white disabled:opacity-40"
            >
              Commit Run
            </button>
          </div>
        </section>

        <section className="rounded-xl border border-slate-200 bg-white p-5 shadow-sm">
          <h2 className="text-base font-semibold text-slate-900">Finance & Ledger Reconciliation (UI-11)</h2>
          <p className="mt-1 text-xs text-slate-600">
            Reconcile timed-out gateway orders via authoritative status query & verify balanced paise ledger.
          </p>
          <div className="mt-3">
            <button
              type="button"
              disabled={role !== 'finance' && role !== 'admin'}
              onClick={() => void handleReconcilePayments()}
              className="rounded-lg bg-emerald-700 px-3 py-1.5 text-xs font-medium text-white disabled:opacity-40"
            >
              Reconcile Stale Attempts
            </button>
          </div>
        </section>

        <section className="rounded-xl border border-slate-200 bg-white p-5 shadow-sm">
          <h2 className="text-base font-semibold text-slate-900">Sysops & Chairman Audit Seal (UI-15 / UI-18)</h2>
          <p className="mt-1 text-xs text-slate-600">
            Verify cryptographic SHA-256 hash chain and Merkle seal across immutable `event_log`.
          </p>
          <div className="mt-3">
            <button
              type="button"
              disabled={role !== 'sysops' && role !== 'chairman' && role !== 'admin'}
              onClick={() => void handleAuditCheck()}
              className="rounded-lg bg-slate-900 px-3 py-1.5 text-xs font-medium text-white disabled:opacity-40"
            >
              Verify Hash Chain
            </button>
          </div>
        </section>

        <section className="rounded-xl border border-slate-200 bg-white p-5 shadow-sm">
          <h2 className="text-base font-semibold text-slate-900">Department Webhook Hash Verifier (UI-16)</h2>
          <p className="mt-1 text-xs text-slate-600">
            Paste raw webhook payload JSON to compute its canonical SHA-256 body digest before Ed25519 signature check.
          </p>
          <textarea
            aria-label="Webhook JSON body"
            rows={2}
            value={webhookSample}
            onChange={(e) => {
              setWebhookSample(e.target.value);
            }}
            className="mt-2 w-full rounded-lg border border-slate-300 p-2 font-mono text-xs"
          />
          <div className="mt-2 flex items-center justify-between gap-2">
            <button
              type="button"
              onClick={() => void handleComputeWebhookSha()}
              className="rounded-lg border border-slate-300 bg-slate-100 px-3 py-1 text-xs font-medium text-slate-800 hover:bg-slate-200"
            >
              Compute Payload SHA-256
            </button>
            {webhookDigest ? (
              <span className="truncate font-mono text-xs text-emerald-700">{webhookDigest}</span>
            ) : null}
          </div>
        </section>
      </div>
    </div>
  );
}
