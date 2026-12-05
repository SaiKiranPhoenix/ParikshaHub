import { useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { useParams } from 'react-router-dom';
import { useAuth } from '../auth/AuthContext.js';
import type { PublicResultResponse, QrVerifyResponse } from '../api/client.js';

export function ResultLookupPage() {
  const { api } = useAuth();
  const [rollNo, setRollNo] = useState('');
  const [dob, setDob] = useState('1998-06-15');
  const [result, setResult] = useState<PublicResultResponse | null>(null);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  const clockQuery = useQuery({
    queryKey: ['public-clock'],
    queryFn: () => api.getClock(),
    refetchInterval: 5000
  });

  async function handleLookup(e: React.SyntheticEvent) {
    e.preventDefault();
    setErrorMsg(null);
    setResult(null);
    try {
      const res = await api.lookupPublicResult(rollNo.trim(), dob.trim());
      setResult(res);
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Lookup failed');
    }
  }

  return (
    <div className="space-y-6">
      <div className="rounded-xl border border-slate-200 bg-white p-6 shadow-sm">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h1 className="text-xl font-semibold text-slate-900">Public Result Lookup (UI-09)</h1>
          <span className="rounded-full bg-slate-100 px-3 py-1 font-mono text-xs text-slate-700">
            Server Clock: {clockQuery.data?.nowIso ?? 'connecting...'}
          </span>
        </div>

        <form onSubmit={(e) => void handleLookup(e)} className="mt-4 grid gap-4 sm:grid-cols-3">
          <input
            value={rollNo}
            onChange={(e) => {
              setRollNo(e.target.value);
            }}
            placeholder="Roll Number (e.g. SSRB26...)"
            className="rounded-lg border border-slate-300 px-3 py-2 text-sm"
            required
          />
          <input
            value={dob}
            onChange={(e) => {
              setDob(e.target.value);
            }}
            placeholder="YYYY-MM-DD"
            className="rounded-lg border border-slate-300 px-3 py-2 text-sm"
            required
          />
          <button
            type="submit"
            className="rounded-lg bg-indigo-600 px-4 py-2 text-sm font-medium text-white hover:bg-indigo-700"
          >
            Check Result
          </button>
        </form>

        {errorMsg ? (
          <div className="mt-4 rounded-lg border border-red-200 bg-red-50 px-3 py-2 text-sm text-red-700">
            {errorMsg}
          </div>
        ) : null}

        {result ? (
          <div className="mt-4 rounded-lg border border-slate-200 bg-slate-50 p-4 text-sm">
            {!result.published ? (
              <p className="font-medium text-amber-800">
                Results are embargoed until <span className="font-mono">{result.publishAt}</span>.
              </p>
            ) : (
              <div className="space-y-1">
                <p className="font-semibold text-slate-900">
                  Roll No: <span className="font-mono">{result.rollNo}</span> — Revision r
                  {result.revisionNumber ?? 1}
                </p>
                <p className="text-slate-700">
                  Normalised Marks: <span className="font-mono font-bold">{result.normalisedMarks}</span> | Raw:{' '}
                  <span className="font-mono">{result.rawMarks}</span> | Rank:{' '}
                  <span className="font-mono font-bold">{result.rank}</span> | Selected Post:{' '}
                  <span className="font-mono">{result.selectedPost ?? 'None'}</span>
                </p>
              </div>
            )}
          </div>
        ) : null}
      </div>
    </div>
  );
}

export function VerifyQrPage() {
  const { api } = useAuth();
  const { token: paramToken } = useParams();
  const [tokenInput, setTokenInput] = useState(paramToken ?? '');
  const [verdict, setVerdict] = useState<QrVerifyResponse | null>(null);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  async function handleVerify(e: React.SyntheticEvent) {
    e.preventDefault();
    setErrorMsg(null);
    try {
      const res = await api.verifyQrToken(tokenInput.trim());
      setVerdict(res);
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Verification failed');
    }
  }

  return (
    <div className="rounded-xl border border-slate-200 bg-white p-6 shadow-sm">
      <h1 className="text-xl font-semibold text-slate-900">Admit Card / Selection QR Verification</h1>
      <form onSubmit={(e) => void handleVerify(e)} className="mt-4 flex gap-2">
        <input
          value={tokenInput}
          onChange={(e) => {
            setTokenInput(e.target.value);
          }}
          placeholder="Paste Ed25519 QR token..."
          className="w-full rounded-lg border border-slate-300 px-3 py-2 font-mono text-sm"
          required
        />
        <button
          type="submit"
          className="shrink-0 rounded-lg bg-indigo-600 px-4 py-2 text-sm font-medium text-white hover:bg-indigo-700"
        >
          Verify
        </button>
      </form>

      {errorMsg ? (
        <div className="mt-4 rounded-lg border border-red-200 bg-red-50 px-3 py-2 text-sm text-red-700">
          {errorMsg}
        </div>
      ) : null}

      {verdict ? (
        <div
          className={`mt-4 rounded-lg border p-4 text-sm ${
            verdict.status === 'VALID'
              ? 'border-emerald-200 bg-emerald-50 text-emerald-900'
              : 'border-red-200 bg-red-50 text-red-900'
          }`}
        >
          <p className="font-semibold">
            {verdict.status === 'VALID' ? 'VALID CREDENTIAL' : `INVALID / ${verdict.status}`}
          </p>
          {verdict.rollNo ? (
            <p className="mt-1 font-mono text-xs">
              Roll No: {verdict.rollNo} | Centre: {verdict.centreCode} | Shift: {verdict.shiftId} | Seat:{' '}
              {verdict.seatNo}
            </p>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}
