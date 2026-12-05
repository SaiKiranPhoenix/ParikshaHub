import { describe, it, expect } from 'vitest';
import {
  EXAM_FEE_PAISE,
  OBJECTION_FEE_PAISE,
  addPaise,
  assertLedgerBalanced,
  formatRupees,
  mulPaise,
  paise
} from '../src/index.js';

describe('@parikshahub/money', () => {
  it('enforces integer paise and formats rupees accurately', () => {
    expect(EXAM_FEE_PAISE).toBe(50_000);
    expect(formatRupees(EXAM_FEE_PAISE)).toBe('₹500.00');
    expect(formatRupees(mulPaise(OBJECTION_FEE_PAISE, 3))).toBe('₹300.00');
    expect(formatRupees(addPaise(paise(105), paise(5)))).toBe('₹1.10');
    expect(() => paise(12.34)).toThrow();
  });

  it('validates balanced double-entry postings', () => {
    expect(() =>
      assertLedgerBalanced([
        { account: 'gateway:clearing', direction: 'DEBIT', amountPaise: EXAM_FEE_PAISE },
        { account: 'revenue:exam_fee', direction: 'CREDIT', amountPaise: EXAM_FEE_PAISE }
      ])
    ).not.toThrow();

    expect(() =>
      assertLedgerBalanced([
        { account: 'gateway:clearing', direction: 'DEBIT', amountPaise: EXAM_FEE_PAISE },
        { account: 'revenue:exam_fee', direction: 'CREDIT', amountPaise: paise(40_000) }
      ])
    ).toThrow(/Unbalanced/);
  });
});
