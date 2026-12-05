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
} from '@parikshahub/contracts';
import type { ZodType } from 'zod';

function schemaFromZod(zodSchema: ZodType, name: string): Record<string, unknown> {
  const exported = exportJsonSchema(zodSchema, name) as {
    definitions?: Record<string, Record<string, unknown>>;
    $schema?: string;
  };
  const raw = exported.definitions?.[name] ?? exported;
  const clone = { ...raw };
  delete clone.$schema;
  return clone;
}

export function buildGatewayOpenApiSpec(): Record<string, unknown> {
  return {
    openapi: '3.1.0',
    info: {
      title: 'ParikshaHub Gateway API',
      version: '1.0.0',
      description:
        'Aggregated edge API specification generated directly from @parikshahub/contracts Zod schemas.'
    },
    servers: [
      { url: 'http://localhost', description: 'Local Compose Caddy Edge' },
      { url: 'http://localhost:3000', description: 'Gateway Direct' }
    ],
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
        CreateObjectionPaymentDto: schemaFromZod(
          CreateObjectionPaymentDto,
          'CreateObjectionPaymentDto'
        ),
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
        get: { summary: 'Read authoritative Virtual/System clock snapshot' }
      },
      '/api/public/auth/otp/request': {
        post: {
          summary: 'Request candidate OTP login challenge',
          requestBody: {
            required: true,
            content: {
              'application/json': { schema: { $ref: '#/components/schemas/RequestOtpDto' } }
            }
          }
        }
      },
      '/api/public/auth/otp/verify': {
        post: {
          summary: 'Verify candidate OTP and mint Ed25519 JWT + refresh token',
          requestBody: {
            required: true,
            content: {
              'application/json': { schema: { $ref: '#/components/schemas/VerifyOtpDto' } }
            }
          }
        }
      },
      '/api/public/auth/staff/login': {
        post: {
          summary: 'Authenticate staff or hub operator via Argon2id credentials',
          requestBody: {
            required: true,
            content: {
              'application/json': { schema: { $ref: '#/components/schemas/StaffLoginDto' } }
            }
          }
        }
      },
      '/api/public/auth/refresh': {
        post: {
          summary: 'Rotate refresh token (reuse revokes entire family)',
          requestBody: {
            required: true,
            content: {
              'application/json': { schema: { $ref: '#/components/schemas/RefreshTokenDto' } }
            }
          }
        }
      },
      '/api/candidate/applications': {
        post: {
          summary: 'Create or fetch draft candidate application',
          security: [{ bearerAuth: [] }],
          parameters: [
            { name: 'Idempotency-Key', in: 'header', required: true, schema: { type: 'string' } }
          ],
          requestBody: {
            required: true,
            content: {
              'application/json': { schema: { $ref: '#/components/schemas/CreateApplicationDto' } }
            }
          }
        }
      },
      '/api/candidate/applications/{id}/submit': {
        post: {
          summary: 'Submit candidate application (mints check-digit Roll No)',
          security: [{ bearerAuth: [] }],
          parameters: [
            { name: 'id', in: 'path', required: true, schema: { type: 'string', format: 'uuid' } },
            { name: 'Idempotency-Key', in: 'header', required: true, schema: { type: 'string' } }
          ]
        }
      },
      '/api/candidate/payments/fee': {
        post: {
          summary: 'Initiate exam fee payment',
          security: [{ bearerAuth: [] }],
          parameters: [
            { name: 'Idempotency-Key', in: 'header', required: true, schema: { type: 'string' } }
          ],
          requestBody: {
            required: true,
            content: {
              'application/json': { schema: { $ref: '#/components/schemas/CreateFeePaymentDto' } }
            }
          }
        }
      },
      '/api/candidate/admitcards/status': {
        get: {
          summary: 'Read candidate admit card generation status from query_svc',
          security: [{ bearerAuth: [] }]
        }
      },
      '/api/candidate/admitcards/me': {
        get: {
          summary: 'Fetch candidate pre-rendered admit card info',
          security: [{ bearerAuth: [] }]
        }
      },
      '/api/hub/scanning/batches': {
        post: {
          summary: 'Register hub OMR sheet manifest for resumable HEAD/PATCH upload',
          security: [{ hubAuth: [] }],
          requestBody: {
            required: true,
            content: {
              'application/json': { schema: { $ref: '#/components/schemas/CreateBatchManifestDto' } }
            }
          }
        }
      },
      '/api/public/results/lookup': {
        post: {
          summary: 'Public embargo-gated result lookup by Roll No + DOB (served solely by query_svc)',
          requestBody: {
            required: true,
            content: {
              'application/json': { schema: { $ref: '#/components/schemas/PublicResultLookupDto' } }
            }
          }
        }
      },
      '/api/public/verify/{token}': {
        get: {
          summary: 'Verify admit card Ed25519 QR token via query_svc'
        }
      },
      '/api/dept/feed': {
        get: {
          summary: 'Department catch-up list and monotonic sequence history',
          security: [{ deptAuth: [] }]
        }
      },
      '/api/staff/allocation/runs': {
        post: {
          summary: 'Execute deterministic seat allocation',
          security: [{ bearerAuth: [] }],
          requestBody: {
            required: true,
            content: {
              'application/json': { schema: { $ref: '#/components/schemas/TriggerAllocationDto' } }
            }
          }
        }
      },
      '/api/staff/control/clock/advance': {
        post: {
          summary: 'Advance shared VirtualClock by deltaMs',
          security: [{ bearerAuth: [] }],
          requestBody: {
            required: true,
            content: {
              'application/json': { schema: { $ref: '#/components/schemas/ClockAdvanceDto' } }
            }
          }
        }
      }
    }
  };
}

export function renderDocsHtml(): string {
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <title>ParikshaHub Gateway API Docs</title>
  <style>
    body { font-family: system-ui, sans-serif; max-width: 820px; margin: 2rem auto; padding: 0 1rem; color: #0f172a; }
    code { background: #f1f5f9; padding: 0.15rem 0.35rem; border-radius: 4px; }
    a { color: #4338ca; }
  </style>
</head>
<body>
  <h1>ParikshaHub Gateway API</h1>
  <p>Contract-driven OpenAPI 3.1.0 specification generated from <code>@parikshahub/contracts</code>.</p>
  <ul>
    <li><a href="/docs/openapi.json">OpenAPI JSON (<code>/docs/openapi.json</code>)</a></li>
    <li><a href="/docs/openapi.yaml">OpenAPI YAML (<code>/docs/openapi.yaml</code>)</a></li>
    <li><a href="/healthz">Gateway Health (<code>/healthz</code>)</a></li>
  </ul>
</body>
</html>`;
}
