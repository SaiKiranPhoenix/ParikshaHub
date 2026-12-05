import { useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useAuth } from '../auth/AuthContext.js';

export function CandidatePortalPage() {
  const { api, session } = useAuth();
  const queryClient = useQueryClient();

  const [fullName, setFullName] = useState('Aarav Sharma');
  const [dob, setDob] = useState('1998-06-15');
  const [email, setEmail] = useState('aarav@example.in');
  const [mobile, setMobile] = useState('9000000001');
  const [dist1, setDist1] = useState('D-01');
  const [dist2, setDist2] = useState('D-02');
  const [dist3, setDist3] = useState('D-03');
  const [needsGroundFloor, setNeedsGroundFloor] = useState(false);
  const [needsScribe, setNeedsScribe] = useState(false);
  const [activeAttemptId, setActiveAttemptId] = useState<string | null>(null);
  const [feedback, setFeedback] = useState<string | null>(null);

  const appsQuery = useQuery({
    queryKey: ['candidate-apps', session?.user.id],
    queryFn: () => api.listMyApplications(),
    enabled: Boolean(session)
  });

  const admitCardQuery = useQuery({
    queryKey: ['candidate-admitcard', session?.user.id],
    queryFn: () => api.getMyAdmitCard(),
    enabled: Boolean(session),
    refetchInterval: 5000
  });

  const paymentQuery = useQuery({
    queryKey: ['payment-attempt', activeAttemptId],
    queryFn: () => api.getPaymentAttempt(activeAttemptId ?? ''),
    enabled: Boolean(activeAttemptId),
    refetchInterval: (query) =>
      query.state.data?.status === 'SUCCESS' || query.state.data?.status === 'FAILED' ? false : 3000
  });

  const apps = appsQuery.data?.applications ?? [];
  const currentApp = apps[0];

  async function handleSaveAndSubmit(e: React.SyntheticEvent) {
    e.preventDefault();
    setFeedback(null);
    try {
      const draft = await api.createDraftApplication({
        examCycleId: '01950000-0000-7000-8000-000000000001',
        fullName,
        dob,
        email,
        mobile,
        districtPreferences: [dist1, dist2, dist3],
        postPreferences: ['POST-001', 'POST-002'],
        needsGroundFloor,
        needsScribe,
        waiverClaimed: false
      });
      await api.submitApplication(draft.id);
      await queryClient.invalidateQueries({ queryKey: ['candidate-apps'] });
      setFeedback(`Application submitted (Roll No pending payment/allocation): ${draft.id}`);
    } catch (err) {
      setFeedback(err instanceof Error ? err.message : 'Failed to save application');
    }
  }

  async function handlePayFee() {
    if (!currentApp) return;
    setFeedback(null);
    try {
      const idempotencyKey = `ui-fee-${currentApp.id}-${String(currentApp.photoVersion)}`;
      const attempt = await api.initiateFeePayment(currentApp.id, idempotencyKey);
      setActiveAttemptId(attempt.id);
      setFeedback(`Fee attempt ${attempt.merchantOrderId} is ${attempt.status} (polling enabled)`);
    } catch (err) {
      setFeedback(err instanceof Error ? err.message : 'Payment initiation error');
    }
  }

  async function handlePhotoUpload(e: React.ChangeEvent<HTMLInputElement>) {
    const file = e.target.files?.[0];
    if (!file || !currentApp) return;
    setFeedback(null);
    try {
      const buf = await file.arrayBuffer();
      const digest = await crypto.subtle.digest('SHA-256', buf);
      const sha256 = Array.from(new Uint8Array(digest))
        .map((b) => b.toString(16).padStart(2, '0'))
        .join('');
      const contentType = file.type === 'image/png' ? 'image/png' : 'image/jpeg';
      const presigned = await api.presignPhoto(currentApp.id, {
        contentType,
        sha256,
        sizeBytes: file.size
      });
      await fetch(presigned.uploadUrl, {
        method: 'PUT',
        headers: { 'content-type': contentType },
        body: buf
      });
      await api.commitPhoto(currentApp.id, {
        objectKey: presigned.objectKey,
        sha256,
        width: 400,
        height: 400,
        sizeBytes: file.size
      });
      await queryClient.invalidateQueries({ queryKey: ['candidate-apps'] });
      setFeedback(`Photo uploaded (version ${String(currentApp.photoVersion + 1)})`);
    } catch (err) {
      setFeedback(err instanceof Error ? err.message : 'Photo upload failed');
    }
  }

  return (
    <div className="space-y-6">
      <div className="rounded-xl border border-slate-200 bg-white p-6 shadow-sm">
        <h1 className="text-xl font-semibold text-slate-900">Candidate Application & Timeline</h1>
        <p className="mt-1 text-sm text-slate-600">
          Logged in as <span className="font-mono font-medium">{session?.user.displayName}</span>
        </p>

        {feedback ? (
          <div className="mt-4 rounded-lg border border-indigo-200 bg-indigo-50 px-3 py-2 text-sm text-indigo-800">
            {feedback}
          </div>
        ) : null}

        {currentApp ? (
          <div className="mt-4 rounded-lg border border-slate-200 bg-slate-50 p-4 text-sm">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div>
                <span className="font-semibold text-slate-900">{currentApp.fullName}</span>
                <span className="ml-2 rounded bg-indigo-100 px-2 py-0.5 font-mono text-xs text-indigo-800">
                  {currentApp.status}
                </span>
              </div>
              <div className="font-mono text-xs text-slate-600">App ID: {currentApp.id}</div>
            </div>
            <p className="mt-2 text-slate-700">
              District preferences: {currentApp.districtPreferences.join(' → ')}
              {currentApp.rollNo ? ` | Roll No: ${currentApp.rollNo}` : ''}
            </p>
            <div className="mt-3 flex flex-wrap items-center gap-3">
              <button
                type="button"
                onClick={() => void handlePayFee()}
                className="rounded-lg bg-emerald-600 px-4 py-2 text-xs font-semibold text-white hover:bg-emerald-700"
              >
                Pay Exam Fee (₹500.00 / 50000 paise)
              </button>
              <label className="cursor-pointer rounded-lg border border-slate-300 bg-white px-3 py-2 text-xs font-medium text-slate-700 hover:bg-slate-100">
                Upload Photo (v{currentApp.photoVersion})
                <input
                  type="file"
                  accept="image/jpeg,image/png"
                  onChange={(e) => void handlePhotoUpload(e)}
                  className="hidden"
                />
              </label>
            </div>
          </div>
        ) : (
          <form onSubmit={(e) => void handleSaveAndSubmit(e)} className="mt-4 grid gap-4 sm:grid-cols-2">
            <div>
              <label className="block text-sm font-medium text-slate-700">Full Name</label>
              <input
                value={fullName}
                onChange={(e) => {
                  setFullName(e.target.value);
                }}
                className="mt-1 w-full rounded-lg border border-slate-300 px-3 py-2 text-sm"
                required
              />
            </div>
            <div>
              <label className="block text-sm font-medium text-slate-700">Date of Birth (YYYY-MM-DD)</label>
              <input
                value={dob}
                onChange={(e) => {
                  setDob(e.target.value);
                }}
                className="mt-1 w-full rounded-lg border border-slate-300 px-3 py-2 text-sm"
                required
              />
            </div>
            <div>
              <label className="block text-sm font-medium text-slate-700">Email</label>
              <input
                type="email"
                value={email}
                onChange={(e) => {
                  setEmail(e.target.value);
                }}
                className="mt-1 w-full rounded-lg border border-slate-300 px-3 py-2 text-sm"
                required
              />
            </div>
            <div>
              <label className="block text-sm font-medium text-slate-700">Mobile</label>
              <input
                value={mobile}
                onChange={(e) => {
                  setMobile(e.target.value);
                }}
                className="mt-1 w-full rounded-lg border border-slate-300 px-3 py-2 text-sm"
                required
              />
            </div>
            <div className="grid grid-cols-3 gap-2 sm:col-span-2">
              <input
                value={dist1}
                onChange={(e) => {
                  setDist1(e.target.value);
                }}
                className="rounded-lg border border-slate-300 px-3 py-2 text-sm"
                placeholder="Pref 1"
              />
              <input
                value={dist2}
                onChange={(e) => {
                  setDist2(e.target.value);
                }}
                className="rounded-lg border border-slate-300 px-3 py-2 text-sm"
                placeholder="Pref 2"
              />
              <input
                value={dist3}
                onChange={(e) => {
                  setDist3(e.target.value);
                }}
                className="rounded-lg border border-slate-300 px-3 py-2 text-sm"
                placeholder="Pref 3"
              />
            </div>
            <div className="flex items-center gap-6 sm:col-span-2">
              <label className="flex items-center gap-2 text-sm text-slate-700">
                <input
                  type="checkbox"
                  checked={needsGroundFloor}
                  onChange={(e) => {
                    setNeedsGroundFloor(e.target.checked);
                  }}
                />
                Ground-floor classroom needed
              </label>
              <label className="flex items-center gap-2 text-sm text-slate-700">
                <input
                  type="checkbox"
                  checked={needsScribe}
                  onChange={(e) => {
                    setNeedsScribe(e.target.checked);
                  }}
                />
                Scribe / extra time needed
              </label>
            </div>
            <div className="sm:col-span-2">
              <button
                type="submit"
                className="rounded-lg bg-indigo-600 px-4 py-2 text-sm font-medium text-white hover:bg-indigo-700"
              >
                Create & Submit Application
              </button>
            </div>
          </form>
        )}
      </div>

      {paymentQuery.data ? (
        <div className="rounded-xl border border-slate-200 bg-white p-6 shadow-sm">
          <h2 className="text-lg font-semibold text-slate-900">Payment Reconciliation Status (UI-05)</h2>
          <dl className="mt-3 grid gap-2 text-sm sm:grid-cols-3">
            <div>
              <dt className="text-slate-500">Order</dt>
              <dd className="font-mono">{paymentQuery.data.merchantOrderId}</dd>
            </div>
            <div>
              <dt className="text-slate-500">Status</dt>
              <dd className="font-mono font-semibold text-indigo-700">{paymentQuery.data.status}</dd>
            </div>
            <div>
              <dt className="text-slate-500">Amount (paise)</dt>
              <dd className="font-mono">{paymentQuery.data.amountPaise}</dd>
            </div>
          </dl>
        </div>
      ) : null}

      <div className="rounded-xl border border-slate-200 bg-white p-6 shadow-sm">
        <h2 className="text-lg font-semibold text-slate-900">Admit Card Status</h2>
        {admitCardQuery.data?.state === 'READY' && admitCardQuery.data.card ? (
          <div className="mt-3 rounded-lg border border-emerald-200 bg-emerald-50 p-4 text-sm">
            <p className="font-semibold text-emerald-900">
              Admit Card Ready — Seat {admitCardQuery.data.card.seatNo} ({admitCardQuery.data.card.shiftId})
            </p>
            <p className="mt-1 text-emerald-800">
              Centre: {admitCardQuery.data.card.centreCode} — {admitCardQuery.data.card.centreName}
            </p>
            <p className="mt-1 font-mono text-xs text-emerald-700">
              QR Verify URL: /v/{admitCardQuery.data.card.qrToken}
            </p>
          </div>
        ) : (
          <p className="mt-2 text-sm text-slate-600">
            Status: <span className="font-mono">{admitCardQuery.data?.state ?? 'NOT_STARTED'}</span>
          </p>
        )}
      </div>
    </div>
  );
}
