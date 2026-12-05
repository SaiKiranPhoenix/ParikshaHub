import { zodToJsonSchema } from 'zod-to-json-schema';

export * from './events.js';
export * from './dtos.js';

export function exportJsonSchema(
  schema: Parameters<typeof zodToJsonSchema>[0],
  name: string
) {
  return zodToJsonSchema(schema, { name, $refStrategy: 'none' });
}
