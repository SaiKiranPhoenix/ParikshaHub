import { argon2Sync, randomBytes, randomInt, timingSafeEqual } from 'node:crypto';
import type { Pool } from 'pg';
import { signEd25519Jwt } from '@parikshahub/authz';
import type { Clock } from '@parikshahub/clock';
import type { Role } from '@parikshahub/contracts';
import {
  buildJwks,
  generateEd25519KeyPair,
  sha256Hex,
  type Ed25519KeyPair,
  type Jwks
} from '@parikshahub/crypto';
import { HttpProblemError } from '@parikshahub/http';
import { newUuidV7 } from '@parikshahub/ids';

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
  private readonly keys: Ed25519KeyPair[] = [];

  constructor(
    private readonly options: {
      clock: Clock;
      jwtIssuer: string;
      jwtAudience: string;
      otpDevEcho: boolean;
      pool?: Pool;
    }
  ) {
    const initialKid = `kid-${newUuidV7(options.clock.nowMs()).slice(0, 8)}`;
    this.keys.push(generateEd25519KeyPair(initialKid));
  }

  getClock(): Clock {
    return this.options.clock;
  }

  getJwks(): Jwks {
    return buildJwks(this.keys.map((k) => ({ kid: k.kid, publicKeyPem: k.publicKeyPem })));
  }

  getActiveKey(): Ed25519KeyPair {
    const active = this.keys[this.keys.length - 1];
    if (!active) throw new Error('No signing key available');
    return active;
  }

  rotateSigningKey(): string {
    const newKid = `kid-${newUuidV7(this.options.clock.nowMs()).slice(0, 13)}`;
    this.keys.push(generateEd25519KeyPair(newKid));
    if (this.keys.length > 3) {
      this.keys.shift();
    }
    return newKid;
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
        await this.upsertUser(user);
      } else {
        const user: UserAccount = {
          id: userId,
          username: demo.identifierOrUsername,
          identifier: null,
          displayName: `Demo ${demo.role}`,
          role: demo.role,
          passwordHash: hashPasswordArgon2id(demo.passwordOrHint)
        };
        await this.upsertUser(user);
      }
    }
  }

  async upsertUser(user: UserAccount): Promise<void> {
    if (user.username && this.usersByUsername.has(user.username)) return;
    if (user.identifier && this.usersByIdentifier.has(user.identifier)) return;

    this.usersById.set(user.id, user);
    if (user.username) this.usersByUsername.set(user.username, user);
    if (user.identifier) this.usersByIdentifier.set(user.identifier, user);

    if (this.options.pool) {
      const client = await this.options.pool.connect();
      try {
        await client.query('BEGIN');
        await client.query(
          `INSERT INTO users (id, username, identifier, display_name, password_hash, created_at)
           VALUES ($1, $2, $3, $4, $5, $6::timestamptz)
           ON CONFLICT DO NOTHING`,
          [
            user.id,
            user.username,
            user.identifier,
            user.displayName,
            user.passwordHash,
            this.options.clock.nowIso()
          ]
        );
        await client.query(
          `INSERT INTO role_assignments (id, user_id, role, assigned_at)
           VALUES ($1, $2, $3, $4::timestamptz)
           ON CONFLICT DO NOTHING`,
          [newUuidV7(this.options.clock.nowMs()), user.id, user.role, this.options.clock.nowIso()]
        );
        await client.query('COMMIT');
      } catch (err) {
        await client.query('ROLLBACK');
        throw err;
      } finally {
        client.release();
      }
    }
  }

  requestOtp(identifier: string): { sent: true; expiresInSeconds: number } {
    const nowMs = this.options.clock.nowMs();
    const existing = this.otpChallenges.get(identifier);
    if (existing?.lockedUntilMs && nowMs < existing.lockedUntilMs) {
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

    return { sent: true, expiresInSeconds: 300 };
  }

  getDevInbox(identifier: string) {
    if (!this.options.otpDevEcho) {
      throw new HttpProblemError({ status: 404, title: 'Not Found' });
    }
    return this.devOtpInbox.get(identifier) ?? [];
  }

  async verifyOtp(identifier: string, otp: string) {
    const nowMs = this.options.clock.nowMs();
    const challenge = this.otpChallenges.get(identifier);
    if (!challenge) {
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
      await this.upsertUser(user);
    }

    return this.issueTokenPair(user);
  }

  staffLogin(username: string, password: string) {
    const user = this.usersByUsername.get(username);
    if (!user?.passwordHash || !verifyPasswordArgon2id(password, user.passwordHash)) {
      throw new HttpProblemError({
        status: 401,
        title: 'Unauthorized',
        detail: 'Invalid credentials'
      });
    }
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

  refresh(rawRefreshToken: string) {
    const nowMs = this.options.clock.nowMs();
    const tokenHash = sha256Hex(rawRefreshToken);
    const rec = this.refreshTokens.get(tokenHash);
    if (!rec) {
      throw new HttpProblemError({ status: 401, title: 'Unauthorized', detail: 'Invalid refresh token' });
    }
    if (rec.revokedAtMs !== null || nowMs > rec.expiresAtMs) {
      throw new HttpProblemError({ status: 401, title: 'Unauthorized', detail: 'Refresh token revoked or expired' });
    }

    // Reuse detection: if already used, revoke entire token family immediately!
    if (rec.usedAtMs !== null) {
      for (const item of this.refreshTokens.values()) {
        if (item.familyId === rec.familyId) {
          item.revokedAtMs = nowMs;
        }
      }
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
}
