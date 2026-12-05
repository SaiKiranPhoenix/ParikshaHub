import { describe, it, expect } from 'vitest';
import {
  CreateApplicationDto,
  EVENT_SCHEMAS,
  exportJsonSchema
} from '../src/index.js';

describe('@parikshahub/contracts', () => {
  it('validates CreateApplicationDto including distinct 3 districts', () => {
    const valid = CreateApplicationDto.safeParse({
      examCycleId: '01950000-0000-7000-8000-000000000001',
      fullName: 'Aarav Sharma',
      dob: '1999-04-12',
      email: 'aarav@example.test',
      mobile: '9876543210',
      districtPreferences: ['D01', 'D02', 'D03'],
      postPreferences: ['POST_01']
    });
    expect(valid.success).toBe(true);

    const dup = CreateApplicationDto.safeParse({
      examCycleId: '01950000-0000-7000-8000-000000000001',
      fullName: 'Aarav Sharma',
      dob: '1999-04-12',
      email: 'aarav@example.test',
      mobile: '9876543210',
      districtPreferences: ['D01', 'D01', 'D03'],
      postPreferences: ['POST_01']
    });
    expect(dup.success).toBe(false);
  });

  it('exports JSON schema for OpenAPI docs and includes all core event schemas', () => {
    expect(Object.keys(EVENT_SCHEMAS).length).toBeGreaterThanOrEqual(40);
    const jsonSchema = exportJsonSchema(
      EVENT_SCHEMAS['payment.fee.settled.v1'],
      'PaymentFeeSettledV1'
    );
    expect(jsonSchema).toHaveProperty('definitions');
  });
});
