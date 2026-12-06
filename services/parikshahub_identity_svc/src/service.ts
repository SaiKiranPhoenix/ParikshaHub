import { argon2Sync, randomBytes, randomInt, timingSafeEqual } from 'node:crypto';
import type { Pool } from 'pg';
import { signEd25519Jwt } from '@parikshahub/authz';
import type { Clock } from '@parikshahub/clock';
import type { Role } from '@parikshahub/contracts';
import {
  buildJwks,
  generateEd25519KeyPair,
  hmacSha256Hex,
  sha256Hex,
  type Ed25519KeyPair,
  type Jwks
} from '@parikshahub/crypto';
import { buildEventEnvelope, type EventEnvelope } from '@parikshahub/events';
import { HttpProblemError } from '@parikshahub/http';
import { newUuidV7 } from '@parikshahub/ids';
import { enqueueOutboxEvent } from '@parikshahub/outbox';

export interface UserAccount {
  id: string;
  username: string | null;
  identifier: string | null;
  displayName: string;
  role: Role;
  passwordHash: string | null;
}

export interface RefreshTokenRecord {
  id: string;
  familyId: string;
  userId: string;
  tokenHash: string;
  usedAtMs: number | null;
  revokedAtMs: number | null;
  expiresAtMs: number;
}

interface OtpChallenge {
  identifier: string;
  otpHash: string;
  attempts: number;
  expiresAtMs: number;
  lockedUntilMs: number | null;
  requestTimestampsMs: number[];
}

interface LoginAttemptTracker {
  failuresMs: number[];
  lockedUntilMs: number | null;
}

interface ManagedSigningKey {
  key: Ed25519KeyPair;
  createdAtMs: number;
  expiresAtMs: number | null;
}

export interface ServicePrincipalRecord {
  principalId: string;
  kind: 'HUB' | 'DEPARTMENT';
  secretHash: string;
  version: number;
  status: 'ACTIVE' | 'REVOKED';
  updatedAt: string;
}

export interface LoginAuditRecord {
  id: string;
  eventType:
    | 'LOGIN_SUCCESS'
    | 'LOGIN_FAILURE'
    | 'LOGIN_LOCKED'
    | 'OTP_REQUESTED'
    | 'OTP_VERIFIED'
    | 'REFRESH_REUSE_DETECTED'
    | 'LOGOUT_ALL'
    | 'KEY_ROTATED'
    | 'PRINCIPAL_ROTATED'
    | 'PRINCIPAL_REVOKED';
  principalRef: string;
  role: string | null;
  outcome: 'ALLOWED' | 'DENIED' | 'REVOKED' | 'ROTATED';
  correlationId: string;
  occurredAt: string;
}

export interface IdentityRedisClient {
  get(key: string): Promise<string | null>;
  set(key: string, value: string, secondsToken: 'EX', seconds: number): Promise<unknown>;
}

export interface DemoAccountCredential {
  role: Role;
  loginType: 'OTP' | 'STAFF';
  identifierOrUsername: string;
  passwordOrHint: string;
}

export const DEMO_ACCOUNTS: readonly DemoAccountCredential[] = [
  { role: 'candidate', loginType: 'OTP', identifierOrUsername: '9000000001', passwordOrHint: 'Use /auth/dev-inbox/9000000001' },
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

export function hashPasswordArgon2id(password: string): string {
  const salt = randomBytes(16);
  const derived = argon2Sync('argon2id', {
    message: password,
    nonce: salt,
    parallelism: 1,
    tagLength: 32,
    memory: 16384,
    passes: 2
  });
  return `argon2id$${salt.toString('base64url')}$${derived.toString('base64url')}`;
}

export function verifyPasswordArgon2id(password: string, stored: string): boolean {
  const parts = stored.split('$');
  if (parts.length !== 3 || parts[0] !== 'argon2id' || !parts[1] || !parts[2]) {
    return false;
  }
  const salt = Buffer.from(parts[1], 'base64url');
  const expected = Buffer.from(parts[2], 'base64url');
  const actual = argon2Sync('argon2id', {
    message: password,
    nonce: salt,
    parallelism: 1,
    tagLength: expected.length,
    memory: 16384,
    passes: 2
  });
  return actual.length === expected.length && timingSafeEqual(actual, expected);
}

export class IdentityService {
  private readonly usersById = new Map<string, UserAccount>();
  private readonly usersByUsername = new Map<string, UserAccount>();
  private readonly usersByIdentifier = new Map<string, UserAccount>();
  private readonly refreshTokens = new Map<string, RefreshTokenRecord>();
  private readonly otpChallenges = new Map<string, OtpChallenge>();
  private readonly devOtpInbox = new Map<string, Array<{ otp: string; sentAt: string }>>();
  private readonly staffLoginAttempts = new Map<string, LoginAttemptTracker>();
  private readonly revokedAfterSecByUser = new Map<string, number>();
  private readonly servicePrincipals = new Map<string, ServicePrincipalRecord>();
  private readonly loginAuditEvents: LoginAuditRecord[] = [];
  private readonly emittedEvents: EventEnvelope[] = [];
  private readonly keys: ManagedSigningKey[] = [];
  private readonly keyOverlapMs: number;

  constructor(
    private readonly options: {
      clock: Clock;
      jwtIssuer: string;
      jwtAudience: string;
      otpDevEcho: boolean;
      hubTokenSalt?: string;
      keyOverlapMs?: number;
      pool?: Pool;
      redisState?: IdentityRedisClient;
    }
  ) {
    this.keyOverlapMs = options.keyOverlapMs ?? 3_600_000;
    const nowMs = options.clock.nowMs();
    const initialKid = `kid-${newUuidV7(nowMs).slice(0, 8)}`;
    this.keys.push({
      key: generateEd25519KeyPair(initialKid),
      createdAtMs: nowMs,
      expiresAtMs: null
    });
    this.seedDefaultServicePrincipals();
  }

  getClock(): Clock {
    return this.options.clock;
  }

  getEmittedEvents(): readonly EventEnvelope[] {
    return this.emittedEvents;
  }

  getLoginAuditEvents(): readonly LoginAuditRecord[] {
    return this.loginAuditEvents;
  }

  private pruneExpiredKeys(): void {
    const nowMs = this.options.clock.nowMs();
    while (this.keys.length > 1) {
      const oldest = this.keys[0];
      if (oldest && oldest.expiresAtMs !== null && nowMs >= oldest.expiresAtMs) {
        this.keys.shift();
      } else {
        break;
      }
    }
  }

  getJwks(): Jwks {
    this.pruneExpiredKeys();
    return buildJwks(this.keys.map((k) => ({ kid: k.key.kid, publicKeyPem: k.key.publicKeyPem })));
  }

  getActiveKey(): Ed25519KeyPair {
    const active = this.keys[this.keys.length - 1];
    if (!active) throw new Error('No signing key available');
    return active.key;
  }

  async rotateSigningKey(correlationId = 'key-rotate'): Promise<{
    newKid: string;
    activeKids: string[];
    overlapWindowMs: number;
  }> {
    const nowMs = this.options.clock.nowMs();
    const prev = this.keys[this.keys.length - 1];
    if (prev && prev.expiresAtMs === null) {
      prev.expiresAtMs = nowMs + this.keyOverlapMs;
    }

    const newKid = `kid-${newUuidV7(nowMs).slice(0, 13)}`;
    this.keys.push({
      key: generateEd25519KeyPair(newKid),
      createdAtMs: nowMs,
      expiresAtMs: null
    });
    this.pruneExpiredKeys();
    if (this.keys.length > 4) {
      this.keys.shift();
    }

    await this.recordAudit({
      eventType: 'KEY_ROTATED',
      principalRef: newKid,
      role: null,
      outcome: 'ROTATED',
      correlationId
    });

    return {
      newKid,
      activeKids: this.keys.map((k) => k.key.kid),
      overlapWindowMs: this.keyOverlapMs
    };
  }

  private seedDefaultServicePrincipals(): void {
    const salt = this.options.hubTokenSalt ?? 'dev_hub_token_salt_change_in_prod';
    const nowIso = this.options.clock.nowIso();

    for (let i = 1; i <= 30; i++) {
      const hubId = `HUB_${String(i).padStart(2, '0')}`;
      const rawToken = hmacSha256Hex(salt, hubId).slice(0, 32);
      this.servicePrincipals.set(hubId, {
        principalId: hubId,
        kind: 'HUB',
        secretHash: sha256Hex(rawToken),
        version: 1,
        status: 'ACTIVE',
        updatedAt: nowIso
      });
    }

    for (let i = 1; i <= 40; i++) {
      const deptId = `DEPT_${String(i).padStart(2, '0')}`;
      const rawKey = `dev-dept-key-${String(i).padStart(2, '0')}`;
      this.servicePrincipals.set(deptId, {
        principalId: deptId,
        kind: 'DEPARTMENT',
        secretHash: sha256Hex(rawKey),
        version: 1,
        status: 'ACTIVE',
        updatedAt: nowIso
      });
    }
  }

  listServicePrincipals(kind?: 'HUB' | 'DEPARTMENT'): Array<Omit<ServicePrincipalRecord, 'secretHash'>> {
    return Array.from(this.servicePrincipals.values())
      .filter((p) => !kind || p.kind === kind)
      .map(({ secretHash: _s, ...rest }) => rest);
  }

  verifyServicePrincipal(kind: 'HUB' | 'DEPARTMENT', principalId: string, secret: string): boolean {
    const rec = this.servicePrincipals.get(principalId);
    if (!rec || rec.kind !== kind || rec.status !== 'ACTIVE') {
      return false;
    }
    const candidateHash = Buffer.from(sha256Hex(secret), 'utf8');
    const storedHash = Buffer.from(rec.secretHash, 'utf8');
    return candidateHash.length === storedHash.length && timingSafeEqual(candidateHash, storedHash);
  }

  async rotateServicePrincipal(
    kind: 'HUB' | 'DEPARTMENT',
    principalId: string,
    correlationId = 'principal-rotate'
  ): Promise<{ principalId: string; kind: 'HUB' | 'DEPARTMENT'; version: number; secret: string }> {
    const rec = this.servicePrincipals.get(principalId);
    if (!rec || rec.kind !== kind) {
      throw new HttpProblemError({ status: 404, title: 'Principal Not Found' });
    }
    const secret = `${kind.toLowerCase()}_${randomBytes(18).toString('base64url')}`;
    rec.secretHash = sha256Hex(secret);
    rec.version += 1;
    rec.status = 'ACTIVE';
    rec.updatedAt = this.options.clock.nowIso();

    if (this.options.pool) {
      await this.options.pool.query(
        `INSERT INTO service_principals (principal_id, kind, secret_hash, version, status, updated_at)
         VALUES ($1, $2, $3, $4, $5, $6::timestamptz)
         ON CONFLICT (principal_id) DO UPDATE
         SET secret_hash = EXCLUDED.secret_hash, version = EXCLUDED.version,
             status = EXCLUDED.status, updated_at = EXCLUDED.updated_at`,
        [rec.principalId, rec.kind, rec.secretHash, rec.version, rec.status, rec.updatedAt]
      );
    }

    await this.recordAudit({
      eventType: 'PRINCIPAL_ROTATED',
      principalRef: principalId,
      role: kind === 'HUB' ? 'hub' : 'department',
      outcome: 'ROTATED',
      correlationId
    });

    return { principalId, kind, version: rec.version, secret };
  }

  async revokeServicePrincipal(
    kind: 'HUB' | 'DEPARTMENT',
    principalId: string,
    correlationId = 'principal-revoke'
  ): Promise<{ principalId: string; status: 'REVOKED' }> {
    const rec = this.servicePrincipals.get(principalId);
    if (!rec || rec.kind !== kind) {
      throw new HttpProblemError({ status: 404, title: 'Principal Not Found' });
    }
    rec.status = 'REVOKED';
    rec.updatedAt = this.options.clock.nowIso();

    if (this.options.pool) {
      await this.options.pool.query(
        `UPDATE service_principals SET status = 'REVOKED', updated_at = $2::timestamptz WHERE principal_id = $1`,
        [principalId, rec.updatedAt]
      );
    }

    await this.recordAudit({
      eventType: 'PRINCIPAL_REVOKED',
      principalRef: principalId,
      role: kind === 'HUB' ? 'hub' : 'department',
      outcome: 'REVOKED',
      correlationId
    });

    return { principalId, status: 'REVOKED' };
  }

  async seedDemoAccounts(): Promise<void> {
    const nowMs = this.options.clock.nowMs();
    for (let i = 0; i < DEMO_ACCOUNTS.length; i++) {
      const demo = DEMO_ACCOUNTS[i];
      if (!demo) continue;
      const userId = newUuidV7(nowMs + i);
      if (demo.loginType === 'OTP') {
        const user: UserAccount = {
          id: userId,
          username: null,
          identifier: demo.identifierOrUsername,
          displayName: 'Demo Candidate',
          role: demo.role,
          passwordHash: null
        };
        await this.upsertUser(user, 'demo-seed');
      } else {
        const user: UserAccount = {
          id: userId,
          username: demo.identifierOrUsername,
          identifier: null,
          displayName: `Demo ${demo.role}`,
          role: demo.role,
          passwordHash: hashPasswordArgon2id(demo.passwordOrHint)
        };
        await this.upsertUser(user, 'demo-seed');
      }
    }
  }

  async upsertUser(user: UserAccount, correlationId = 'user-upsert'): Promise<void> {
    if (user.username && this.usersByUsername.has(user.username)) return;
    if (user.identifier && this.usersByIdentifier.has(user.identifier)) return;

    if (this.options.pool) {
      const existing = user.username
        ? await this.options.pool.query<{ id: string }>(
            'SELECT id FROM users WHERE username = $1 LIMIT 1',
            [user.username]
          )
        : user.identifier
          ? await this.options.pool.query<{ id: string }>(
              'SELECT id FROM users WHERE identifier = $1 LIMIT 1',
              [user.identifier]
            )
          : { rows: [] as Array<{ id: string }> };

      const existingId = existing.rows[0]?.id;
      if (existingId) {
        const hydrated: UserAccount = { ...user, id: existingId };
        this.usersById.set(existingId, hydrated);
        if (hydrated.username) this.usersByUsername.set(hydrated.username, hydrated);
        if (hydrated.identifier) this.usersByIdentifier.set(hydrated.identifier, hydrated);
        return;
      }

      const client = await this.options.pool.connect();
      try {
        await client.query('BEGIN');
        const inserted = await client.query<{ id: string }>(
          `INSERT INTO users (id, username, identifier, display_name, password_hash, created_at)
           VALUES ($1, $2, $3, $4, $5, $6::timestamptz)
           ON CONFLICT DO NOTHING
           RETURNING id`,
          [
            user.id,
            user.username,
            user.identifier,
            user.displayName,
            user.passwordHash,
            this.options.clock.nowIso()
          ]
        );
        if (inserted.rows[0]?.id) {
          const createdEnv = buildEventEnvelope({
            type: 'identity.user.created.v1',
            producer: 'parikshahub_identity_svc',
            aggregateId: user.id,
            aggregateVersion: 1,
            correlationId,
            clock: this.options.clock,
            payload: {
              userId: user.id,
              role: user.role,
              loginType: user.passwordHash ? 'STAFF' : 'OTP',
              createdAt: this.options.clock.nowIso()
            }
          });
          await client.query(
            `INSERT INTO role_assignments (id, user_id, role, assigned_at)
             VALUES ($1, $2, $3, $4::timestamptz)
             ON CONFLICT DO NOTHING`,
            [newUuidV7(this.options.clock.nowMs()), user.id, user.role, this.options.clock.nowIso()]
          );
          await enqueueOutboxEvent(client, createdEnv);
          this.emittedEvents.push(createdEnv);
          this.usersById.set(user.id, user);
          if (user.username) this.usersByUsername.set(user.username, user);
          if (user.identifier) this.usersByIdentifier.set(user.identifier, user);
        }
        await client.query('COMMIT');
        if (!inserted.rows[0]?.id) {
          // Concurrent replica inserted first; hydrate canonical DB user id
          const refetch = user.username
            ? await this.options.pool.query<{ id: string }>(
                'SELECT id FROM users WHERE username = $1 LIMIT 1',
                [user.username]
              )
            : user.identifier
              ? await this.options.pool.query<{ id: string }>(
                  'SELECT id FROM users WHERE identifier = $1 LIMIT 1',
                  [user.identifier]
                )
              : { rows: [] as Array<{ id: string }> };
          const winnerId = refetch.rows[0]?.id ?? user.id;
          const hydrated: UserAccount = { ...user, id: winnerId };
          this.usersById.set(winnerId, hydrated);
          if (hydrated.username) this.usersByUsername.set(hydrated.username, hydrated);
          if (hydrated.identifier) this.usersByIdentifier.set(hydrated.identifier, hydrated);
        }
      } catch (err) {
        await client.query('ROLLBACK');
        throw err;
      } finally {
        client.release();
      }
      return;
    }

    this.usersById.set(user.id, user);
    if (user.username) this.usersByUsername.set(user.username, user);
    if (user.identifier) this.usersByIdentifier.set(user.identifier, user);

    const createdEnv = buildEventEnvelope({
      type: 'identity.user.created.v1',
      producer: 'parikshahub_identity_svc',
      aggregateId: user.id,
      aggregateVersion: 1,
      correlationId,
      clock: this.options.clock,
      payload: {
        userId: user.id,
        role: user.role,
        loginType: user.passwordHash ? 'STAFF' : 'OTP',
        createdAt: this.options.clock.nowIso()
      }
    });
    this.emittedEvents.push(createdEnv);
  }

  async changeUserRole(
    userId: string,
    newRole: Role,
    changedBy: string,
    correlationId = 'role-change'
  ): Promise<UserAccount> {
    const user = this.usersById.get(userId);
    if (!user) {
      throw new HttpProblemError({ status: 404, title: 'User Not Found' });
    }
    const previousRole = user.role;
    user.role = newRole;

    const roleEnv = buildEventEnvelope({
      type: 'identity.role.changed.v1',
      producer: 'parikshahub_identity_svc',
      aggregateId: user.id,
      aggregateVersion: 2,
      correlationId,
      clock: this.options.clock,
      payload: {
        userId: user.id,
        previousRole,
        newRole,
        changedBy,
        changedAt: this.options.clock.nowIso()
      }
    });
    this.emittedEvents.push(roleEnv);

    if (this.options.pool) {
      const client = await this.options.pool.connect();
      try {
        await client.query('BEGIN');
        await client.query(
          `INSERT INTO role_assignments (id, user_id, role, assigned_at)
           VALUES ($1, $2, $3, $4::timestamptz)
           ON CONFLICT DO NOTHING`,
          [newUuidV7(this.options.clock.nowMs()), user.id, newRole, this.options.clock.nowIso()]
        );
        await enqueueOutboxEvent(client, roleEnv);
        await client.query('COMMIT');
      } catch (err) {
        await client.query('ROLLBACK');
        throw err;
      } finally {
        client.release();
      }
    }

    return user;
  }

  async requestOtp(
    identifier: string,
    correlationId = 'otp-req'
  ): Promise<{ sent: true; expiresInSeconds: number }> {
    const nowMs = this.options.clock.nowMs();
    const existing = this.otpChallenges.get(identifier);
    if (existing?.lockedUntilMs && nowMs < existing.lockedUntilMs) {
      await this.recordAudit({
        eventType: 'LOGIN_LOCKED',
        principalRef: `otp:${identifier.slice(-4)}`,
        role: 'candidate',
        outcome: 'DENIED',
        correlationId
      });
      throw new HttpProblemError({
        status: 429,
        title: 'OTP Locked',
        detail: 'Too many failed OTP attempts; try again later'
      });
    }

    const windowStart = nowMs - 10 * 60 * 1000;
    const recent = (existing?.requestTimestampsMs ?? []).filter((t) => t >= windowStart);
    if (recent.length >= 5) {
      throw new HttpProblemError({
        status: 429,
        title: 'OTP Rate Limit Exceeded',
        detail: 'Maximum 5 OTP requests per 10 minutes'
      });
    }

    const otp = String(randomInt(100_000, 999_999));
    recent.push(nowMs);
    this.otpChallenges.set(identifier, {
      identifier,
      otpHash: sha256Hex(`${identifier}:${otp}`),
      attempts: 0,
      expiresAtMs: nowMs + 5 * 60 * 1000,
      lockedUntilMs: null,
      requestTimestampsMs: recent
    });

    if (this.options.otpDevEcho) {
      const box = this.devOtpInbox.get(identifier) ?? [];
      box.push({ otp, sentAt: this.options.clock.nowIso() });
      this.devOtpInbox.set(identifier, box);
    }

    await this.recordAudit({
      eventType: 'OTP_REQUESTED',
      principalRef: `otp:${identifier.slice(-4)}`,
      role: 'candidate',
      outcome: 'ALLOWED',
      correlationId
    });

    return { sent: true, expiresInSeconds: 300 };
  }

  getDevInbox(identifier: string) {
    if (!this.options.otpDevEcho) {
      throw new HttpProblemError({ status: 404, title: 'Not Found' });
    }
    return this.devOtpInbox.get(identifier) ?? [];
  }

  async verifyOtp(identifier: string, otp: string, correlationId = 'otp-verify') {
    const nowMs = this.options.clock.nowMs();
    const challenge = this.otpChallenges.get(identifier);
    if (!challenge) {
      await this.recordAudit({
        eventType: 'LOGIN_FAILURE',
        principalRef: `otp:${identifier.slice(-4)}`,
        role: 'candidate',
        outcome: 'DENIED',
        correlationId
      });
      throw new HttpProblemError({ status: 401, title: 'Unauthorized', detail: 'Invalid OTP' });
    }
    if (challenge.lockedUntilMs && nowMs < challenge.lockedUntilMs) {
      throw new HttpProblemError({ status: 429, title: 'OTP Locked', detail: 'Try again later' });
    }
    if (nowMs > challenge.expiresAtMs) {
      throw new HttpProblemError({ status: 401, title: 'Unauthorized', detail: 'OTP expired' });
    }

    const expectedHash = sha256Hex(`${identifier}:${otp}`);
    if (expectedHash !== challenge.otpHash) {
      challenge.attempts += 1;
      if (challenge.attempts >= 5) {
        challenge.lockedUntilMs = nowMs + 15 * 60 * 1000;
      }
      await this.recordAudit({
        eventType: 'LOGIN_FAILURE',
        principalRef: `otp:${identifier.slice(-4)}`,
        role: 'candidate',
        outcome: 'DENIED',
        correlationId
      });
      throw new HttpProblemError({ status: 401, title: 'Unauthorized', detail: 'Invalid OTP' });
    }

    this.otpChallenges.delete(identifier);

    let user = this.usersByIdentifier.get(identifier);
    if (!user) {
      user = {
        id: newUuidV7(nowMs),
        username: null,
        identifier,
        displayName: `Candidate ${identifier.slice(-4)}`,
        role: 'candidate',
        passwordHash: null
      };
      await this.upsertUser(user, correlationId);
    }

    await this.recordAudit({
      eventType: 'OTP_VERIFIED',
      principalRef: user.id,
      role: user.role,
      outcome: 'ALLOWED',
      correlationId
    });

    return this.issueTokenPair(user);
  }

  async staffLogin(username: string, password: string, correlationId = 'staff-login') {
    const nowMs = this.options.clock.nowMs();
    const tracker = this.staffLoginAttempts.get(username) ?? {
      failuresMs: [],
      lockedUntilMs: null
    };

    if (tracker.lockedUntilMs !== null && nowMs < tracker.lockedUntilMs) {
      await this.recordAudit({
        eventType: 'LOGIN_LOCKED',
        principalRef: username,
        role: null,
        outcome: 'DENIED',
        correlationId
      });
      throw new HttpProblemError({
        status: 429,
        title: 'Account Locked',
        detail: 'Too many failed login attempts; retry after lockout window'
      });
    }

    const user = this.usersByUsername.get(username);
    if (!user?.passwordHash || !verifyPasswordArgon2id(password, user.passwordHash)) {
      const windowStart = nowMs - 10 * 60 * 1000;
      tracker.failuresMs = tracker.failuresMs.filter((t) => t >= windowStart);
      tracker.failuresMs.push(nowMs);
      if (tracker.failuresMs.length >= 5) {
        tracker.lockedUntilMs = nowMs + 15 * 60 * 1000;
      }
      this.staffLoginAttempts.set(username, tracker);

      await this.recordAudit({
        eventType: tracker.lockedUntilMs ? 'LOGIN_LOCKED' : 'LOGIN_FAILURE',
        principalRef: username,
        role: user?.role ?? null,
        outcome: 'DENIED',
        correlationId
      });

      if (tracker.lockedUntilMs !== null && nowMs < tracker.lockedUntilMs) {
        throw new HttpProblemError({
          status: 429,
          title: 'Account Locked',
          detail: 'Too many failed login attempts; locked for 15 minutes'
        });
      }

      throw new HttpProblemError({
        status: 401,
        title: 'Unauthorized',
        detail: 'Invalid credentials'
      });
    }

    this.staffLoginAttempts.delete(username);
    await this.recordAudit({
      eventType: 'LOGIN_SUCCESS',
      principalRef: user.id,
      role: user.role,
      outcome: 'ALLOWED',
      correlationId
    });
    return this.issueTokenPair(user);
  }

  private issueTokenPair(user: UserAccount, existingFamilyId?: string) {
    const nowMs = this.options.clock.nowMs();
    const key = this.getActiveKey();
    const ttlSeconds = 900; // 15 min access token
    const accessToken = signEd25519Jwt({
      sub: user.id,
      role: user.role,
      iss: this.options.jwtIssuer,
      aud: this.options.jwtAudience,
      ttlSeconds,
      kid: key.kid,
      privateKeyPem: key.privateKeyPem,
      clock: this.options.clock
    });

    const rawRefresh = randomBytes(32).toString('base64url');
    const tokenHash = sha256Hex(rawRefresh);
    const record: RefreshTokenRecord = {
      id: newUuidV7(nowMs),
      familyId: existingFamilyId ?? newUuidV7(nowMs),
      userId: user.id,
      tokenHash,
      usedAtMs: null,
      revokedAtMs: null,
      expiresAtMs: nowMs + 7 * 24 * 60 * 60 * 1000
    };
    this.refreshTokens.set(tokenHash, record);

    return {
      accessToken,
      refreshToken: rawRefresh,
      expiresInSeconds: ttlSeconds,
      user: {
        id: user.id,
        role: user.role,
        displayName: user.displayName
      }
    };
  }

  async refresh(rawRefreshToken: string, correlationId = 'token-refresh') {
    const nowMs = this.options.clock.nowMs();
    const tokenHash = sha256Hex(rawRefreshToken);
    const rec = this.refreshTokens.get(tokenHash);
    if (!rec) {
      throw new HttpProblemError({ status: 401, title: 'Unauthorized', detail: 'Invalid refresh token' });
    }
    if (rec.revokedAtMs !== null || nowMs > rec.expiresAtMs) {
      throw new HttpProblemError({
        status: 401,
        title: 'Unauthorized',
        detail: 'Refresh token revoked or expired'
      });
    }

    // Reuse detection: if already used, revoke entire token family immediately!
    if (rec.usedAtMs !== null) {
      for (const item of this.refreshTokens.values()) {
        if (item.familyId === rec.familyId) {
          item.revokedAtMs = nowMs;
        }
      }
      await this.recordAudit({
        eventType: 'REFRESH_REUSE_DETECTED',
        principalRef: rec.userId,
        role: null,
        outcome: 'REVOKED',
        correlationId
      });
      throw new HttpProblemError({
        status: 401,
        title: 'Unauthorized',
        detail: 'Refresh token reuse detected; session family revoked'
      });
    }

    rec.usedAtMs = nowMs;
    const user = this.usersById.get(rec.userId);
    if (!user) {
      throw new HttpProblemError({ status: 401, title: 'Unauthorized', detail: 'User not found' });
    }
    return this.issueTokenPair(user, rec.familyId);
  }

  /**
   * Revokes all refresh tokens for userId and writes revocation timestamp to redis-state (ID-10).
   */
  async logoutAll(userId: string, correlationId = 'logout-all'): Promise<{
    userId: string;
    revokedRefreshCount: number;
    revokedAfterSec: number;
  }> {
    const nowMs = this.options.clock.nowMs();
    const revokedAfterSec = Math.floor(nowMs / 1000);
    let revokedCount = 0;

    for (const item of this.refreshTokens.values()) {
      if (item.userId === userId && item.revokedAtMs === null) {
        item.revokedAtMs = nowMs;
        revokedCount += 1;
      }
    }

    this.revokedAfterSecByUser.set(userId, revokedAfterSec);
    if (this.options.redisState) {
      await this.options.redisState.set(
        `id:revoked_after:${userId}`,
        String(revokedAfterSec),
        'EX',
        960
      );
    }

    await this.recordAudit({
      eventType: 'LOGOUT_ALL',
      principalRef: userId,
      role: this.usersById.get(userId)?.role ?? null,
      outcome: 'REVOKED',
      correlationId
    });

    return { userId, revokedRefreshCount: revokedCount, revokedAfterSec };
  }

  async isAccessTokenRevoked(userId: string, iatSec: number): Promise<boolean> {
    let cutoff = this.revokedAfterSecByUser.get(userId);
    if (cutoff === undefined && this.options.redisState) {
      const raw = await this.options.redisState.get(`id:revoked_after:${userId}`);
      if (raw !== null) {
        cutoff = Number.parseInt(raw, 10);
      }
    }
    return cutoff !== undefined && iatSec <= cutoff;
  }

  private async recordAudit(params: {
    eventType: LoginAuditRecord['eventType'];
    principalRef: string;
    role: string | null;
    outcome: LoginAuditRecord['outcome'];
    correlationId: string;
  }): Promise<void> {
    const rec: LoginAuditRecord = {
      id: newUuidV7(this.options.clock.nowMs()),
      eventType: params.eventType,
      principalRef: params.principalRef,
      role: params.role,
      outcome: params.outcome,
      correlationId: params.correlationId,
      occurredAt: this.options.clock.nowIso()
    };
    this.loginAuditEvents.push(rec);

    if (this.options.pool) {
      await this.options.pool.query(
        `INSERT INTO login_audit_events (id, event_type, principal_ref, role, outcome, correlation_id, occurred_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7::timestamptz)`,
        [rec.id, rec.eventType, rec.principalRef, rec.role, rec.outcome, rec.correlationId, rec.occurredAt]
      );
    }
  }
}
