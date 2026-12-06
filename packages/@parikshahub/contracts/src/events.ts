import { z } from 'zod';

export const UuidSchema = z.string().uuid();
export const IsoDateTimeSchema = z.string().datetime({ offset: true });
export const DateOnlySchema = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);
export const ShiftIdSchema = z.enum(['SHIFT_1', 'SHIFT_2', 'SHIFT_3']);
export const AnswerOptionSchema = z.enum(['A', 'B', 'C', 'D']);
export const CandidateAnswerSchema = z.enum(['A', 'B', 'C', 'D', 'MULTI']).nullable();

export const RoleSchema = z.enum([
  'candidate',
  'controller',
  'finance',
  'subject_expert',
  'scanning_ops',
  'reviewer',
  'department',
  'helpdesk',
  'chairman',
  'sysops',
  'admin',
  'hub'
]);
export type Role = z.infer<typeof RoleSchema>;

export const RegistrationApplicationSubmittedV1 = z.object({
  applicationId: UuidSchema,
  applicantId: UuidSchema,
  examCycleId: UuidSchema,
  rollNo: z.string().min(4),
  submittedAt: IsoDateTimeSchema,
  submittedSeq: z.number().int().positive(),
  districtPreferences: z.tuple([z.string().min(1), z.string().min(1), z.string().min(1)]),
  postPreferences: z.array(z.string().min(1)).min(1),
  needsGroundFloor: z.boolean(),
  needsScribe: z.boolean(),
  waiverClaimed: z.boolean(),
  dob: DateOnlySchema,
  fullName: z.string().min(1)
});

export const RegistrationPhotoUpdatedV1 = z.object({
  applicationId: UuidSchema,
  applicantId: UuidSchema,
  examCycleId: UuidSchema,
  photoVersion: z.number().int().positive(),
  objectKey: z.string().min(1),
  sha256: z.string().length(64),
  updatedAt: IsoDateTimeSchema
});

export const RegistrationWaiverDecidedV1 = z.object({
  applicationId: UuidSchema,
  applicantId: UuidSchema,
  examCycleId: UuidSchema,
  approved: z.boolean(),
  reason: z.string().optional(),
  decidedAt: IsoDateTimeSchema
});

export const RegistrationApplicationUpdatedV1 = z.object({
  applicationId: UuidSchema,
  applicantId: UuidSchema,
  examCycleId: UuidSchema,
  districtPreferences: z.tuple([z.string().min(1), z.string().min(1), z.string().min(1)]),
  postPreferences: z.array(z.string().min(1)).min(1),
  needsGroundFloor: z.boolean(),
  needsScribe: z.boolean(),
  version: z.number().int().positive(),
  updatedAt: IsoDateTimeSchema
});

export const RegistrationAccessibilityDecidedV1 = z.object({
  applicationId: UuidSchema,
  applicantId: UuidSchema,
  examCycleId: UuidSchema,
  approved: z.boolean(),
  needsGroundFloor: z.boolean(),
  needsScribe: z.boolean(),
  reason: z.string().optional(),
  decidedAt: IsoDateTimeSchema
});

export const PaymentFeeSettledV1 = z.object({
  paymentAttemptId: UuidSchema,
  applicationId: UuidSchema,
  applicantId: UuidSchema,
  examCycleId: UuidSchema,
  amountPaise: z.number().int().nonnegative(),
  merchantOrderId: z.string().min(1),
  gatewayTxnId: z.string().min(1),
  settledAt: IsoDateTimeSchema
});

export const PaymentFeeRefundedV1 = z.object({
  refundId: UuidSchema,
  paymentAttemptId: UuidSchema,
  applicantId: UuidSchema,
  examCycleId: UuidSchema,
  amountPaise: z.number().int().positive(),
  reason: z.string().min(1),
  refundedAt: IsoDateTimeSchema
});

export const ObjectionLineSchema = z.object({
  objectionFeeLineId: UuidSchema,
  shiftId: ShiftIdSchema,
  questionNo: z.number().int().min(1).max(150),
  claimedAnswer: AnswerOptionSchema
});

export const PaymentObjectionFeeSettledV1 = z.object({
  paymentAttemptId: UuidSchema,
  applicantId: UuidSchema,
  examCycleId: UuidSchema,
  totalAmountPaise: z.number().int().positive(),
  lines: z.array(ObjectionLineSchema).min(1),
  settledAt: IsoDateTimeSchema
});

export const PaymentObjectionFeeRefundedV1 = z.object({
  refundId: UuidSchema,
  objectionFeeLineId: UuidSchema,
  applicantId: UuidSchema,
  examCycleId: UuidSchema,
  amountPaise: z.number().int().positive(),
  refundedAt: IsoDateTimeSchema
});

export const AllocationRunCompletedV1 = z.object({
  runId: UuidSchema,
  examCycleId: UuidSchema,
  inputFingerprint: z.string().min(16),
  outputFingerprint: z.string().min(16),
  assignedCount: z.number().int().nonnegative(),
  overflowCount: z.number().int().nonnegative(),
  unallocatedCount: z.number().int().nonnegative(),
  completedAt: IsoDateTimeSchema
});

export const AllocationSeatAssignedV1 = z.object({
  runId: UuidSchema,
  examCycleId: UuidSchema,
  applicantId: UuidSchema,
  applicationId: UuidSchema,
  rollNo: z.string().min(4),
  centreId: UuidSchema,
  centreCode: z.string().min(1),
  districtCode: z.string().min(1),
  shiftId: ShiftIdSchema,
  seatId: UuidSchema,
  seatNo: z.string().min(1),
  seatClass: z.enum(['STANDARD', 'GROUND_FLOOR', 'SCRIBE_ADJACENT']),
  overflow: z.boolean(),
  supersedesAssignmentId: UuidSchema.optional()
});

export const AllocationSeatAssignedV2 = AllocationSeatAssignedV1.extend({
  seat: z.object({
    centreCode: z.string().min(1),
    shiftId: ShiftIdSchema,
    seatNo: z.string().min(1),
    seatClass: z.enum(['STANDARD', 'GROUND_FLOOR', 'SCRIBE_ADJACENT'])
  })
});

export const AllocationSeatReleasedV1 = z.object({
  runId: UuidSchema,
  examCycleId: UuidSchema,
  applicantId: UuidSchema,
  seatId: UuidSchema,
  centreId: UuidSchema,
  shiftId: ShiftIdSchema,
  reason: z.string().min(1)
});

export const AllocationCentreCancelledV1 = z.object({
  examCycleId: UuidSchema,
  centreId: UuidSchema,
  runId: UuidSchema,
  affectedApplicantIds: z.array(UuidSchema),
  reason: z.string().min(1),
  cancelledAt: IsoDateTimeSchema
});

export const AdmitCardGeneratedV1 = z.object({
  cardId: UuidSchema,
  applicantId: UuidSchema,
  examCycleId: UuidSchema,
  rollNo: z.string().min(4),
  version: z.number().int().positive(),
  inputsHash: z.string().min(16),
  objectKey: z.string().min(1),
  qrToken: z.string().min(1),
  centreCode: z.string().min(1),
  shiftId: ShiftIdSchema,
  seatNo: z.string().min(1),
  issuedAt: IsoDateTimeSchema
});

export const AdmitCardInvalidatedV1 = z.object({
  cardId: UuidSchema,
  applicantId: UuidSchema,
  examCycleId: UuidSchema,
  version: z.number().int().positive(),
  status: z.enum(['SUPERSEDED', 'WITHDRAWN']),
  reason: z.string().min(1),
  invalidatedAt: IsoDateTimeSchema
});

export const AdmitCardRunProgressedV1 = z.object({
  runId: UuidSchema,
  examCycleId: UuidSchema,
  totalExpected: z.number().int().nonnegative(),
  issuedCount: z.number().int().nonnegative(),
  failedCount: z.number().int().nonnegative(),
  state: z.enum(['RUNNING', 'PAUSED', 'COMPLETED', 'CANCELLED'])
});

export const AdmitCardRunCompletedV1 = z.object({
  runId: UuidSchema,
  examCycleId: UuidSchema,
  totalIssued: z.number().int().nonnegative(),
  completedAt: IsoDateTimeSchema
});

export const AttendanceCandidateMarkedV1 = z.object({
  examCycleId: UuidSchema,
  centreId: UuidSchema,
  shiftId: ShiftIdSchema,
  applicantId: UuidSchema,
  status: z.enum(['PRESENT', 'ABSENT']),
  eventTime: IsoDateTimeSchema,
  centreSeq: z.number().int().nonnegative()
});

export const AttendanceCentreShiftClosedV1 = z.object({
  examCycleId: UuidSchema,
  centreId: UuidSchema,
  shiftId: ShiftIdSchema,
  presentCount: z.number().int().nonnegative(),
  absentCount: z.number().int().nonnegative(),
  closedAt: IsoDateTimeSchema
});

export const AttendanceAnomalySheetForAbsentV1 = z.object({
  examCycleId: UuidSchema,
  sheetId: UuidSchema,
  applicantId: UuidSchema,
  centreId: UuidSchema,
  shiftId: ShiftIdSchema,
  detectedAt: IsoDateTimeSchema
});

export const ScanningBatchReceivedV1 = z.object({
  batchId: UuidSchema,
  hubId: z.string().min(1),
  examCycleId: UuidSchema,
  itemCount: z.number().int().nonnegative(),
  committedAt: IsoDateTimeSchema
});

export const ScanningSheetStoredV1 = z.object({
  sheetId: UuidSchema,
  batchId: UuidSchema,
  hubId: z.string().min(1),
  examCycleId: UuidSchema,
  sheetSerial: z.string().min(1),
  shiftId: ShiftIdSchema,
  centreId: UuidSchema,
  applicantId: UuidSchema,
  rollNo: z.string().min(4),
  objectKey: z.string().min(1),
  sha256: z.string().length(64),
  storedAt: IsoDateTimeSchema
});

export const ScanningSheetReadV1 = z.object({
  sheetId: UuidSchema,
  examCycleId: UuidSchema,
  sheetSerial: z.string().min(1),
  shiftId: ShiftIdSchema,
  applicantId: UuidSchema,
  rollNo: z.string().min(4),
  objectKey: z.string().min(1),
  sha256: z.string().length(64),
  answersVersion: z.number().int().positive(),
  answers: z.array(CandidateAnswerSchema).length(150),
  sheetConfidence: z.number().min(0).max(1),
  readAt: IsoDateTimeSchema
});

export const ScanningSheetNeedsReviewV1 = z.object({
  sheetId: UuidSchema,
  examCycleId: UuidSchema,
  sheetSerial: z.string().min(1),
  shiftId: ShiftIdSchema,
  reason: z.string().min(1),
  objectKey: z.string().min(1),
  machineGuess: z.array(CandidateAnswerSchema).length(150).optional()
});

export const ScanningSheetQuarantinedV1 = z.object({
  sheetId: UuidSchema,
  batchId: UuidSchema,
  hubId: z.string().min(1),
  examCycleId: UuidSchema,
  sheetSerial: z.string().min(1),
  reason: z.string().min(1),
  quarantinedAt: IsoDateTimeSchema
});

export const ScanningSheetReviewCompletedV1 = z.object({
  sheetId: UuidSchema,
  examCycleId: UuidSchema,
  sheetSerial: z.string().min(1),
  shiftId: ShiftIdSchema,
  applicantId: UuidSchema,
  rollNo: z.string().min(4),
  objectKey: z.string().min(1),
  sha256: z.string().length(64),
  answersVersion: z.number().int().positive(),
  answers: z.array(CandidateAnswerSchema).length(150),
  reviewerId: UuidSchema,
  reviewedAt: IsoDateTimeSchema
});

export const KeyPaperItemSchema = z.object({
  questionNo: z.number().int().min(1).max(150),
  status: z.enum(['ACTIVE', 'DROPPED']),
  accepted: z.array(AnswerOptionSchema)
});

export const KeySetPaperSchema = z.object({
  shiftId: ShiftIdSchema,
  items: z.array(KeyPaperItemSchema).length(150)
});

export const AnswerKeyVersionPublishedV1 = z.object({
  keySetId: UuidSchema,
  examCycleId: UuidSchema,
  version: z.number().int().positive(),
  kind: z.enum(['PROVISIONAL', 'REVISED', 'FINAL']),
  contentHash: z.string().min(16),
  papers: z.array(KeySetPaperSchema).length(3),
  diffFromVersion: z.number().int().positive().nullable(),
  changedQuestions: z.array(
    z.object({
      shiftId: ShiftIdSchema,
      questionNo: z.number().int().min(1).max(150),
      previousStatus: z.enum(['ACTIVE', 'DROPPED']),
      newStatus: z.enum(['ACTIVE', 'DROPPED']),
      previousAccepted: z.array(AnswerOptionSchema),
      newAccepted: z.array(AnswerOptionSchema)
    })
  ),
  publishedAt: IsoDateTimeSchema
});

export const AnswerKeyVersionFinalisedV1 = z.object({
  keySetId: UuidSchema,
  examCycleId: UuidSchema,
  version: z.number().int().positive(),
  contentHash: z.string().min(16),
  finalisedAt: IsoDateTimeSchema
});

export const AnswerKeyObjectionDecidedV1 = z.object({
  objectionId: UuidSchema,
  objectionFeeLineId: UuidSchema,
  applicantId: UuidSchema,
  examCycleId: UuidSchema,
  shiftId: ShiftIdSchema,
  questionNo: z.number().int().min(1).max(150),
  outcome: z.enum(['UPHELD', 'REJECTED']),
  decidedAt: IsoDateTimeSchema
});

export const ScoringSheetScoredV1 = z.object({
  scoreId: UuidSchema,
  sheetId: UuidSchema,
  examCycleId: UuidSchema,
  applicantId: UuidSchema,
  rollNo: z.string().min(4),
  shiftId: ShiftIdSchema,
  keySetId: UuidSchema,
  keySetVersion: z.number().int().positive(),
  keySetHash: z.string().min(16),
  answersVersion: z.number().int().positive(),
  scoringVersion: z.string().min(1),
  sheetSha256: z.string().length(64),
  objectKey: z.string().min(1),
  rawQuarterMarks: z.number().int(),
  correctCount: z.number().int().nonnegative(),
  wrongCount: z.number().int().nonnegative(),
  blankCount: z.number().int().nonnegative(),
  droppedCreditCount: z.number().int().nonnegative(),
  scoredAt: IsoDateTimeSchema
});

export const ScoringSheetWithheldV1 = z.object({
  sheetId: UuidSchema,
  examCycleId: UuidSchema,
  applicantId: UuidSchema,
  shiftId: ShiftIdSchema,
  reason: z.enum(['ABSENT_CANDIDATE', 'SERIAL_CONFLICT']),
  withheldAt: IsoDateTimeSchema
});

export const ScoringRescoreCompletedV1 = z.object({
  rescoreRunId: UuidSchema,
  examCycleId: UuidSchema,
  keySetVersion: z.number().int().positive(),
  totalSheetsScored: z.number().int().nonnegative(),
  changedSheetsCount: z.number().int().nonnegative(),
  completedAt: IsoDateTimeSchema
});

export const ScoringCompletenessReportedV1 = z.object({
  examCycleId: UuidSchema,
  shiftId: ShiftIdSchema,
  keySetVersion: z.number().int().positive(),
  expectedCount: z.number().int().nonnegative(),
  scoredCount: z.number().int().nonnegative(),
  pendingReviewCount: z.number().int().nonnegative(),
  withheldCount: z.number().int().nonnegative(),
  quarantinedCount: z.number().int().nonnegative(),
  isTerminal: z.boolean()
});

export const MeritNormalisationCompletedV1 = z.object({
  normRunId: UuidSchema,
  examCycleId: UuidSchema,
  keySetVersion: z.number().int().positive(),
  policyVersion: z.string().min(1),
  contentHash: z.string().min(16),
  overallMeanMarks: z.string(),
  overallSdMarks: z.string(),
  candidateCount: z.number().int().nonnegative(),
  completedAt: IsoDateTimeSchema
});

export const MeritRanklistBuiltV1 = z.object({
  rankListId: UuidSchema,
  normRunId: UuidSchema,
  examCycleId: UuidSchema,
  contentHash: z.string().min(16),
  candidateCount: z.number().int().nonnegative(),
  builtAt: IsoDateTimeSchema
});

export const MeritSelectionDecidedV1 = z.object({
  selectionRunId: UuidSchema,
  rankListId: UuidSchema,
  examCycleId: UuidSchema,
  selectedCount: z.number().int().nonnegative(),
  contentHash: z.string().min(16),
  decidedAt: IsoDateTimeSchema
});

export const ResultsResultSetStagedV1 = z.object({
  revisionId: UuidSchema,
  examCycleId: UuidSchema,
  revisionNumber: z.number().int().positive(),
  contentHash: z.string().min(16),
  itemCount: z.number().int().nonnegative(),
  publishAt: IsoDateTimeSchema,
  stagedAt: IsoDateTimeSchema
});

export const ResultsResultSetPublishedV1 = z.object({
  revisionId: UuidSchema,
  examCycleId: UuidSchema,
  revisionNumber: z.number().int().positive(),
  contentHash: z.string().min(16),
  publishAt: IsoDateTimeSchema,
  publishedAt: IsoDateTimeSchema
});

export const ResultsRevisionPublishedV1 = z.object({
  revisionId: UuidSchema,
  parentRevisionId: UuidSchema,
  examCycleId: UuidSchema,
  revisionNumber: z.number().int().positive(),
  reason: z.string().min(1),
  contentHash: z.string().min(16),
  previousHash: z.string().min(16),
  affectedDepartmentIds: z.array(UuidSchema),
  publishedAt: IsoDateTimeSchema
});

export const NotificationDeliveryStateChangedV1 = z.object({
  deliveryId: UuidSchema,
  requestId: UuidSchema,
  applicantId: UuidSchema,
  channel: z.enum(['EMAIL', 'WHATSAPP', 'SMS', 'PORTAL']),
  state: z.enum(['PENDING', 'SENDING', 'SENT', 'DELIVERED', 'FAILED', 'UNKNOWN']),
  occurredAt: IsoDateTimeSchema
});

export const DepartmentDeliveryAcknowledgedV1 = z.object({
  departmentId: UuidSchema,
  deliveryId: UuidSchema,
  seq: z.number().int().positive(),
  revisionId: UuidSchema,
  acknowledgedAt: IsoDateTimeSchema
});

export const IdentityUserCreatedV1 = z.object({
  userId: UuidSchema,
  role: RoleSchema,
  loginType: z.enum(['OTP', 'STAFF']),
  createdAt: IsoDateTimeSchema
});

export const IdentityRoleChangedV1 = z.object({
  userId: UuidSchema,
  previousRole: RoleSchema,
  newRole: RoleSchema,
  changedBy: z.string().min(1),
  changedAt: IsoDateTimeSchema
});

export const ControlClockChangedV1 = z.object({
  nowMs: z.number().int().nonnegative(),
  frozen: z.boolean(),
  reason: z.string().optional(),
  changedAt: IsoDateTimeSchema
});

export const ControlExamConfigPublishedV1 = z.object({
  examCycleId: UuidSchema,
  version: z.number().int().positive(),
  name: z.string().min(1),
  feePaise: z.number().int().nonnegative(),
  objectionFeePaise: z.number().int().nonnegative(),
  windows: z.object({
    applicationOpenAt: IsoDateTimeSchema,
    applicationCloseAt: IsoDateTimeSchema,
    correctionCloseAt: IsoDateTimeSchema,
    allocationFreezeAt: IsoDateTimeSchema,
    admitCardReleaseAt: IsoDateTimeSchema,
    objectionOpenAt: IsoDateTimeSchema,
    objectionCloseAt: IsoDateTimeSchema,
    resultPublishAt: IsoDateTimeSchema
  })
});

export const EVENT_SCHEMAS = {
  'registration.application.submitted.v1': RegistrationApplicationSubmittedV1,
  'registration.application.photo-updated.v1': RegistrationPhotoUpdatedV1,
  'registration.application.updated.v1': RegistrationApplicationUpdatedV1,
  'registration.waiver.decided.v1': RegistrationWaiverDecidedV1,
  'registration.accessibility.decided.v1': RegistrationAccessibilityDecidedV1,
  'payment.fee.settled.v1': PaymentFeeSettledV1,
  'payment.fee.refunded.v1': PaymentFeeRefundedV1,
  'payment.objection-fee.settled.v1': PaymentObjectionFeeSettledV1,
  'payment.objection-fee.refunded.v1': PaymentObjectionFeeRefundedV1,
  'allocation.run.completed.v1': AllocationRunCompletedV1,
  'allocation.seat.assigned.v1': AllocationSeatAssignedV1,
  'allocation.seat.assigned.v2': AllocationSeatAssignedV2,
  'allocation.seat.released.v1': AllocationSeatReleasedV1,
  'allocation.centre.cancelled.v1': AllocationCentreCancelledV1,
  'admitcard.card.generated.v1': AdmitCardGeneratedV1,
  'admitcard.card.invalidated.v1': AdmitCardInvalidatedV1,
  'admitcard.run.progressed.v1': AdmitCardRunProgressedV1,
  'admitcard.run.completed.v1': AdmitCardRunCompletedV1,
  'attendance.candidate.marked.v1': AttendanceCandidateMarkedV1,
  'attendance.centre-shift.closed.v1': AttendanceCentreShiftClosedV1,
  'attendance.anomaly.sheet-for-absent.v1': AttendanceAnomalySheetForAbsentV1,
  'scanning.batch.received.v1': ScanningBatchReceivedV1,
  'scanning.sheet.stored.v1': ScanningSheetStoredV1,
  'scanning.sheet.read.v1': ScanningSheetReadV1,
  'scanning.sheet.needs-review.v1': ScanningSheetNeedsReviewV1,
  'scanning.sheet.quarantined.v1': ScanningSheetQuarantinedV1,
  'scanning.sheet.review-completed.v1': ScanningSheetReviewCompletedV1,
  'answerkey.version.published.v1': AnswerKeyVersionPublishedV1,
  'answerkey.version.finalised.v1': AnswerKeyVersionFinalisedV1,
  'answerkey.objection.decided.v1': AnswerKeyObjectionDecidedV1,
  'scoring.sheet.scored.v1': ScoringSheetScoredV1,
  'scoring.sheet.withheld.v1': ScoringSheetWithheldV1,
  'scoring.rescore.completed.v1': ScoringRescoreCompletedV1,
  'scoring.completeness.reported.v1': ScoringCompletenessReportedV1,
  'merit.normalisation.completed.v1': MeritNormalisationCompletedV1,
  'merit.ranklist.built.v1': MeritRanklistBuiltV1,
  'merit.selection.decided.v1': MeritSelectionDecidedV1,
  'results.result-set.staged.v1': ResultsResultSetStagedV1,
  'results.result-set.published.v1': ResultsResultSetPublishedV1,
  'results.revision.published.v1': ResultsRevisionPublishedV1,
  'notification.delivery.state-changed.v1': NotificationDeliveryStateChangedV1,
  'department.delivery.acknowledged.v1': DepartmentDeliveryAcknowledgedV1,
  'identity.user.created.v1': IdentityUserCreatedV1,
  'identity.role.changed.v1': IdentityRoleChangedV1,
  'control.clock.changed.v1': ControlClockChangedV1,
  'control.exam-config.published.v1': ControlExamConfigPublishedV1
} as const;

export type EventTypeName = keyof typeof EVENT_SCHEMAS;
export type EventPayload<T extends EventTypeName> = z.infer<(typeof EVENT_SCHEMAS)[T]>;
