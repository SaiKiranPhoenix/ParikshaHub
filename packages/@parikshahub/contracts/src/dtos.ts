import { z } from 'zod';
import {
  AnswerOptionSchema,
  DateOnlySchema,
  IsoDateTimeSchema,
  RoleSchema,
  ShiftIdSchema,
  UuidSchema
} from './events.js';

export const RequestOtpDto = z.object({
  identifier: z.string().min(5),
  channel: z.enum(['MOBILE', 'EMAIL']).default('MOBILE')
});

export const VerifyOtpDto = z.object({
  identifier: z.string().min(5),
  otp: z.string().regex(/^\d{6}$/)
});

export const StaffLoginDto = z.object({
  username: z.string().min(2),
  password: z.string().min(6)
});

export const RefreshTokenDto = z.object({
  refreshToken: z.string().min(10)
});

export const AuthTokenResponseDto = z.object({
  accessToken: z.string(),
  refreshToken: z.string(),
  expiresInSeconds: z.number().int().positive(),
  user: z.object({
    id: UuidSchema,
    role: RoleSchema,
    displayName: z.string()
  })
});

export const CreateApplicationDto = z.object({
  examCycleId: UuidSchema,
  fullName: z.string().min(2).max(120),
  dob: DateOnlySchema,
  email: z.string().email(),
  mobile: z.string().regex(/^\+?\d{10,13}$/),
  districtPreferences: z
    .tuple([z.string().min(1), z.string().min(1), z.string().min(1)])
    .refine((d) => new Set(d).size === 3, {
      message: 'Three district preferences must be distinct'
    }),
  postPreferences: z.array(z.string().min(1)).min(1).max(20),
  needsGroundFloor: z.boolean().default(false),
  needsScribe: z.boolean().default(false),
  waiverClaimed: z.boolean().default(false)
});

export const UpdateApplicationPreferencesDto = z.object({
  districtPreferences: z
    .tuple([z.string().min(1), z.string().min(1), z.string().min(1)])
    .refine((d) => new Set(d).size === 3, {
      message: 'Three district preferences must be distinct'
    })
    .optional(),
  postPreferences: z.array(z.string().min(1)).min(1).max(20).optional(),
  needsGroundFloor: z.boolean().optional(),
  needsScribe: z.boolean().optional()
});

export const DocumentPresignDto = z.object({
  kind: z.enum(['WAIVER_PROOF', 'ACCESSIBILITY_EVIDENCE']),
  contentType: z.enum(['application/pdf', 'image/jpeg', 'image/png']),
  sha256: z.string().length(64),
  sizeBytes: z.number().int().positive()
});

export const DocumentCommitDto = z.object({
  kind: z.enum(['WAIVER_PROOF', 'ACCESSIBILITY_EVIDENCE']),
  objectKey: z.string().min(1),
  sha256: z.string().length(64),
  contentType: z.enum(['application/pdf', 'image/jpeg', 'image/png']),
  sizeBytes: z.number().int().positive()
});

export const ReviewDecisionDto = z.object({
  approved: z.boolean(),
  reason: z.string().max(500).optional()
});

export const DuplicateResolveDto = z.object({
  status: z.enum(['CONFIRMED_DUPLICATE', 'DISMISSED']),
  note: z.string().max(500).optional()
});

export const CreateFeePaymentDto = z.object({
  applicationId: UuidSchema
});

export const CreateObjectionPaymentDto = z.object({
  examCycleId: UuidSchema,
  items: z
    .array(
      z.object({
        shiftId: ShiftIdSchema,
        questionNo: z.number().int().min(1).max(150),
        claimedAnswer: AnswerOptionSchema
      })
    )
    .min(1)
    .max(50)
});

export const TriggerAllocationDto = z.object({
  examCycleId: UuidSchema,
  dryRun: z.boolean().default(false)
});

export const CancelCentreDto = z.object({
  examCycleId: UuidSchema,
  reason: z.string().min(3)
});

export const CreateBatchManifestDto = z.object({
  batchId: UuidSchema,
  examCycleId: UuidSchema,
  items: z
    .array(
      z.object({
        sheetSerial: z.string().min(1),
        shiftId: ShiftIdSchema,
        centreId: UuidSchema,
        applicantId: UuidSchema,
        rollNo: z.string().min(4),
        sha256: z.string().length(64),
        sizeBytes: z.number().int().positive()
      })
    )
    .min(1)
});

export const PublicResultLookupDto = z.object({
  rollNo: z.string().min(4).max(32),
  dob: DateOnlySchema
});

export const ClockSetDto = z.object({
  nowMs: z.number().int().nonnegative(),
  frozen: z.boolean().optional(),
  reason: z.string().optional()
});

export const ClockAdvanceDto = z.object({
  deltaMs: z.number().int().nonnegative(),
  reason: z.string().optional()
});

export const SeedTriggerDto = z.object({
  examCycleId: UuidSchema.optional(),
  scale: z.enum(['tiny', 'small', 'medium', 'large']).default('small'),
  seed: z.number().int().default(42)
});

export const ProblemDetailsDto = z.object({
  type: z.string().default('about:blank'),
  title: z.string(),
  status: z.number().int(),
  detail: z.string().optional(),
  instance: z.string().optional(),
  correlationId: z.string().optional(),
  errors: z.array(z.object({ path: z.string(), message: z.string() })).optional()
});

export const ExamConfigWindowDto = z.object({
  applicationOpenAt: IsoDateTimeSchema,
  applicationCloseAt: IsoDateTimeSchema,
  correctionCloseAt: IsoDateTimeSchema,
  allocationFreezeAt: IsoDateTimeSchema,
  admitCardReleaseAt: IsoDateTimeSchema,
  objectionOpenAt: IsoDateTimeSchema,
  objectionCloseAt: IsoDateTimeSchema,
  resultPublishAt: IsoDateTimeSchema
});
