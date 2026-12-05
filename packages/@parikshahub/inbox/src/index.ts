import type { PoolClient } from 'pg';
import type { Clock } from '@parikshahub/clock';

export interface InboxConsumeResult<T> {
  processed: boolean;
  duplicate: boolean;
  result?: T;
}

/**
 * Inserts (event_id, consumer) into processed_events inside the caller's DB transaction.
 * If the row already exists, the handler is skipped cleanly (effectively-once consumer).
 */
export async function consumeIdempotently<T>(
  client: Pick<PoolClient, 'query'>,
  params: {
    eventId: string;
    consumer: string;
    clock: Clock;
  },
  handler: () => Promise<T>
): Promise<InboxConsumeResult<T>> {
  const res = await client.query<{ event_id: string }>(
    `INSERT INTO processed_events (event_id, consumer, processed_at)
     VALUES ($1, $2, $3::timestamptz)
     ON CONFLICT (event_id, consumer) DO NOTHING
     RETURNING event_id`,
    [params.eventId, params.consumer, params.clock.nowIso()]
  );

  if (!res.rowCount || res.rowCount === 0) {
    return { processed: false, duplicate: true };
  }

  const result = await handler();
  return { processed: true, duplicate: false, result };
}
