import {
  AbortMultipartUploadCommand,
  CompleteMultipartUploadCommand,
  CreateMultipartUploadCommand,
  GetObjectCommand,
  HeadObjectCommand,
  PutObjectCommand,
  S3Client,
  UploadPartCommand,
  type CompletedPart
} from '@aws-sdk/client-s3';
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';

export const BUCKETS = {
  SHEETS: 'sheets',
  CARDS: 'cards',
  PHOTOS: 'photos',
  EXPORTS: 'exports',
  RESULTS: 'results'
} as const;

export const StorageKeys = {
  admitCard: (examCycleId: string, applicantId: string, inputsHash: string) =>
    `cards/${examCycleId}/${applicantId}/${inputsHash}.pdf`,
  photo: (examCycleId: string, applicantId: string, sha256: string) =>
    `photos/${examCycleId}/${applicantId}/${sha256}.jpg`,
  applicationDocument: (examCycleId: string, applicantId: string, kind: string, sha256: string) =>
    `docs/${examCycleId}/${applicantId}/${kind.toLowerCase()}/${sha256}`,
  sheet: (examCycleId: string, shiftId: string, sha256: string) =>
    `sheets/${examCycleId}/${shiftId}/${sha256}.png`,
  resultShard: (examCycleId: string, revisionNumber: number, shardIndex: number) =>
    `results/${examCycleId}/r${String(revisionNumber)}/shard-${String(shardIndex).padStart(4, '0')}.json.gz`,
  exportFile: (examCycleId: string, filename: string) =>
    `exports/${examCycleId}/${filename}`
};

export interface StorageConfig {
  endpoint: string;
  region: string;
  accessKeyId: string;
  secretAccessKey: string;
  forcePathStyle?: boolean;
}

export class ObjectStorage {
  public readonly client: S3Client;

  constructor(config: StorageConfig, clientOverride?: S3Client) {
    this.client =
      clientOverride ??
      new S3Client({
        endpoint: config.endpoint,
        region: config.region,
        forcePathStyle: config.forcePathStyle ?? true,
        credentials: {
          accessKeyId: config.accessKeyId,
          secretAccessKey: config.secretAccessKey
        }
      });
  }

  async putBuffer(
    bucket: string,
    key: string,
    body: Buffer,
    contentType = 'application/octet-stream',
    options?: { metadata?: Record<string, string> }
  ): Promise<void> {
    await this.client.send(
      new PutObjectCommand({
        Bucket: bucket,
        Key: key,
        Body: body,
        ContentType: contentType,
        ...(options?.metadata ? { Metadata: options.metadata } : {})
      })
    );
  }

  async getBuffer(bucket: string, key: string): Promise<Buffer> {
    const res = await this.client.send(
      new GetObjectCommand({
        Bucket: bucket,
        Key: key
      })
    );
    if (!res.Body) {
      throw new Error(`Empty S3 body for ${bucket}/${key}`);
    }
    const bytes = await res.Body.transformToByteArray();
    return Buffer.from(bytes);
  }

  async exists(bucket: string, key: string): Promise<{ exists: boolean; sizeBytes?: number }> {
    try {
      const res = await this.client.send(
        new HeadObjectCommand({
          Bucket: bucket,
          Key: key
        })
      );
      return { exists: true, sizeBytes: res.ContentLength };
    } catch {
      return { exists: false };
    }
  }

  async getPresignedPutUrl(
    bucket: string,
    key: string,
    contentType: string,
    expiresInSeconds = 300
  ): Promise<string> {
    return getSignedUrl(
      this.client,
      new PutObjectCommand({
        Bucket: bucket,
        Key: key,
        ContentType: contentType
      }),
      { expiresIn: expiresInSeconds }
    );
  }

  async getPresignedGetUrl(
    bucket: string,
    key: string,
    expiresInSeconds = 120
  ): Promise<string> {
    return getSignedUrl(
      this.client,
      new GetObjectCommand({
        Bucket: bucket,
        Key: key
      }),
      { expiresIn: expiresInSeconds }
    );
  }

  async createMultipart(bucket: string, key: string, contentType: string): Promise<string> {
    const res = await this.client.send(
      new CreateMultipartUploadCommand({
        Bucket: bucket,
        Key: key,
        ContentType: contentType
      })
    );
    if (!res.UploadId) {
      throw new Error(`Failed to create multipart upload for ${bucket}/${key}`);
    }
    return res.UploadId;
  }

  async uploadPart(
    bucket: string,
    key: string,
    uploadId: string,
    partNumber: number,
    body: Buffer
  ): Promise<CompletedPart> {
    const res = await this.client.send(
      new UploadPartCommand({
        Bucket: bucket,
        Key: key,
        UploadId: uploadId,
        PartNumber: partNumber,
        Body: body
      })
    );
    return { PartNumber: partNumber, ETag: res.ETag };
  }

  async completeMultipart(
    bucket: string,
    key: string,
    uploadId: string,
    parts: CompletedPart[]
  ): Promise<void> {
    await this.client.send(
      new CompleteMultipartUploadCommand({
        Bucket: bucket,
        Key: key,
        UploadId: uploadId,
        MultipartUpload: { Parts: parts }
      })
    );
  }

  async abortMultipart(bucket: string, key: string, uploadId: string): Promise<void> {
    await this.client.send(
      new AbortMultipartUploadCommand({
        Bucket: bucket,
        Key: key,
        UploadId: uploadId
      })
    );
  }
}
