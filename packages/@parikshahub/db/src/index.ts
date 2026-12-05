import fs from 'node:fs';
import path from 'node:path';
import { Pool, type PoolClient, type PoolConfig } from 'pg';
import { drizzle, type NodePgDatabase } from 'drizzle-orm/node-postgres';
import { sql } from 'drizzle-orm';
import {
  bigint,
  integer,
  jsonb,
  pgTable,
  primaryKey,
  text,
  timestamp,
  uuid
} from 'drizzle-orm/pg-core';

export { drizzle } from 'drizzle-orm/node-postgres';
export { sql } from 'drizzle-orm';

export const outboxEventsTable = pgTable('outbox_events', {
  seq: bigint('seq', { mode: 'number' }).generatedAlwaysAsIdentity().primaryKey(),
  id: uuid('id').notNull().unique(),
  type: text('type').notNull(),
  version: integer('version').notNull(),
  occurredAt: timestamp('occurred_at', { withTimezone: true, mode: 'string' }).notNull(),
  producer: text('producer').notNull(),
  aggregateId: text('aggregate_id').notNull(),
  aggregateVersion: integer('aggregate_version').notNull(),
  correlationId: text('correlation_id').notNull(),
  causationId: text('causation_id'),
  traceparent: text('traceparent'),
  payload: jsonb('payload').$type<Record<string, unknown>>().notNull(),
  publishedAt: timestamp('published_at', { withTimezone: true, mode: 'string' }),
  attempts: integer('attempts').notNull().default(0),
  nextAttemptAt: timestamp('next_attempt_at', { withTimezone: true, mode: 'string' }),
  lastError: text('last_error')
});

export const processedEventsTable = pgTable(
  'processed_events',
  {
    eventId: uuid('event_id').notNull(),
    consumer: text('consumer').notNull(),
    processedAt: timestamp('processed_at', { withTimezone: true, mode: 'string' }).notNull()
  },
  (table) => [primaryKey({ columns: [table.eventId, table.consumer] })]
);

export interface DbHandle<TSchema extends Record<string, unknown> = Record<string, never>> {
  pool: Pool;
  db: NodePgDatabase<TSchema>;
  ping: () => Promise<void>;
  close: () => Promise<void>;
}

export function createDbPool<TSchema extends Record<string, unknown> = Record<string, never>>(
  connectionString: string,
  options?: Omit<PoolConfig, 'connectionString'> & { schema?: TSchema }
): DbHandle<TSchema> {
  const { schema, ...poolOpts } = options ?? {};
  const pool = new Pool({
    connectionString,
    max: poolOpts.max ?? 20,
    idleTimeoutMillis: poolOpts.idleTimeoutMillis ?? 30_000,
    connectionTimeoutMillis: poolOpts.connectionTimeoutMillis ?? 5_000,
    ...poolOpts
  });
  const db = (schema ? drizzle(pool, { schema }) : drizzle(pool)) as NodePgDatabase<TSchema>;

  return {
    pool,
    db,
    ping: async () => {
      await pool.query('SELECT 1');
    },
    close: async () => {
      await pool.end();
    }
  };
}

export async function withTransaction<T>(
  pool: Pool,
  fn: (ctx: { client: PoolClient; db: NodePgDatabase }) => Promise<T>
): Promise<T> {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const txDb = drizzle(client);
    const result = await fn({ client, db: txDb });
    await client.query('COMMIT');
    return result;
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    client.release();
  }
}

export function hashLockKey(key: string): number {
  let hash = 2166136261;
  for (let i = 0; i < key.length; i++) {
    hash ^= key.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  // Signed 32-bit integer for pg_advisory_xact_lock
  return hash | 0;
}

export async function withAdvisoryLock<T>(
  txDb: NodePgDatabase,
  lockKey: string,
  fn: () => Promise<T>
): Promise<T> {
  const keyId = hashLockKey(lockKey);
  await txDb.execute(sql`SELECT pg_advisory_xact_lock(${keyId})`);
  return fn();
}

export class OptimisticConcurrencyError extends Error {
  constructor(entity: string, id: string, expectedVersion: number) {
    super(
      `Optimistic concurrency conflict on ${entity}(${id}) at expected version ${String(expectedVersion)}`
    );
    this.name = 'OptimisticConcurrencyError';
  }
}

export function chunkArray<T>(items: readonly T[], chunkSize: number): T[][] {
  if (chunkSize <= 0) {
    throw new Error(`chunkSize must be positive, got ${String(chunkSize)}`);
  }
  const chunks: T[][] = [];
  for (let i = 0; i < items.length; i += chunkSize) {
    chunks.push(items.slice(i, i + chunkSize));
  }
  return chunks;
}

export async function chunkedInsert<TRow>(
  items: readonly TRow[],
  chunkSize: number,
  insertBatch: (batch: TRow[]) => Promise<void>
): Promise<number> {
  const chunks = chunkArray(items, chunkSize);
  for (const chunk of chunks) {
    await insertBatch(chunk);
  }
  return items.length;
}

export async function runSqlMigrations(pool: Pool, migrationsDir: string): Promise<string[]> {
  if (!fs.existsSync(migrationsDir)) {
    return [];
  }
  const files = fs
    .readdirSync(migrationsDir)
    .filter((f) => f.endsWith('.sql'))
    .sort();

  await pool.query(`
    CREATE TABLE IF NOT EXISTS schema_migrations (
      filename TEXT PRIMARY KEY,
      applied_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )
  `);

  const applied: string[] = [];
  for (const file of files) {
    const res = await pool.query<{ filename: string }>(
      'SELECT filename FROM schema_migrations WHERE filename = $1',
      [file]
    );
    if (res.rowCount && res.rowCount > 0) continue;

    const sqlText = fs.readFileSync(path.join(migrationsDir, file), 'utf8');
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      await client.query(sqlText);
      await client.query('INSERT INTO schema_migrations (filename) VALUES ($1)', [file]);
      await client.query('COMMIT');
      applied.push(file);
    } catch (err) {
      await client.query('ROLLBACK');
      throw err;
    } finally {
      client.release();
    }
  }
  return applied;
}
