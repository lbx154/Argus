// Inform the solver while a long turn is running. These are planning estimates only.
// The provider's admission control and Argus's usage receipts remain authoritative.
import { readFileSync } from 'node:fs';
import { isJsonObject } from '@argus/contracts';
import { quoteTokenUsage } from '@argus/runtime';
import type { Project } from './store.js';
import type { Claim, Usage } from './types.js';

type Counts = Pick<Usage, 'input_tokens' | 'cached_input_tokens' | 'output_tokens'>;

export function estimate(model: string, counts: Counts): number | null {
  const cached = Math.min(counts.input_tokens, counts.cached_input_tokens);
  const fresh = counts.input_tokens - cached;
  // Reference pricing for this model. Notifications lack a write count, so allow for all
  // fresh tokens being cached. Never substitute this estimate for a settlement.
  if (model === 'gpt-6.2-sol') return (2.4 * fresh + .1 * cached + 10 * counts.output_tokens) / 1_000_000;
  return quoteTokenUsage(model, counts).cost_usd;
}

/** A missing ledger is normal before the first receipt. A well-formed unpriced receipt is distinct from damage. */
export function projectSpending(project: Project, usageFile: string): { spent: number | null; highWater?: NonNullable<Project['usageHighWater']> } | { error: string } {
  if (!project.tasks.some(task => (task.claim?.limits?.usd ?? 0) > 0)) return { spent: 0 };
  const reason = (detail: string) => ({ error: `This project has a spending limit, but Argus ${detail}. Check or repair usage.jsonl, then click Resume.` });
  const saved: unknown = project.usageHighWater;
  let minimumReceipts = 0, minimumSpend = 0, legacy = false;
  if (saved !== undefined) {
    const invalid = { error: 'Argus found an invalid saved usage high-water record. Reconcile usage.jsonl and restore the last verified usageHighWater in project.json before clicking Resume.' };
    if (!isJsonObject(saved) || !validCount(saved.receipts)) return invalid;
    legacy = Object.hasOwn(saved, 'spent');
    if (legacy && Object.hasOwn(saved, 'spentNanoUsd')) return invalid;
    const units = legacy && validCost(saved.spent) ? nanoUsd(saved.spent) : saved.spentNanoUsd;
    if (!validCount(units)) return invalid;
    minimumReceipts = saved.receipts;
    minimumSpend = units;
  }
  let contents = '';
  try { contents = readFileSync(usageFile, 'utf8'); }
  catch (cause) {
    const code = (cause as NodeJS.ErrnoException).code;
    if (code !== 'ENOENT') return reason(`could not read the usage ledger${code ? ` (${code})` : ''}`);
  }
  let spent = 0, recorded = 0, receipts = 0;
  let unpriced = false;
  let lineNumber = 0;
  for (const line of contents.split('\n')) {
    lineNumber++;
    if (!line.trim()) continue;
    try {
      const { cost, charged } = receiptCost(JSON.parse(line));
      receipts++;
      recorded += nanoUsd(charged);
      if (cost === null) unpriced = true;
      else spent += cost;
      if (!validCount(recorded) || !Number.isFinite(spent)) return reason(`found invalid usage costs at line ${lineNumber} of the usage ledger`);
    } catch { return reason(`found an invalid usage ledger entry at line ${lineNumber}`); }
  }
  if (receipts < minimumReceipts || recorded < minimumSpend) {
    return reason('found that the usage ledger has less recorded spend or fewer receipts than previously recorded');
  }
  const highWater = legacy || receipts > minimumReceipts || recorded > minimumSpend ? { receipts, spentNanoUsd: recorded } : undefined;
  return { spent: unpriced ? null : spent, ...highWater ? { highWater } : {} };
}

const validCost = (value: unknown): value is number => typeof value === 'number' && Number.isFinite(value) && value >= 0;
const validCount = (value: unknown): value is number => validCost(value) && Number.isSafeInteger(value);
// Round each recorded charge to a billionth of a dollar before summing exact integer units.
const nanoUsd = (usd: number): number => Math.round(usd * 1_000_000_000);

function receiptCost(row: unknown): { cost: number | null; charged: number } {
  if (!isJsonObject(row)) throw new Error('Invalid receipt');
  if (validCost(row.cost_usd)) return { cost: row.cost_usd, charged: row.cost_usd };
  const { model, tokens, cost_usd } = row;
  if (cost_usd != null || !isJsonObject(tokens) || model != null && typeof model !== 'string') throw new Error('Invalid usage');
  const { input_tokens, output_tokens, cached_input_tokens = 0 } = tokens;
  if (!validCount(input_tokens) || !validCount(output_tokens) || !validCount(cached_input_tokens)) throw new Error('Invalid token counts');
  // An estimate can change when the pricing table changes. The high water mark tracks recorded costs.
  return { cost: estimate(model ?? '', { input_tokens, output_tokens, cached_input_tokens }), charged: 0 };
}

export function allowance(limits: Claim['limits'], created: string, spent: number | null, reminders?: { checkpoint: string; finish: string }) {
  if (!limits || !(limits.usd || limits.seconds)) return;
  const start = Date.parse(created);
  const balance = () => {
    const seconds = limits.seconds - (Date.now() - start) / 1000;
    const usd = spent !== null ? limits.usd - spent : null;
    const left = Math.min(1, limits.seconds ? seconds / limits.seconds : 1, limits.usd && usd !== null ? usd / limits.usd : 1);
    const text = [
      limits.seconds && `${Math.max(0, Math.floor(seconds))} seconds`,
      limits.usd && (usd === null ? 'cost unknown' : `about USD ${Math.max(0, usd).toFixed(2)}`),
    ].filter(Boolean).join(', ');
    return { left, text: `Estimated project allowance remaining: ${text}. The provider may reserve funds for the next request.` };
  };
  const initial = balance();
  const milestones = [2 / 3, 1 / 3, .18, .1].filter(f => f < initial.left);
  return {
    initial: initial.text,
    update(model: string, counts: Counts) {
      const cost = estimate(model, counts);
      spent = spent === null || cost === null ? null : spent + cost;
      const { left, text } = balance();
      if (!milestones.length || left > milestones[0]!) return;
      while (milestones.length && left <= milestones[0]!) milestones.shift();
      return [text, left > .25 ? reminders?.checkpoint : reminders?.finish].filter(Boolean).join(' ');
    },
  };
}
