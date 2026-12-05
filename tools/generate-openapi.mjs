#!/usr/bin/env node
/**
 * Generates docs/openapi.yaml from Zod contracts in @parikshahub/contracts (DOC-04).
 * Outputs clean OpenAPI 3.1.0 YAML with paths, security schemes, examples, and schemas.
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  AuthTokenResponseDto,
  CancelCentreDto,
  ClockAdvanceDto,
  ClockSetDto,
  CreateApplicationDto,
  CreateBatchManifestDto,
  CreateFeePaymentDto,
  CreateObjectionPaymentDto,
  ExamConfigWindowDto,
  ProblemDetailsDto,
  PublicResultLookupDto,
  RefreshTokenDto,
  RequestOtpDto,
  SeedTriggerDto,
  StaffLoginDto,
  TriggerAllocationDto,
  VerifyOtpDto,
  exportJsonSchema
} from '../packages/@parikshahub/contracts/dist/index.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');

function toYaml(value, indent = 0) {
  const pad = '  '.repeat(indent);
  if (value === null) return 'null';
  if (typeof value === 'boolean' || typeof value === 'number') return String(value);
  if (typeof value === 'string') {
    if (
      value === '' ||
      /[:\-#{}[\],&*!|>'"%@`]/.test(value) ||
      /^(true|false|null|\d+)$/i.test(value) ||
      value.includes('\n')
    ) {
      return JSON.stringify(value);
    }
    return value;
  }
  if (Array.isArray(value)) {
    if (value.length === 0) return '[]';
    return value
      .map((item) => {
        if (item !== null && typeof item === 'object') {
          const inner = toYaml(item, indent + 1).trimStart();
          return `${pad}- ${inner}`;
        }
        return `${pad}- ${toYaml(item, 0)}`;
      })
      .join('\n');
  }
  const entries = Object.entries(value).filter(([, v]) => v !== undefined);
  if (entries.length === 0) return '{}';
  return entries
    .map(([k, v]) => {
      const keyStr = /^[A-Za-z0-9_.-]+$/.test(k) ? k : JSON.stringify(k);
      if (v !== null && typeof v === 'object' && (!Array.isArray(v) || v.length > 0)) {
        if (Array.isArray(v)) {
          return `${pad}${keyStr}:\n${toYaml(v, indent + 1)}`;
        }
        const keys = Object.keys(v).filter((sub) => v[sub] !== undefined);
        if (keys.length === 0) return `${pad}${keyStr}: {}`;
        return `${pad}${keyStr}:\n${toYaml(v, indent + 1)}`;
      }
      return `${pad}${keyStr}: ${toYaml(v, 0)}`;
    })
    .join('\n');
}

function schemaFromZod(zodSchema, name) {
  const exported = exportJsonSchema(zodSchema, name);
  const raw = exported?.definitions?.[name] ?? exported;
  if (raw && typeof raw === 'object' && '$schema' in raw) {
    const clone = { ...raw };
    delete clone.$schema;
    return clone;
  }
  return raw;
}

const spec = {
  openapi: '3.1.0',
  info: {
    title: 'ParikshaHub Gateway API',
    version: '1.0.0',
    description:
      'Public, candidate, scanning-hub, department, and staff APIs for the Saptagiri State Recruitment Board platform. Schemas are generated directly from @parikshahub/contracts.'
  },
  servers: [{ url: 'http://localhost', description: 'Local Compose Caddy Edge' }, { url: 'http://localhost:3000', description: 'Gateway Direct' }],
  components: {
    securitySchemes: {
      bearerAuth: { type: 'http', scheme: 'bearer', bearerFormat: 'JWT (Ed25519)' },
      hubAuth: { type: 'apiKey', in: 'header', name: 'x-hub-token' },
      deptAuth: { type: 'apiKey', in: 'header', name: 'x-dept-api-key' }
    },
    schemas: {
      ProblemDetails: schemaFromZod(ProblemDetailsDto, 'ProblemDetailsDto'),
      RequestOtpDto: schemaFromZod(RequestOtpDto, 'RequestOtpDto'),
      VerifyOtpDto: schemaFromZod(VerifyOtpDto, 'VerifyOtpDto'),
      StaffLoginDto: schemaFromZod(StaffLoginDto, 'StaffLoginDto'),
      RefreshTokenDto: schemaFromZod(RefreshTokenDto, 'RefreshTokenDto'),
      AuthTokenResponseDto: schemaFromZod(AuthTokenResponseDto, 'AuthTokenResponseDto'),
      CreateApplicationDto: schemaFromZod(CreateApplicationDto, 'CreateApplicationDto'),
      CreateFeePaymentDto: schemaFromZod(CreateFeePaymentDto, 'CreateFeePaymentDto'),
      CreateObjectionPaymentDto: schemaFromZod(CreateObjectionPaymentDto, 'CreateObjectionPaymentDto'),
      TriggerAllocationDto: schemaFromZod(TriggerAllocationDto, 'TriggerAllocationDto'),
      CancelCentreDto: schemaFromZod(CancelCentreDto, 'CancelCentreDto'),
      CreateBatchManifestDto: schemaFromZod(CreateBatchManifestDto, 'CreateBatchManifestDto'),
      PublicResultLookupDto: schemaFromZod(PublicResultLookupDto, 'PublicResultLookupDto'),
      ClockSetDto: schemaFromZod(ClockSetDto, 'ClockSetDto'),
      ClockAdvanceDto: schemaFromZod(ClockAdvanceDto, 'ClockAdvanceDto'),
      SeedTriggerDto: schemaFromZod(SeedTriggerDto, 'SeedTriggerDto'),
      ExamConfigWindowDto: schemaFromZod(ExamConfigWindowDto, 'ExamConfigWindowDto')
    }
  },
  paths: {
    '/api/public/clock': {
      get: {
        summary: 'Read authoritative Virtual/System clock snapshot',
        responses: { 200: { description: 'Current clock state (epochMs, nowIso, frozen)' } }
      }
    },
    '/api/public/auth/otp/request': {
      post: {
        summary: 'Request candidate OTP login challenge',
        requestBody: { required: true, content: { 'application/json': { schema: { $ref: '#/components/schemas/RequestOtpDto' }, example: { identifier: '9000000001', channel: 'MOBILE' } } } },
        responses: { 200: { description: 'Challenge dispatched (dev inbox populated when OTP_DEV_ECHO=true)' } }
      }
    },
    '/api/public/auth/otp/verify': {
      post: {
        summary: 'Verify candidate OTP and mint Ed25519 JWT + refresh token',
        requestBody: { required: true, content: { 'application/json': { schema: { $ref: '#/components/schemas/VerifyOtpDto' }, example: { identifier: '9000000001', otp: '123456' } } } },
        responses: { 200: { description: 'Issued tokens', content: { 'application/json': { schema: { $ref: '#/components/schemas/AuthTokenResponseDto' } } } } }
      }
    },
    '/api/public/auth/staff/login': {
      post: {
        summary: 'Authenticate staff or hub operator via Argon2id credentials',
        requestBody: { required: true, content: { 'application/json': { schema: { $ref: '#/components/schemas/StaffLoginDto' } } } },
        responses: { 200: { description: 'Issued tokens', content: { 'application/json': { schema: { $ref: '#/components/schemas/AuthTokenResponseDto' } } } } }
      }
    },
    '/api/public/auth/refresh': {
      post: {
        summary: 'Rotate refresh token (reuse revokes entire family)',
        requestBody: { required: true, content: { 'application/json': { schema: { $ref: '#/components/schemas/RefreshTokenDto' } } } },
        responses: { 200: { description: 'Fresh token pair' }, 401: { description: 'Reuse or expired token' } }
      }
    },
    '/api/candidate/applications': {
      post: {
        summary: 'Create or fetch draft candidate application',
        security: [{ bearerAuth: [] }],
        requestBody: { required: true, content: { 'application/json': { schema: { $ref: '#/components/schemas/CreateApplicationDto' } } } },
        responses: { 201: { description: 'Draft application created' }, 400: { description: 'Validation error', content: { 'application/problem+json': { schema: { $ref: '#/components/schemas/ProblemDetails' } } } } }
      }
    },
    '/api/candidate/applications/{id}/submit': {
      post: {
        summary: 'Submit candidate application (mints check-digit Roll No)',
        security: [{ bearerAuth: [] }],
        parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string', format: 'uuid' } }],
        responses: { 200: { description: 'Application submitted' } }
      }
    },
    '/api/candidate/payments/fee': {
      post: {
        summary: 'Initiate ₹500 exam fee payment (idempotent; single active non-terminal attempt per applicant)',
        security: [{ bearerAuth: [] }],
        parameters: [{ name: 'Idempotency-Key', in: 'header', required: true, schema: { type: 'string' } }],
        requestBody: { required: true, content: { 'application/json': { schema: { $ref: '#/components/schemas/CreateFeePaymentDto' } } } },
        responses: { 201: { description: 'Attempt created/settled' }, 202: { description: 'Pending gateway reconciliation after timeout' } }
      }
    },
    '/api/candidate/admitcards/me': {
      get: {
        summary: 'Fetch candidate admit card status, queue ETA, and pre-rendered artifact info',
        security: [{ bearerAuth: [] }],
        responses: { 200: { description: 'Admit card status' } }
      }
    },
    '/api/hub/scanning/batches': {
      post: {
        summary: 'Register hub OMR sheet manifest for resumable HEAD/PATCH upload',
        security: [{ hubAuth: [] }],
        requestBody: { required: true, content: { 'application/json': { schema: { $ref: '#/components/schemas/CreateBatchManifestDto' } } } },
        responses: { 201: { description: 'Batch registered (or deduplicated)' } }
      }
    },
    '/api/public/results/lookup': {
      post: {
        summary: 'Public embargo-gated result lookup by Roll No + DOB (constant-time parity for 404)',
        requestBody: { required: true, content: { 'application/json': { schema: { $ref: '#/components/schemas/PublicResultLookupDto' }, example: { rollNo: 'SSRB26000017', dob: '1998-06-15' } } } },
        responses: { 200: { description: 'Published candidate result or embargo countdown' }, 404: { description: 'No matching record' } }
      }
    },
    '/api/public/verify/{token}': {
      get: {
        summary: 'Verify admit card or selection Ed25519 QR token against live invalidation status',
        parameters: [{ name: 'token', in: 'path', required: true, schema: { type: 'string' } }],
        responses: { 200: { description: 'Verification verdict (valid: true/false)' } }
      }
    },
    '/api/dept/deliveries': {
      get: {
        summary: 'Department catch-up list and monotonic sequence history',
        security: [{ deptAuth: [] }],
        responses: { 200: { description: 'Ordered selection/revision deliveries for department' } }
      }
    },
    '/api/staff/allocation/run': {
      post: {
        summary: 'Execute deterministic seat allocation across districts and accessibility tiers',
        security: [{ bearerAuth: [] }],
        requestBody: { required: true, content: { 'application/json': { schema: { $ref: '#/components/schemas/TriggerAllocationDto' } } } },
        responses: { 200: { description: 'Allocation run summary and output_fingerprint' } }
      }
    },
    '/api/staff/control/clock/advance': {
      post: {
        summary: 'Advance shared VirtualClock by deltaMs (non-production only)',
        security: [{ bearerAuth: [] }],
        requestBody: { required: true, content: { 'application/json': { schema: { $ref: '#/components/schemas/ClockAdvanceDto' } } } },
        responses: { 200: { description: 'Updated clock snapshot' } }
      }
    }
  }
};

const outPath = path.join(ROOT, 'docs', 'openapi.yaml');
const header = '# AUTO-GENERATED FROM @parikshahub/contracts (node tools/generate-openapi.mjs)\n';
fs.writeFileSync(outPath, `${header}${toYaml(spec)}\n`, 'utf8');
console.log(`Generated ${outPath}`);
