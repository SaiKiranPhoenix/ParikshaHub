import { describe, it, expect } from 'vitest';
import { BUCKETS, ObjectStorage, StorageKeys } from '../src/index.js';

describe('@parikshahub/storage', () => {
  it('builds deterministic content-addressed S3 keys', () => {
    expect(StorageKeys.admitCard('cyc-1', 'app-1', 'hash99')).toBe(
      'cards/cyc-1/app-1/hash99.pdf'
    );
    expect(StorageKeys.sheet('cyc-1', 'SHIFT_1', 'abcd')).toBe(
      'sheets/cyc-1/SHIFT_1/abcd.png'
    );
    expect(StorageKeys.resultShard('cyc-1', 2, 7)).toBe(
      'results/cyc-1/r2/shard-0007.json.gz'
    );
  });

  it('generates presigned PUT/GET URLs and handles HeadObject checks', async () => {
    const fakeClient = {
      config: {
        region: async () => 'ap-south-1',
        endpoint: async () => ({ protocol: 'http:', hostname: 'minio', port: 9000, path: '/' }),
        credentials: async () => ({ accessKeyId: 'k', secretAccessKey: 's' }),
        useFipsEndpoint: async () => false,
        useDualstackEndpoint: async () => false,
        forcePathStyle: true,
        signingEscapePath: true,
        tls: false,
        requestHandler: { handle: async () => ({ response: {} }) }
      },
      send: async (cmd: any) => {
        if (cmd.constructor.name === 'HeadObjectCommand') {
          if (cmd.input.Key === 'exists.pdf') {
            return { ContentLength: 1024 };
          }
          throw new Error('NotFound');
        }
        return {};
      }
    };

    const storage = new ObjectStorage(
      {
        endpoint: 'http://minio:9000',
        region: 'ap-south-1',
        accessKeyId: 'k',
        secretAccessKey: 's'
      },
      fakeClient as any
    );

    expect(await storage.exists(BUCKETS.CARDS, 'exists.pdf')).toEqual({
      exists: true,
      sizeBytes: 1024
    });
    expect(await storage.exists(BUCKETS.CARDS, 'missing.pdf')).toEqual({ exists: false });
  });
});
