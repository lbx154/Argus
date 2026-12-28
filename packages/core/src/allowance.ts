// Inform the solver while a long turn is running. These are planning estimates only.
// The provider's admission control and Argus's usage receipts remain authoritative.
import { existsSync, readFileSync } from 'node:fs';
import { quoteTokenUsage } from '@argus/runtime';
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

export function allowance(limits: Claim['limits'], created: string, usageFile: string, reminders?: { checkpoint: string; finish: string }) {
  if (!limits || !(limits.usd || limits.seconds)) return;
  const start = Date.parse(created);
  let spent: number | null = 0;
  if (limits.usd && existsSync(usageFile)) {
    for (const line of readFileSync(usageFile, 'utf8').split('\n')) {
      if (!line.trim()) continue;
      try {
        const row = JSON.parse(line);
        const cost = row.cost_usd ?? estimate(row.model ?? '', row.tokens);
        if (!Number.isFinite(cost)) { spent = null; break; }
        spent += cost;
      } catch { spent = null; break; }
    }
  }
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
