import type { ProjectRow, Snapshot, UsageGroup } from '../../../core/src/types';

/** Work skipped or cancelled: it is no task left to finish, so no count includes it. */
export const COUNTED_OUT = new Set(['skipped', 'cancelled']);

export function workDurationLabel(ms: number, zh: boolean, incomplete = false): string {
  const seconds = Math.floor(ms / 1000);
  const hours = Math.floor(seconds / 3600), minutes = Math.floor(seconds % 3600 / 60), rest = seconds % 60;
  const duration = zh ? `${hours ? `${hours}小时 ` : ''}${minutes ? `${minutes}分 ` : ''}${rest}秒`
    : `${hours ? `${hours}h ` : ''}${minutes ? `${minutes}m ` : ''}${rest}s`;
  return `${zh ? '已工作' : 'Worked'} ${incomplete ? '≥' : ''}${duration}`;
}

/** Cost is an API-price equivalent, not what the account was charged; say so.
 * Empty only when nothing was spent; calls without a price say so instead. */
/** How many calls of a summary have no known cost, or only part of one. */
export const unpricedCalls = (summary?: Partial<Pick<UsageGroup, 'unpriced_calls' | 'partial_calls'>>): number =>
  (summary?.unpriced_calls ?? 0) + (summary?.partial_calls ?? 0);

/** The cost of recorded calls, with how many of them have no known cost. */
export function spendEstimateLabel(overview: { spendUsd: number | null; spendStatus: Snapshot['spend_status']; unpricedCalls?: number | undefined }, zh: boolean, compact = false): string {
  if (overview.spendStatus === 'not_billed') return zh ? '不计费' : 'Not billed';
  if ((overview.spendStatus === 'unpriced' || overview.spendStatus === 'partial') && overview.spendUsd == null) return `${zh ? '未定价' : 'Unpriced'}${overview.unpricedCalls ? zh ? `（${overview.unpricedCalls} 次调用）` : ` (${overview.unpricedCalls} ${overview.unpricedCalls === 1 ? 'call' : 'calls'})` : ''}`;
  if (overview.spendUsd == null || overview.spendStatus === 'empty') return '';
  const amount = `$${overview.spendUsd.toFixed(overview.spendUsd < 10 ? 2 : 1)}`;
  const sign = overview.spendStatus === 'partial' || overview.spendStatus === 'unpriced' ? '≥' : '≈';
  const without = sign === '≥' && overview.unpricedCalls ? zh ? `（${overview.unpricedCalls} 次未定价）` : ` (${overview.unpricedCalls} unpriced)` : '';
  if (compact) return `${sign}${amount}${without}`;
  return zh ? `估算 ${sign}${amount}（按 API 价）${without}` : `Est. ${sign}${amount} (API prices)${without}`;
}

/** Add the list's existing figures for display; unknown calls keep the total incomplete. */
export function projectSpendTotal(projects: ProjectRow[]): { spendUsd: number | null; spendStatus: Snapshot['spend_status']; unpricedCalls?: number } {
  let amount = 0;
  let known = false;
  let incomplete = false;
  let unpricedCalls = 0;
  for (const project of projects) {
    unpricedCalls += project.spend_unpriced_calls ?? 0;
    if (typeof project.spend_usd === 'number') { amount += project.spend_usd; known = true; }
    if (project.spend_status === 'partial' || project.spend_status === 'unpriced'
      || project.spend_status === undefined || project.spend_status === 'priced' && project.spend_usd == null) incomplete = true;
  }
  return { spendUsd: (incomplete && amount === 0) || !known ? null : amount,
    spendStatus: incomplete ? 'partial' : known ? 'priced' : 'empty', ...unpricedCalls ? { unpricedCalls } : {} };
}
export const SPEND_ESTIMATE_HINT = {
  zh: '按模型 API 公开价格折算的等价花费，用来比较规模；不是账户实际被扣的钱（订阅或额度计费时可能完全不同）。',
  en: 'An API-price equivalent for comparing scale; not what your account was actually charged (subscriptions or quotas can differ entirely).',
};
