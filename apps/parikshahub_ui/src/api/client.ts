import {
  CreateApplicationDto,
  PublicResultLookupDto,
  RefreshTokenDto,
  RequestOtpDto,
  StaffLoginDto,
  VerifyOtpDto,
  type Role
} from '@parikshahub/contracts';

export interface ProblemErrorPayload {
  type?: string;
  title: string;
  status: number;
  detail?: string;
}

export class ApiClientError extends Error {
  readonly status: number;
  readonly detail: string;

  constructor(status: number, title: string, detail?: string) {
    super(detail ? `${title}: ${detail}` : title);
    this.status = status;
    this.detail = detail ?? title;
  }
}

export interface TokenPairResponse {
  accessToken: string;
  refreshToken: string;
  expiresInSec: number;
  user: {
    id: string;
    role: Role;
    displayName: string;
  };
}

export interface DemoAccountInfo {
  role: Role;
  loginType: 'OTP' | 'STAFF';
  identifierOrUsername: string;
  passwordOrHint: string;
}

export interface ClockSnapshot {
  nowIso: string;
  epochMs: number;
  frozen: boolean;
}

export interface ApplicationSummary {
  id: string;
  applicantId: string;
  examCycleId: string;
  rollNo: string | null;
  status: string;
  fullName: string;
  dob: string;
  email: string;
  mobile: string;
  districtPreferences: [string, string, string];
  postPreferences: string[];
  needsGroundFloor: boolean;
  needsScribe: boolean;
  photoObjectKey: string | null;
  photoVersion: number;
  updatedAt: string;
}

export interface PaymentAttemptSummary {
  id: string;
  merchantOrderId: string;
  amountPaise: number;
  status: 'CREATED' | 'PENDING' | 'SUCCESS' | 'FAILED' | 'EXPIRED';
  gatewayTxnId: string | null;
  mismatchRecorded: boolean;
  settledAt: string | null;
  updatedAt: string;
}

export interface AdmitCardLookupSummary {
  state: 'NOT_STARTED' | 'READY' | 'QUEUED';
  card?: {
    cardId: string;
    rollNo: string;
    centreCode: string;
    centreName: string;
    shiftId: string;
    seatNo: string;
    qrToken: string;
    status: string;
  };
}

export interface PublicResultResponse {
  published: boolean;
  publishAt?: string | null;
  rollNo?: string;
  revisionNumber?: number;
  rawMarks?: string;
  normalisedMarks?: string;
  rank?: number;
  selectedPost?: string | null;
}

export interface QrVerifyResponse {
  status: 'VALID' | 'SUPERSEDED' | 'WITHDRAWN' | 'UNKNOWN';
  rollNo?: string;
  centreCode?: string;
  shiftId?: string;
  seatNo?: string;
  version?: number;
}

export const DEMO_ACCOUNTS_FALLBACK: readonly DemoAccountInfo[] = [
  { role: 'candidate', loginType: 'OTP', identifierOrUsername: '9000000001', passwordOrHint: 'Use Dev OTP Inbox' },
  { role: 'controller', loginType: 'STAFF', identifierOrUsername: 'controller', passwordOrHint: 'Demo@Pass2026!' },
  { role: 'finance', loginType: 'STAFF', identifierOrUsername: 'finance', passwordOrHint: 'Demo@Pass2026!' },
  { role: 'subject_expert', loginType: 'STAFF', identifierOrUsername: 'expert', passwordOrHint: 'Demo@Pass2026!' },
  { role: 'scanning_ops', loginType: 'STAFF', identifierOrUsername: 'scanops', passwordOrHint: 'Demo@Pass2026!' },
  { role: 'reviewer', loginType: 'STAFF', identifierOrUsername: 'reviewer', passwordOrHint: 'Demo@Pass2026!' },
  { role: 'department', loginType: 'STAFF', identifierOrUsername: 'dept_01', passwordOrHint: 'Demo@Pass2026!' },
  { role: 'helpdesk', loginType: 'STAFF', identifierOrUsername: 'helpdesk', passwordOrHint: 'Demo@Pass2026!' },
  { role: 'chairman', loginType: 'STAFF', identifierOrUsername: 'chairman', passwordOrHint: 'Demo@Pass2026!' },
  { role: 'sysops', loginType: 'STAFF', identifierOrUsername: 'sysops', passwordOrHint: 'Demo@Pass2026!' },
  { role: 'admin', loginType: 'STAFF', identifierOrUsername: 'admin', passwordOrHint: 'Demo@Pass2026!' },
  { role: 'hub', loginType: 'STAFF', identifierOrUsername: 'hub_01', passwordOrHint: 'Demo@Pass2026!' }
];

export type CreateAppPayload = Parameters<typeof CreateApplicationDto.parse>[0];

export interface ParikshaApiClientOptions {
  baseUrl?: string;
  getToken?: () => string | null;
  onRefreshToken?: () => Promise<string | null>;
}

export class ParikshaApiClient {
  private readonly baseUrl: string;
  private readonly getToken: () => string | null;
  private readonly onRefreshToken?: () => Promise<string | null>;

  constructor(options: ParikshaApiClientOptions = {}) {
    this.baseUrl = (options.baseUrl ?? '').replace(/\/$/, '');
    this.getToken = options.getToken ?? (() => null);
    this.onRefreshToken = options.onRefreshToken;
  }

  private async request<T>(
    path: string,
    init: RequestInit = {},
    retried = false
  ): Promise<T> {
    const token = this.getToken();
    const headers = new Headers(init.headers);
    if (!headers.has('content-type') && init.body) {
      headers.set('content-type', 'application/json');
    }
    if (token && !headers.has('authorization')) {
      headers.set('authorization', `Bearer ${token}`);
    }

    const res = await fetch(`${this.baseUrl}${path}`, {
      ...init,
      headers
    });

    if (res.status === 401 && !retried && this.onRefreshToken) {
      const nextToken = await this.onRefreshToken();
      if (nextToken) {
        return this.request<T>(path, init, true);
      }
    }

    if (!res.ok) {
      let errPayload: ProblemErrorPayload = {
        status: res.status,
        title: res.statusText || 'Request failed'
      };
      try {
        errPayload = (await res.json()) as ProblemErrorPayload;
      } catch {
        // non-JSON fallback
      }
      throw new ApiClientError(res.status, errPayload.title, errPayload.detail);
    }

    return (await res.json()) as T;
  }

  getClock(): Promise<ClockSnapshot> {
    return this.request<ClockSnapshot>('/api/public/clock');
  }

  getDemoAccounts(): Promise<{ accounts: DemoAccountInfo[] }> {
    return this.request<{ accounts: DemoAccountInfo[] }>('/api/public/auth/demo-accounts');
  }

  requestOtp(identifier: string): Promise<{ sent: boolean; expiresInSec: number }> {
    const body = RequestOtpDto.parse({ identifier });
    return this.request('/api/public/auth/otp/request', {
      method: 'POST',
      body: JSON.stringify(body)
    });
  }

  getDevInbox(identifier: string): Promise<{ identifier: string; messages: Array<{ otp: string; sentAt: string }> }> {
    return this.request(`/api/public/auth/dev-inbox/${encodeURIComponent(identifier)}`);
  }

  verifyOtp(identifier: string, otp: string): Promise<TokenPairResponse> {
    const body = VerifyOtpDto.parse({ identifier, otp });
    return this.request('/api/public/auth/otp/verify', {
      method: 'POST',
      body: JSON.stringify(body)
    });
  }

  staffLogin(username: string, password: string): Promise<TokenPairResponse> {
    const body = StaffLoginDto.parse({ username, password });
    return this.request('/api/public/auth/staff/login', {
      method: 'POST',
      body: JSON.stringify(body)
    });
  }

  refreshSession(refreshToken: string): Promise<TokenPairResponse> {
    const body = RefreshTokenDto.parse({ refreshToken });
    return this.request('/api/public/auth/refresh', {
      method: 'POST',
      body: JSON.stringify(body)
    });
  }

  listMyApplications(): Promise<{ applications: ApplicationSummary[] }> {
    return this.request('/api/candidate/applications/me');
  }

  createDraftApplication(payload: CreateAppPayload): Promise<ApplicationSummary> {
    const body = CreateApplicationDto.parse(payload);
    return this.request('/api/candidate/applications', {
      method: 'POST',
      headers: { 'idempotency-key': `ui-app-${crypto.randomUUID()}` },
      body: JSON.stringify(body)
    });
  }

  submitApplication(id: string): Promise<ApplicationSummary> {
    return this.request(`/api/candidate/applications/${encodeURIComponent(id)}/submit`, {
      method: 'POST',
      headers: { 'idempotency-key': `ui-submit-${id}` }
    });
  }

  presignPhoto(
    id: string,
    payload: { contentType: 'image/jpeg' | 'image/png'; sha256: string; sizeBytes: number }
  ): Promise<{ objectKey: string; uploadUrl: string; expiresInSec: number }> {
    return this.request(`/api/candidate/applications/${encodeURIComponent(id)}/photo/presign`, {
      method: 'POST',
      body: JSON.stringify(payload)
    });
  }

  commitPhoto(
    id: string,
    payload: { objectKey: string; sha256: string; width: number; height: number; sizeBytes: number }
  ): Promise<ApplicationSummary> {
    return this.request(`/api/candidate/applications/${encodeURIComponent(id)}/photo/commit`, {
      method: 'POST',
      body: JSON.stringify(payload)
    });
  }

  initiateFeePayment(applicationId: string, idempotencyKey: string): Promise<PaymentAttemptSummary> {
    return this.request('/api/candidate/payments/fee', {
      method: 'POST',
      headers: { 'idempotency-key': idempotencyKey },
      body: JSON.stringify({ applicationId })
    });
  }

  getPaymentAttempt(attemptId: string): Promise<PaymentAttemptSummary> {
    return this.request(`/api/candidate/payments/${encodeURIComponent(attemptId)}`);
  }

  getMyAdmitCard(): Promise<AdmitCardLookupSummary> {
    return this.request('/api/candidate/admitcards/me');
  }

  getCandidateStatus(): Promise<{ status: Record<string, unknown> | null }> {
    return this.request('/api/candidate/status/me');
  }

  lookupPublicResult(rollNo: string, dob: string): Promise<PublicResultResponse> {
    const body = PublicResultLookupDto.parse({ rollNo, dob });
    return this.request('/api/public/results/lookup', {
      method: 'POST',
      body: JSON.stringify(body)
    });
  }

  verifyQrToken(token: string): Promise<QrVerifyResponse> {
    return this.request(`/api/public/verify/${encodeURIComponent(token)}`);
  }

  advanceClock(seconds: number): Promise<ClockSnapshot> {
    return this.request('/api/staff/control/clock/advance', {
      method: 'POST',
      body: JSON.stringify({ deltaMs: Math.round(seconds * 1000) })
    });
  }

  freezeClock(): Promise<ClockSnapshot> {
    return this.request('/api/staff/control/clock/freeze', { method: 'POST' });
  }

  resumeClock(): Promise<ClockSnapshot> {
    return this.request('/api/staff/control/clock/resume', { method: 'POST' });
  }

  triggerAllocation(examCycleId: string, dryRun = true): Promise<Record<string, unknown>> {
    return this.request('/api/staff/allocation/runs', {
      method: 'POST',
      body: JSON.stringify({ examCycleId, dryRun })
    });
  }

  reconcilePayments(): Promise<{ reconciledCount: number }> {
    return this.request('/api/staff/finance/internal/reconcile', { method: 'POST' });
  }

  getAuditVerify(): Promise<{ ok: boolean; total: number; brokenAtSeq: number | null; merkleRoot: string }> {
    return this.request('/api/staff/audit/audit/verify');
  }

  getNotificationStats(): Promise<{ totalRequests: number; covered: number; byChannelState: Record<string, number> }> {
    return this.request('/api/staff/notifications/campaigns/stats');
  }

  getDepartmentFeed(afterSeq = 0): Promise<{ items: Array<{ seq: number; revision: number; type: string; deliveryId: string }> }> {
    return this.request(`/api/dept/feed?after=${String(afterSeq)}&limit=50`);
  }
}
