import type { Clock } from '@parikshahub/clock';
import {
  constantTimeEqual,
  findJwkByKid,
  jwkToPublicKeyPem,
  sha256Hex,
  verifyEd25519,
  type Jwks
} from '@parikshahub/crypto';
import type { EventEnvelope } from '@parikshahub/events';
import { HttpProblemError } from '@parikshahub/http';

export interface ApplicationStatusView {
  applicantId: string;
  examCycleId: string;
  applicationId: string;
  rollNo: string;
  status: string;
  feeSettled: boolean;
  centreCode?: string;
  shiftId?: string;
  seatNo?: string;
  projectedAt: string;
}

export interface QrVerifyView {
  cardId: string;
  applicantId: string;
  rollNo: string;
  version: number;
  status: 'VALID' | 'SUPERSEDED' | 'WITHDRAWN';
  centreCode: string;
  shiftId: string;
  seatNo: string;
  objectKey: string;
  projectedAt: string;
}

export interface ProjectedResultItem {
  applicantId: string;
  rollNo: string;
  dobHash: string;
  rawMarks: string;
  normalisedMarks: string;
  rank: number;
  selectedPost: string | null;
  revisionNumber: number;
}

export interface QueryReleasePointer {
  examCycleId: string;
  revisionId: string;
  revisionNumber: number;
  publishAt: string;
  publishAtMs: number;
}

export class QueryService {
  private readonly processedEventIds = new Set<string>();
  private readonly appStatusByApplicant = new Map<string, ApplicationStatusView>();
  private readonly qrCardsById = new Map<string, QrVerifyView>();
  private readonly stagedResultsByRevRoll = new Map<string, ProjectedResultItem>(); // `${revId}:${rollNo}`
  private readonly releasePointers = new Map<string, QueryReleasePointer>();
  private readonly scheduledPublishAt = new Map<string, { publishAt: string; publishAtMs: number }>();
  private admitCardJwks: Jwks = { keys: [] };
  private lastProjectedAtIso: string;

  constructor(private readonly options: { clock: Clock }) {
    this.lastProjectedAtIso = options.clock.nowIso();
  }

  getClock(): Clock {
    return this.options.clock;
  }

  getLastProjectedAt(): string {
    return this.lastProjectedAtIso;
  }

  setAdmitCardJwks(jwks: Jwks): void {
    this.admitCardJwks = jwks;
  }

  prewarmStagedResults(
    examCycleId: string,
    revisionId: string,
    revisionNumber: number,
    publishAtIso: string,
    items: ReadonlyArray<{
      applicantId: string;
      rollNo: string;
      dob: string;
      rawMarks: string;
      normalisedMarks: string;
      rank: number;
      selectedPost: string | null;
    }>
  ): void {
    this.scheduledPublishAt.set(examCycleId, {
      publishAt: publishAtIso,
      publishAtMs: Date.parse(publishAtIso)
    });
    for (const item of items) {
      this.stagedResultsByRevRoll.set(`${revisionId}:${item.rollNo}`, {
        applicantId: item.applicantId,
        rollNo: item.rollNo,
        dobHash: sha256Hex(item.dob.trim()),
        rawMarks: item.rawMarks,
        normalisedMarks: item.normalisedMarks,
        rank: item.rank,
        selectedPost: item.selectedPost,
        revisionNumber
      });
    }
  }

  applyEvent(envelope: EventEnvelope): boolean {
    if (this.processedEventIds.has(envelope.id)) {
      return false;
    }
    this.processedEventIds.add(envelope.id);
    const nowIso = this.options.clock.nowIso();
    this.lastProjectedAtIso = nowIso;

    const p = envelope.payload;

    switch (envelope.type) {
      case 'registration.application.submitted.v1': {
        const applicantId = String(p.applicantId);
        const examCycleId = String(p.examCycleId);
        this.appStatusByApplicant.set(`${applicantId}:${examCycleId}`, {
          applicantId,
          examCycleId,
          applicationId: String(p.applicationId),
          rollNo: String(p.rollNo),
          status: 'SUBMITTED',
          feeSettled: false,
          projectedAt: nowIso
        });
        break;
      }

      case 'payment.fee.settled.v1': {
        const key = `${String(p.applicantId)}:${String(p.examCycleId)}`;
        const cur = this.appStatusByApplicant.get(key);
        if (cur) {
          cur.feeSettled = true;
          cur.status = 'COMPLETE';
          cur.projectedAt = nowIso;
        }
        break;
      }

      case 'allocation.seat.assigned.v1':
      case 'allocation.seat.assigned.v2': {
        const key = `${String(p.applicantId)}:${String(p.examCycleId)}`;
        const cur = this.appStatusByApplicant.get(key);
        if (cur) {
          cur.centreCode = String(p.centreCode);
          cur.shiftId = String(p.shiftId);
          cur.seatNo = String(p.seatNo);
          cur.projectedAt = nowIso;
        }
        break;
      }

      case 'admitcard.card.generated.v1': {
        const cardId = String(p.cardId);
        this.qrCardsById.set(cardId, {
          cardId,
          applicantId: String(p.applicantId),
          rollNo: String(p.rollNo),
          version: Number(p.version),
          status: 'VALID',
          centreCode: String(p.centreCode),
          shiftId: String(p.shiftId),
          seatNo: String(p.seatNo),
          objectKey: String(p.objectKey),
          projectedAt: nowIso
        });
        break;
      }

      case 'admitcard.card.invalidated.v1': {
        const cardId = String(p.cardId);
        const existing = this.qrCardsById.get(cardId);
        const nextStatus = p.status === 'WITHDRAWN' ? 'WITHDRAWN' : 'SUPERSEDED';
        if (existing) {
          existing.status = nextStatus;
          existing.projectedAt = nowIso;
        } else {
          this.qrCardsById.set(cardId, {
            cardId,
            applicantId: String(p.applicantId),
            rollNo: 'REDACTED',
            version: Number(p.version),
            status: nextStatus,
            centreCode: 'REDACTED',
            shiftId: 'REDACTED',
            seatNo: 'REDACTED',
            objectKey: '',
            projectedAt: nowIso
          });
        }
        break;
      }

      case 'results.result-set.staged.v1': {
        const examCycleId = String(p.examCycleId);
        const publishAt = String(p.publishAt);
        this.scheduledPublishAt.set(examCycleId, {
          publishAt,
          publishAtMs: Date.parse(publishAt)
        });
        break;
      }

      case 'results.result-set.published.v1':
      case 'results.revision.published.v1': {
        const examCycleId = String(p.examCycleId);
        const publishAt = String(p.publishAt ?? p.publishedAt);
        this.releasePointers.set(examCycleId, {
          examCycleId,
          revisionId: String(p.revisionId),
          revisionNumber: Number(p.revisionNumber),
          publishAt,
          publishAtMs: Date.parse(publishAt)
        });
        break;
      }
    }

    return true;
  }

  getCandidateStatus(applicantId: string, examCycleId: string): ApplicationStatusView | null {
    return this.appStatusByApplicant.get(`${applicantId}:${examCycleId}`) ?? null;
  }

  /**
   * QRY-04 & QRY-05: Embargoed result lookup.
   * Checks BOTH release_pointer AND injected Clock >= publishAt.
   * Constant-time DOB hash compare; identical 404 response for unknown roll or wrong DOB (D-20).
   */
  lookupResult(
    examCycleId: string,
    rollNo: string,
    dob: string
  ):
    | { published: false; publishAt: string | null }
    | {
        published: true;
        revisionNumber: number;
        rollNo: string;
        rawMarks: string;
        normalisedMarks: string;
        rank: number;
        selectedPost: string | null;
      } {
    const pointer = this.releasePointers.get(examCycleId);
    const nowMs = this.options.clock.nowMs();
    const scheduled = this.scheduledPublishAt.get(examCycleId);

    if (!pointer || nowMs < pointer.publishAtMs) {
      return {
        published: false,
        publishAt: pointer?.publishAt ?? scheduled?.publishAt ?? null
      };
    }

    const item = this.stagedResultsByRevRoll.get(`${pointer.revisionId}:${rollNo}`);
    const inputDobHash = sha256Hex(dob.trim());
    // Perform constant-time comparison even when item is missing to avoid timing oracle
    const dummyHash = '0'.repeat(64);
    const dobMatches = constantTimeEqual(inputDobHash, item ? item.dobHash : dummyHash);

    if (!item || !dobMatches) {
      throw new HttpProblemError({
        status: 404,
        title: 'Result Not Found',
        detail: 'No matching result found for provided roll number and date of birth'
      });
    }

    return {
      published: true,
      revisionNumber: item.revisionNumber,
      rollNo: item.rollNo,
      rawMarks: item.rawMarks,
      normalisedMarks: item.normalisedMarks,
      rank: item.rank,
      selectedPost: item.selectedPost
    };
  }

  /**
   * QRY-10 / INV-08 / D-20: Local Ed25519 signature check + projection status.
   * Never returns photo or DOB.
   */
  verifyQrToken(token: string): {
    status: 'VALID' | 'SUPERSEDED' | 'WITHDRAWN' | 'UNKNOWN';
    rollNo?: string;
    centreCode?: string;
    shiftId?: string;
    seatNo?: string;
    version?: number;
  } {
    const parts = token.split('.');
    if (parts.length !== 2 || !parts[0] || !parts[1]) {
      return { status: 'UNKNOWN' };
    }
    const [payloadB64, sigB64] = parts;
    let payload: { cardId?: string; kid?: string };
    try {
      payload = JSON.parse(Buffer.from(payloadB64, 'base64url').toString('utf8')) as {
        cardId?: string;
        kid?: string;
      };
    } catch {
      return { status: 'UNKNOWN' };
    }

    if (!payload.cardId || !payload.kid) return { status: 'UNKNOWN' };
    const jwk = findJwkByKid(this.admitCardJwks, payload.kid);
    if (!jwk) return { status: 'UNKNOWN' };
    const pem = jwkToPublicKeyPem(jwk);
    if (!verifyEd25519(payloadB64, sigB64, pem)) {
      return { status: 'UNKNOWN' };
    }

    const card = this.qrCardsById.get(payload.cardId);
    if (!card) return { status: 'UNKNOWN' };
    return {
      status: card.status,
      rollNo: card.rollNo,
      centreCode: card.centreCode,
      shiftId: card.shiftId,
      seatNo: card.seatNo,
      version: card.version
    };
  }
}
