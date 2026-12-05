import { useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useAuth } from '../auth/AuthContext.js';

export function StaffConsolePage() {
  const { api, session } = useAuth();
  const queryClient = useQueryClient();
  const [advanceSec, setAdvanceSec] = useState(60);
  const [feedback, setFeedback] = useState<string | null>(null);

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

  return (
    <div className="space-y-6">
      <div className="rounded-xl border border-slate-200 bg-white p-6 shadow-sm">
        <h1 className="text-xl font-semibold text-slate-900">Saptagiri Staff Operations Console</h1>
        <p className="mt-1 text-sm text-slate-600">
          Signed in as <span className="font-mono font-medium">{session?.user.displayName}</span> (role:{' '}
          <span className="font-mono font-semibold text-indigo-700">{session?.user.role}</span>)
        </p>

        <div className="mt-4 rounded-lg border border-slate-200 bg-slate-50 p-4 text-sm">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div>
              <p className="font-medium text-slate-800">Virtual Clock Control</p>
              <p className="font-mono text-xs text-slate-600">
                Current: {clockQuery.data?.nowIso ?? 'loading...'}{' '}
                {clockQuery.data?.frozen ? '(FROZEN)' : '(RUNNING)'}
              </p>
            </div>
            {(session?.user.role === 'sysops' || session?.user.role === 'admin') ? (
              <div className="flex items-center gap-2">
                <input
                  type="number"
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
                  Advance Clock (s)
                </button>
              </div>
            ) : (
              <span className="text-xs text-slate-500">Clock mutation requires sysops/admin role</span>
            )}
          </div>
          {feedback ? <p className="mt-2 text-xs text-indigo-700">{feedback}</p> : null}
        </div>
      </div>
    </div>
  );
}
