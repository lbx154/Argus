// What calls cost, as far as Argus knows. A model with no price and a turn that ended without
// reporting its usage both cost something nobody has counted: that is said, never added as zero.
import type { FlowEvent } from './store.js';

export interface Spending {
  /** What the calls with a known cost add up to. */
  usd: number;
  /** Every call that ran, and how many of them have no known cost. */
  calls: number;
  unpriced: number;
}

type CallEnd = Pick<Extract<FlowEvent, { type: 'call.end' }>, 'callId' | 'usage'>;

export const nothingSpent = (): Spending => ({ usd: 0, calls: 0, unpriced: 0 });

/** A call that never ran (stopped in setup, refused by a spending limit) has no id, and spent nothing. */
export const callRan = ({ callId }: Pick<CallEnd, 'callId'>): boolean => callId !== '';

export function addCall(spending: Spending, call: CallEnd): void {
  if (!callRan(call)) return;
  spending.calls += 1;
  const cost = call.usage?.cost_usd;
  if (typeof cost === 'number') spending.usd += cost;
  else spending.unpriced += 1;
}

const WORDS = {
  en: { none: (calls: number) => `not known (none of ${calls} calls could be priced)`,
    some: (usd: string, { unpriced, calls }: Spending) => `at least ${usd} (${unpriced} of ${calls} calls could not be priced)` },
  zh: { none: (calls: number) => `未知（${calls} 次调用都无法定价）`,
    some: (usd: string, { unpriced, calls }: Spending) => `至少 ${usd}（${calls} 次调用中有 ${unpriced} 次无法定价）` },
} as const;

/** The cost in words: a plain amount only when every call has one. */
export function costWords(spending: Spending, digits: number, language: keyof typeof WORDS = 'en'): string {
  // An amount too small for the page's digits is not shown as nothing.
  const usd = `$${spending.usd.toFixed(spending.usd > 0 && spending.usd < 1 ? Math.max(digits, spending.usd < 0.01 ? 4 : 2) : digits)}`;
  if (!spending.unpriced) return usd;
  return spending.unpriced === spending.calls ? WORDS[language].none(spending.calls) : WORDS[language].some(usd, spending);
}
