import type { NextFunction, Request, RequestHandler, Response } from 'express';
import type { Clock } from '@parikshahub/clock';
import { RoleSchema, type Role } from '@parikshahub/contracts';
import {
  findJwkByKid,
  jwkToPublicKeyPem,
  signEd25519,
  verifyEd25519,
  type Jwks
} from '@parikshahub/crypto';
import { HttpProblemError } from '@parikshahub/http';

export interface AuthPrincipal {
  sub: string;
  role: Role;
  scopes: string[];
  jti?: string;
  iss: string;
  aud: string;
  iat: number;
  exp: number;
}

declare global {
  // eslint-disable-next-line @typescript-eslint/no-namespace
  namespace Express {
    interface Request {
      principal?: AuthPrincipal;
    }
  }
}

export interface SignJwtOptions {
  sub: string;
  role: Role;
  scopes?: string[];
  jti?: string;
  iss: string;
  aud: string;
  ttlSeconds: number;
  kid: string;
  privateKeyPem: string;
  clock: Clock;
}

export function signEd25519Jwt(opts: SignJwtOptions): string {
  const nowSec = Math.floor(opts.clock.nowMs() / 1000);
  const header = { alg: 'EdDSA', typ: 'JWT', kid: opts.kid };
  const payload: AuthPrincipal = {
    sub: opts.sub,
    role: opts.role,
    scopes: opts.scopes ?? [],
    ...(opts.jti ? { jti: opts.jti } : {}),
    iss: opts.iss,
    aud: opts.aud,
    iat: nowSec,
    exp: nowSec + opts.ttlSeconds
  };
  const h = Buffer.from(JSON.stringify(header), 'utf8').toString('base64url');
  const p = Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url');
  const signingInput = `${h}.${p}`;
  const sig = signEd25519(signingInput, opts.privateKeyPem);
  return `${signingInput}.${sig}`;
}

export interface VerifyJwtOptions {
  jwks: Jwks;
  iss?: string;
  aud?: string;
  clock: Clock;
  clockSkewSeconds?: number;
}

export function verifyEd25519Jwt(token: string, opts: VerifyJwtOptions): AuthPrincipal {
  const parts = token.split('.');
  if (parts.length !== 3 || !parts[0] || !parts[1] || !parts[2]) {
    throw new HttpProblemError({ status: 401, title: 'Unauthorized', detail: 'Malformed JWT' });
  }
  const [hB64, pB64, sigB64] = parts;

  let header: { alg?: string; kid?: string };
  let claims: Record<string, unknown>;
  try {
    header = JSON.parse(Buffer.from(hB64, 'base64url').toString('utf8')) as {
      alg?: string;
      kid?: string;
    };
    claims = JSON.parse(Buffer.from(pB64, 'base64url').toString('utf8')) as Record<
      string,
      unknown
    >;
  } catch {
    throw new HttpProblemError({ status: 401, title: 'Unauthorized', detail: 'Invalid JWT encoding' });
  }

  if (header.alg !== 'EdDSA' || !header.kid) {
    throw new HttpProblemError({ status: 401, title: 'Unauthorized', detail: 'Unsupported JWT alg/kid' });
  }

  const jwk = findJwkByKid(opts.jwks, header.kid);
  if (!jwk) {
    throw new HttpProblemError({ status: 401, title: 'Unauthorized', detail: 'Unknown signing key' });
  }

  const pem = jwkToPublicKeyPem(jwk);
  const valid = verifyEd25519(`${hB64}.${pB64}`, sigB64, pem);
  if (!valid) {
    throw new HttpProblemError({ status: 401, title: 'Unauthorized', detail: 'Invalid signature' });
  }

  const nowSec = Math.floor(opts.clock.nowMs() / 1000);
  const skew = opts.clockSkewSeconds ?? 30;

  if (typeof claims.exp !== 'number' || nowSec - skew >= claims.exp) {
    throw new HttpProblemError({ status: 401, title: 'Unauthorized', detail: 'Token expired' });
  }
  if (opts.iss && claims.iss !== opts.iss) {
    throw new HttpProblemError({ status: 401, title: 'Unauthorized', detail: 'Invalid issuer' });
  }
  if (opts.aud && claims.aud !== opts.aud) {
    throw new HttpProblemError({ status: 401, title: 'Unauthorized', detail: 'Invalid audience' });
  }

  const roleParsed = RoleSchema.safeParse(claims.role);
  if (!roleParsed.success || typeof claims.sub !== 'string') {
    throw new HttpProblemError({ status: 401, title: 'Unauthorized', detail: 'Invalid JWT claims' });
  }

  return {
    sub: claims.sub,
    role: roleParsed.data,
    scopes: Array.isArray(claims.scopes)
      ? claims.scopes.filter((s): s is string => typeof s === 'string')
      : [],
    jti: typeof claims.jti === 'string' ? claims.jti : undefined,
    iss: typeof claims.iss === 'string' ? claims.iss : '',
    aud: typeof claims.aud === 'string' ? claims.aud : '',
    iat: typeof claims.iat === 'number' ? claims.iat : 0,
    exp: claims.exp
  };
}

export function requireAuth(getVerifyOpts: () => Promise<VerifyJwtOptions> | VerifyJwtOptions): RequestHandler {
  return async (req: Request, _res: Response, next: NextFunction) => {
    const authHeader = req.header('authorization');
    if (!authHeader?.startsWith('Bearer ')) {
      next(new HttpProblemError({ status: 401, title: 'Unauthorized', detail: 'Missing Bearer token' }));
      return;
    }
    const token = authHeader.slice('Bearer '.length).trim();
    const opts = await getVerifyOpts();
    req.principal = verifyEd25519Jwt(token, opts);
    next();
  };
}

export function requireRole(...allowedRoles: Role[]): RequestHandler {
  const allowed = new Set<Role>(allowedRoles);
  return (req: Request, _res: Response, next: NextFunction) => {
    const principal = req.principal;
    if (!principal) {
      next(new HttpProblemError({ status: 401, title: 'Unauthorized', detail: 'Authentication required' }));
      return;
    }
    if (!allowed.has(principal.role)) {
      next(new HttpProblemError({ status: 403, title: 'Forbidden', detail: 'Insufficient role' }));
      return;
    }
    next();
  };
}

export function assertOwnership(
  principal: AuthPrincipal | undefined,
  ownerId: string,
  privilegedRoles: readonly Role[] = ['admin', 'sysops', 'helpdesk']
): void {
  if (!principal) {
    throw new HttpProblemError({ status: 401, title: 'Unauthorized' });
  }
  if (principal.sub === ownerId) return;
  if (privilegedRoles.includes(principal.role)) return;
  throw new HttpProblemError({
    status: 403,
    title: 'Forbidden',
    detail: 'Cannot access another candidate resource'
  });
}
