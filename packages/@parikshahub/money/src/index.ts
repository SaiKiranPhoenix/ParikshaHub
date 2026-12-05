declare const paiseBrand: unique symbol;
export type Paise = number & { readonly [paiseBrand]: 'Paise' };

export const EXAM_FEE_PAISE = 50_000 as Paise; // ₹500
export const OBJECTION_FEE_PAISE = 10_000 as Paise; // ₹100
export const ZERO_PAISE = 0 as Paise;

export function paise(amount: number): Paise {
  if (!Number.isSafeInteger(amount)) {
    throw new Error(`Paise must be a safe integer, got ${String(amount)}`);
  }
  return amount as Paise;
}

export function nonNegativePaise(amount: number): Paise {
  const p = paise(amount);
  if (p < 0) {
    throw new Error(`Paise cannot be negative, got ${String(amount)}`);
  }
  return p;
}

export function addPaise(a: Paise, b: Paise): Paise {
  return paise(a + b);
}

export function subPaise(a: Paise, b: Paise): Paise {
  return paise(a - b);
}

export function mulPaise(a: Paise, factor: number): Paise {
  if (!Number.isSafeInteger(factor)) {
    throw new Error(`Factor must be a safe integer, got ${String(factor)}`);
  }
  return paise(a * factor);
}

export function formatRupees(amount: Paise): string {
  const sign = amount < 0 ? '-' : '';
  const abs = Math.abs(amount);
  const rupees = Math.floor(abs / 100);
  const rem = abs % 100;
  return `${sign}₹${String(rupees)}.${String(rem).padStart(2, '0')}`;
}

export type LedgerDirection = 'DEBIT' | 'CREDIT';

export interface LedgerPosting {
  account: string;
  direction: LedgerDirection;
  amountPaise: Paise;
}

export function assertLedgerBalanced(postings: readonly LedgerPosting[]): void {
  if (postings.length === 0) {
    throw new Error('Ledger transaction must contain at least one posting');
  }
  let debits = 0;
  let credits = 0;
  for (const p of postings) {
    if (!Number.isSafeInteger(p.amountPaise) || p.amountPaise <= 0) {
      throw new Error(`Ledger posting amount must be positive integer paise: ${String(p.amountPaise)}`);
    }
    if (p.direction === 'DEBIT') {
      debits += p.amountPaise;
    } else {
      credits += p.amountPaise;
    }
  }
  if (debits !== credits) {
    throw new Error(`Unbalanced ledger postings: debits=${String(debits)} credits=${String(credits)}`);
  }
}
