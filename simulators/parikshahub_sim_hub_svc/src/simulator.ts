import type { Clock } from '@parikshahub/clock';
import { sha256Hex } from '@parikshahub/crypto';
import type { CandidateAnswer } from '@parikshahub/marks';
import { buildAnswers, createSeededRng } from '@parikshahub/testkit';

export interface HubSimSwitches {
  breakAtPercent: number | null;
  duplicateBatch: boolean;
  unreadablePercent: number;
  corruptPercent: number;
}

export interface SyntheticSheetSpec {
  sheetSerial: string;
  shiftId: 'SHIFT_1' | 'SHIFT_2' | 'SHIFT_3';
  centreId: string;
  applicantId: string;
  rollNo: string;
  answers: CandidateAnswer[];
  imageBuffer: Buffer;
  sha256: string;
  sizeBytes: number;
  corrupt: boolean;
  unreadable: boolean;
}

export class HubSimulator {
  private switches: HubSimSwitches = {
    breakAtPercent: null,
    duplicateBatch: false,
    unreadablePercent: 0,
    corruptPercent: 0
  };

  private readonly groundTruth = new Map<string, CandidateAnswer[]>();

  constructor(private readonly options: { clock: Clock }) {}

  getClock(): Clock {
    return this.options.clock;
  }

  getSwitches(): HubSimSwitches {
    return { ...this.switches };
  }

  updateSwitches(patch: Partial<HubSimSwitches>): HubSimSwitches {
    this.switches = { ...this.switches, ...patch };
    return this.getSwitches();
  }

  getExpectedAnswers(sheetSerial: string): CandidateAnswer[] | undefined {
    return this.groundTruth.get(sheetSerial);
  }

  generateSyntheticSheet(params: {
    seed: number;
    sheetSerial: string;
    shiftId: 'SHIFT_1' | 'SHIFT_2' | 'SHIFT_3';
    centreId: string;
    applicantId: string;
    rollNo: string;
    corrupt?: boolean;
    unreadable?: boolean;
    padBytes?: number;
  }): SyntheticSheetSpec {
    const rng = createSeededRng(params.seed);
    const answers = buildAnswers(rng, 150);
    this.groundTruth.set(params.sheetSerial, answers);

    const corrupt = params.corrupt ?? rng.next() * 100 < this.switches.corruptPercent;
    const unreadable =
      !corrupt && (params.unreadable ?? rng.next() * 100 < this.switches.unreadablePercent);

    let imageBuffer: Buffer;
    if (corrupt) {
      imageBuffer = Buffer.from('CORRUPT_HEADER_INVALID_OMR_BYTES_' + params.sheetSerial, 'utf8');
    } else {
      const payload = JSON.stringify({
        magic: 'OMR1',
        sheetSerial: params.sheetSerial,
        shiftId: params.shiftId,
        unreadable,
        confidence: unreadable ? 0.32 : 0.99,
        answers,
        // Deterministic padding so chunked resumable upload splits cleanly across multiple requests
        pad: '0'.repeat(params.padBytes ?? 2048)
      });
      imageBuffer = Buffer.from(payload, 'utf8');
    }

    return {
      sheetSerial: params.sheetSerial,
      shiftId: params.shiftId,
      centreId: params.centreId,
      applicantId: params.applicantId,
      rollNo: params.rollNo,
      answers,
      imageBuffer,
      sha256: sha256Hex(imageBuffer),
      sizeBytes: imageBuffer.byteLength,
      corrupt,
      unreadable
    };
  }
}
