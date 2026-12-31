// A turn that has gone quiet: still open, with nothing new to show for a while. It may be a long
// proof or a hang, and Argus cannot tell which, so it only says so: nothing is stopped or retried.
//
// New is a file edit, a step or a tool's answer not seen before in the turn, anything a command
// prints as it runs, and the words the role is writing. The same answer again is not: a role that
// asks a silent command how it is doing every three minutes gets the same words back for hours.

import { createHash } from 'node:crypto';
import type { Role, Step } from './types.js';
import { NAMES } from './prompts.js';

/** Half an hour: in the runs it was chosen from, no turn that finished went longer than 22 minutes with nothing new. */
export const DEFAULT_QUIET_MINUTES = 30;
/** The longest wait a timer takes. */
const LONGEST = 2 ** 31 - 1;
/** How many steps and answers are remembered. */
const REMEMBERED = 256;

export interface Quiet {
  /** Whole minutes since the turn last showed something new. */
  minutes: number;
  /** The last thing the role did that Argus records as a step. */
  doing?: Step;
  /** The last line a command printed. */
  output?: string;
}

const clip = (text: string): string => text.length > 200 ? `${text.slice(0, 199)}…` : text;

/** The last line with a word or number in it: a compiler ends on a row of carets. */
function lastLine(text: string): string | undefined {
  const line = text.slice(-4000).replace(/\x1b\[[0-9;?]*[A-Za-z]/g, '').split(/[\r\n]+/).filter(line => /[\p{L}\p{N}]/u.test(line)).at(-1);
  return line === undefined ? undefined : clip(line.trim());
}

export class QuietWatch {
  private last = Date.now();
  /** How long a silence must be to be told of. It doubles with each warning, so that a turn has few however long it runs. */
  private next: number;
  private timer: ReturnType<typeof setTimeout> | undefined;
  private readonly seen = new Set<string>();
  private doing: Step | undefined;
  /** The end of what commands printed as they ran; and the last line of a tool's answer, for a backend that shows no more. */
  private printed = '';
  private answered: string | undefined;

  constructor(after: number, private readonly warn: (quiet: Quiet) => void) {
    this.next = after;
    this.wait();
  }

  private wait(): void {
    this.timer = setTimeout(() => {
      const quiet = Date.now() - this.last;
      if (quiet >= this.next) {
        while (this.next <= quiet) this.next *= 2;
        const output = lastLine(this.printed) ?? this.answered;
        this.warn({ minutes: Math.floor(quiet / 60_000), ...this.doing ? { doing: this.doing } : {}, ...output !== undefined ? { output } : {} });
      }
      this.wait();
    }, Math.min(this.last + this.next - Date.now(), LONGEST));
  }

  private unseen(text: string): boolean {
    const key = createHash('sha256').update(text).digest('base64');
    const known = this.seen.delete(key);
    this.seen.add(key);
    if (this.seen.size > REMEMBERED) this.seen.delete(this.seen.values().next().value!);
    return !known;
  }

  step(step: Step): void {
    // A thought says little of what is running.
    if (step.kind !== 'thought') this.doing = { kind: step.kind, text: clip(step.text.trim()) };
    if (this.unseen(`${step.kind} ${step.text}`) || step.kind === 'edit') this.last = Date.now();
  }

  /** `live`: printed by a command as it runs. Otherwise a tool's answer, which can be one already given. */
  output(text: string, live: boolean): void {
    if (!text) return;
    if (live) this.printed = (this.printed + text).slice(-4000);
    else if (!this.unseen(text)) return;
    else this.answered = lastLine(text) ?? this.answered;
    this.last = Date.now();
  }

  words(words: string): void {
    if (words) this.last = Date.now();
  }

  end(): void {
    clearTimeout(this.timer);
  }
}

const DOING: Record<Step['kind'], string> = { command: 'Last command', edit: 'Last file changed', message: 'Last message', thought: 'Last thought' };

/** The warning as the record keeps it. */
export function quietText(role: Role, task: string | undefined, { minutes, doing, output }: Quiet): string {
  return [
    `The ${NAMES[role]}${task ? ` on ${task}` : ''} has shown nothing new for ${minutes} minutes. It may be a long computation or a hang.`,
    ...doing ? [`${DOING[doing.kind]}: ${doing.text}`] : [],
    ...output ? [`Last output: ${output}`] : [],
    'The turn is still open; nothing was stopped.',
  ].join('\n');
}
