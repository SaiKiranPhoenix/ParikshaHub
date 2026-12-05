import type { NextFunction, Request, RequestHandler, Response } from 'express';
import type { Clock } from '@parikshahub/clock';
import { sha256Hex } from '@parikshahub/crypto';
import { HttpProblemError } from '@parikshahub/http';

export interface StoredIdempotencyRecord {
  key: string;
  requestHash: string;
  state: 'IN_PROGRESS' | 'COMPLETED';
  statusCode?: number;
  body?: unknown;
  expiresAtMs: number;
}

export interface IdempotencyStore {
  acquire(
    key: string,
    requestHash: string,
    nowMs: number,
    ttlMs: number
  ): Promise<
    | { outcome: 'ACQUIRED' }
    | { outcome: 'IN_PROGRESS' }
    | { outcome: 'MISMATCH' }
    | { outcome: 'REPLAY'; statusCode: number; body: unknown }
  >;
  complete(key: string, statusCode: number, body: unknown, expiresAtMs: number): Promise<void>;
  release(key: string): Promise<void>;
}

export class InMemoryIdempotencyStore implements IdempotencyStore {
  private readonly records = new Map<string, StoredIdempotencyRecord>();

  acquire(key: string, requestHash: string, nowMs: number, ttlMs: number) {
    const existing = this.records.get(key);
    if (existing && existing.expiresAtMs > nowMs) {
      if (existing.requestHash !== requestHash) {
        return Promise.resolve({ outcome: 'MISMATCH' as const });
      }
      if (existing.state === 'IN_PROGRESS') {
        return Promise.resolve({ outcome: 'IN_PROGRESS' as const });
      }
      return Promise.resolve({
        outcome: 'REPLAY' as const,
        statusCode: existing.statusCode ?? 200,
        body: existing.body
      });
    }

    this.records.set(key, {
      key,
      requestHash,
      state: 'IN_PROGRESS',
      expiresAtMs: nowMs + ttlMs
    });
    return Promise.resolve({ outcome: 'ACQUIRED' as const });
  }

  complete(key: string, statusCode: number, body: unknown, expiresAtMs: number) {
    const existing = this.records.get(key);
    if (!existing) return Promise.resolve();
    this.records.set(key, {
      ...existing,
      state: 'COMPLETED',
      statusCode,
      body,
      expiresAtMs
    });
    return Promise.resolve();
  }

  release(key: string) {
    this.records.delete(key);
    return Promise.resolve();
  }
}

export interface IdempotencyMiddlewareOptions {
  store: IdempotencyStore;
  clock: Clock;
  ttlMs?: number;
  required?: boolean;
  scopeKey?: (req: Request) => string;
}

export function computeRequestHash(method: string, path: string, body: unknown): string {
  const canonical = JSON.stringify({ method, path, body: body ?? null });
  return sha256Hex(canonical);
}

export function idempotencyMiddleware(options: IdempotencyMiddlewareOptions): RequestHandler {
  const ttlMs = options.ttlMs ?? 24 * 60 * 60 * 1000;

  return async (req: Request, res: Response, next: NextFunction) => {
    const rawKey = req.header('idempotency-key')?.trim();
    if (!rawKey) {
      if (options.required) {
        next(
          new HttpProblemError({
            status: 400,
            title: 'Missing Idempotency-Key',
            detail: 'Idempotency-Key header is required for this operation'
          })
        );
        return;
      }
      next();
      return;
    }

    const scope = options.scopeKey ? options.scopeKey(req) : `${req.method}:${req.path}`;
    const scopedKey = `${scope}:${rawKey}`;
    const requestHash = computeRequestHash(req.method, req.path, req.body);
    const nowMs = options.clock.nowMs();

    const acquired = await options.store.acquire(scopedKey, requestHash, nowMs, ttlMs);
    if (acquired.outcome === 'MISMATCH') {
      next(
        new HttpProblemError({
          status: 422,
          title: 'Idempotency Key Conflict',
          detail: 'Idempotency-Key was previously used with a different request payload'
        })
      );
      return;
    }
    if (acquired.outcome === 'IN_PROGRESS') {
      res.setHeader('Retry-After', '1');
      next(
        new HttpProblemError({
          status: 409,
          title: 'Request In Progress',
          detail: 'An identical request with this Idempotency-Key is currently executing'
        })
      );
      return;
    }
    if (acquired.outcome === 'REPLAY') {
      res.setHeader('x-idempotent-replay', 'true');
      res.status(acquired.statusCode).json(acquired.body);
      return;
    }

    const originalJson = res.json.bind(res);
    let capturedBody: unknown;
    let bodyCaptured = false;

    res.json = ((body: unknown) => {
      capturedBody = body;
      bodyCaptured = true;
      return originalJson(body);
    }) as Response['json'];

    res.on('finish', () => {
      if (res.statusCode >= 500) {
        void options.store.release(scopedKey);
      } else if (bodyCaptured) {
        void options.store.complete(
          scopedKey,
          res.statusCode,
          capturedBody,
          options.clock.nowMs() + ttlMs
        );
      } else {
        void options.store.complete(scopedKey, res.statusCode, null, options.clock.nowMs() + ttlMs);
      }
    });

    next();
  };
}
