// Each role's prompt: its rules (prompts/<role>.md) first, the same for
// every turn, then what this turn is about. A resumed session already holds the rules, so it is
// sent only what is new. What each hand-off field means is in the form's own schema, not here.

import { lstatSync, mkdirSync, readdirSync, readFileSync, statfsSync, statSync, writeFileSync } from 'node:fs';
import { availableParallelism, cpus, loadavg, totalmem } from 'node:os';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { KEPT, type HandOff, type Role } from './types.js';
import type { Note, Project, Store, Task } from './store.js';
import { NO_FORM } from './agent/handoff.js';
import { UNSANDBOXED_WARNING, unsandboxedReason } from './agent/sandbox.js';
import { isCheckout, WORKTREES } from './worktrees.js';
import { lettersOn } from './letters.js';
import { packSetups } from './packSetup.js';
import { costWords, type Spending } from './spending.js';

export const NAMES: Record<Note['from'], string> = {
  manager: 'Manager', planner: 'Planner', engineer: 'Engineer', reviewer: 'Reviewer', operator: 'operator',
};

/** The skill library: a folder each, whose SKILL.md says in its front matter what the skill is for,
 * as Codex, Claude Code and others write a skill. Argus's own ship in the package, and an upgrade
 * replaces them; installed packs are read-only beside them. The roles and the operator keep theirs under the state root's skills/, listed
 * beside Argus's, a name shared or not. */
export const SKILLS = fileURLToPath(new URL('../skills', import.meta.url));
export const SKILL = 'SKILL.md';
/** Where the team's skills and wiki live: $ARGUS_SHARED, so that state roots that never meet (an
 * experiment each, say) learn together; unset, the state root itself. */
export const sharedHome = (home: string): string => resolve(process.env.ARGUS_SHARED || home);
/** The team's skills/, made when missing so that a role can write there. */
export function skillsHome(home: string): string {
  const dir = resolve(sharedHome(home), 'skills');
  mkdirSync(dir, { recursive: true });
  return dir;
}
/** The team's tools/: commands any role runs by name, on the PATH of every call. */
export function toolsHome(home: string): string {
  const dir = resolve(sharedHome(home), 'tools');
  mkdirSync(dir, { recursive: true });
  return dir;
}
/** Each team tool's name and what it is for: an executable regular file (never a link), described by
 * the first comment after its shebang. */
export const tools = (home: string): (readonly [string, string])[] => readdirSync(toolsHome(home)).sort().flatMap(name => {
  const file = resolve(toolsHome(home), name);
  const stat = lstatSync(file);
  if (!stat.isFile() || (process.platform !== 'win32' && !(stat.mode & 0o111))) return [];
  const head = readFileSync(file, 'utf8').slice(0, 4096).split(/\r?\n/).slice(0, 6);
  if (process.platform === 'win32' && !head[0]?.startsWith('#!') && !/\.(cmd|bat|exe)$/i.test(name)) return [];
  const said = head.map(line => /^\s*(?:#|\/\/)\s*(?!!)(.+)$/.exec(line)?.[1]?.trim()).find(Boolean) ?? '';
  return [[name, said] as const];
});
export const WIKI_INDEX = 'INDEX.md';
/** A wiki page longer than this is read whole by no one: it is split by topic before more goes in. */
export const WIKI_PAGE_LIMIT = 16_000;
/** The wiki's pages as a reader meets them: each with its length, which no one sees from its name. */
function pages(home: string): string {
  const dir = wikiHome(home);
  const found = readdirSync(dir).filter(name => name.endsWith('.md') && name !== WIKI_INDEX).sort()
    .map(name => {
      const text = readFileSync(resolve(dir, name), 'utf8');
      return `${name} (${text.split('\n').length} lines${Buffer.byteLength(text) > WIKI_PAGE_LIMIT ? ', too long: split it by topic before adding to it' : ''})`;
    });
  return found.length ? ` Its pages: ${found.join(', ')}.` : '';
}

/** The library as the Manager's look at the team shows it: pages past the limit, and what changed since a time. */
export function libraryState(home: string, since: number): { long: string[]; changed: string[] } {
  const wiki = wikiHome(home);
  const long = readdirSync(wiki).filter(name => name.endsWith('.md')).flatMap(name => {
    const size = statSync(resolve(wiki, name)).size;
    return size > WIKI_PAGE_LIMIT ? [`wiki/${name} (${Math.round(size / 1000)} KB)`] : [];
  });
  const changed: string[] = [];
  const newer = (path: string): boolean => (lstatSync(path, { throwIfNoEntry: false })?.mtimeMs ?? 0) > since;
  for (const name of readdirSync(wiki)) if (name.endsWith('.md') && newer(resolve(wiki, name))) changed.push(`wiki/${name}`);
  for (const [name, dir] of skills(home)) if (dir.startsWith(skillsHome(home)) && newer(resolve(dir, SKILL))) changed.push(`skill ${name}`);
  for (const [name] of tools(home)) if (newer(resolve(toolsHome(home), name))) changed.push(`tool ${name}`);
  return { long, changed };
}
/** The team's wiki/: what earlier work learned that no script runs, a page a topic, under one index. */
export function wikiHome(home: string): string {
  const dir = resolve(sharedHome(home), 'wiki');
  mkdirSync(dir, { recursive: true });
  const index = resolve(dir, WIKI_INDEX);
  if (!lstatSync(index, { throwIfNoEntry: false })) writeFileSync(index, '# Wiki\n\nWhat earlier work learned that a later task would need and no script can run: one page a topic, each listed here in one line.\n');
  return dir;
}
/** The state root's skill-packs/, where the operator installs packs; made when missing. */
export function packsHome(home: string): string {
  const dir = resolve(home, 'skill-packs');
  mkdirSync(dir, { recursive: true });
  return dir;
}
/** Each skill's name and folder, Argus's first: a directory of its own holding a SKILL.md of its
 * own, never a link, so that what a role writes there cannot bring in a file from elsewhere. */
export const skills = (home: string): (readonly [string, string])[] => [SKILLS, packsHome(home), skillsHome(home)].flatMap(root => readdirSync(root)
  .map(name => [name, resolve(root, name)] as const)
  .filter(([, dir]) => lstatSync(dir).isDirectory() && lstatSync(resolve(dir, SKILL), { throwIfNoEntry: false })?.isFile()));
/** What a skill is for: the description in its SKILL.md's front matter, plain, quoted or folded. */
export function purpose(dir: string, key = 'description'): string {
  const matter = /^---\r?\n([\s\S]*?)\r?\n---/.exec(readFileSync(resolve(dir, SKILL), 'utf8'))?.[1] ?? '';
  const escaped = key.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const match = new RegExp(`^${escaped}:[ \\t]*(.*)$`, 'm').exec(matter);
  if (!match) return '';
  const said = match[1]!.trim();
  if (/^[>|][-+]?$/.test(said)) {
    const lines: string[] = [];
    for (const line of matter.slice(match.index + match[0].length).split(/\r?\n/).slice(1)) {
      if (line.trim() && !/^[ \t]/.test(line)) break;
      if (line.trim()) lines.push(line.trim());
    }
    return lines.join(' ');
  }
  try { if (said.startsWith('"')) return String(JSON.parse(said)); } catch { /* as written */ }
  return said.replace(/^'(.*)'$/, '$1');
}

const rules = (name: Role): string => readFileSync(new URL(`../prompts/${name}.md`, import.meta.url), 'utf8').trim();
const section = (title: string, body: string): string => `## ${title}\n${body}`;
const join = (...parts: (string | false | null)[]): string => parts.filter(Boolean).join('\n\n');

/** A role's standing instructions and the work's locations, session lifetime, date and machine. */
export const instructions = (role: Role, project: Project, store: Store): string =>
  join(rules(role), where(project, store, role));

function where(project: Project, store: Store, role: Role): string {
  const library = skillsHome(store.home);
  return section('Where things are', [
    `Workspace: ${project.workdir}`,
    role !== 'engineer' && 'Your role is read-only in the workspace. Hand file changes to the Engineer on this team, including saving an answer you already have. Ask for write access only if the Engineer also lacks it.',
    unsandboxedReason ? UNSANDBOXED_WARNING : process.platform === 'linux' && 'In the sandbox, ~ is private to your working folder and /tmp to this CLI (~/.cache is shared): put environments, toolchains and files you make that another task or session needs inside the workspace.',
    `Argus's record of this project: ${store.dir(project.id)} (PROGRESS.md where the work stands, rebuilt from the rest; project.json holds the tasks and their state; events.jsonl every letter)`,
    project.chief && `You work for the operator across all their projects. Every project's record is in ${resolve(store.home, 'projects')}/<id>/, this one's among them: read them; only a project's own team changes it. The operator knows them by name:`,
    ...project.chief ? everyProject(store, project.id) : [],
    project.repeat && `Each day at ${project.repeat.at} UTC Argus sends this project the operator's message: ${project.repeat.text}`,
    project.every && `Every ${project.every.hours} hours (counted from midnight UTC) Argus sends this project the operator's message: ${project.every.text}`,
    project.onRest && `When another project's work comes to rest, Argus sends you the operator's message, with that project and how it rests: ${project.onRest}`,
    role === 'planner' && isCheckout(project.workdir) && `A task that begins while another task works in the workspace works in a git worktree of its own, under ${WORKTREES}/, so tasks side by side do not overwrite each other's files.`,
    `Skills (Argus's own, those installed in ${packsHome(store.home)}, then the team's in ${library}):`,
    ...skills(store.home).map(([name, dir]) => `- ${name}: ${purpose(dir)} (${resolve(dir, SKILL)})`),
    `The team's tools, commands on your PATH (${toolsHome(store.home)}):`,
    ...tools(store.home).map(([name, said]) => `- ${name}${said ? `: ${said}` : ''}`),
    `The team's wiki, what earlier work in every project learned that no script runs (facts, pitfalls, routes that failed and why): ${resolve(wikiHome(store.home), WIKI_INDEX)}. Read the index, and the pages on what your work touches; the learning skill says how to add to it.${pages(store.home)}`,
    KEPT.includes(project.backend)
      ? `Your session stays open between your turns: what you start in the background runs on after your turn ends, till your task closes (the Manager's and the Planner's, till the project's work comes to rest).${role === 'reviewer' ? ' On a task you are one Reviewer from its first look to its last review: what you saw and said before is yours to build on.' : ''}`
      : 'Your session ends with each turn, and everything you started with it.',
    lettersOn() && (unsandboxedReason && role !== 'engineer' && project.backend !== 'codex'
      ? 'You have no command tool to send letters during this turn. Include your findings in your hand-off.'
      : letters(role)),
    ...packSetups(store.home).map(pack => pack.state === 'ready'
      ? `The ${pack.name} pack's tools are installed in ${pack.home}; what its setup set for your commands is in ${resolve(pack.home, 'env')} (already in your environment). Every role and session sees them at that path: use them there, and never copy them into the workspace.`
      : `The ${pack.name} pack's setup ${pack.state === 'failed' ? 'failed' : 'has not finished'}: its tools are not installed. Its output: ${pack.log}.`),
    `Today is ${new Date().toISOString().slice(0, 10)} (UTC).`,
    machine(project.workdir),
  ].filter(Boolean).join('\n'));
}

/** The other projects as the chief is told of them, those whose record cannot be read among them. */
function everyProject(store: Store, but: string): string[] {
  const { projects, damaged } = store.scan();
  return [
    ...projects.filter(({ id }) => id !== but).map(other => `- ${other.id}: ${other.name || other.request.split('\n')[0]!.slice(0, 80) || '(no request yet)'}`),
    ...damaged.filter(({ id }) => id !== but).map(({ id, error }) => `- ${id}: ${error}`),
  ];
}

/** How a role writes to others while its turn goes on. */
const letters = (role: Role): string => [
  'You can write to others while your turn goes on, without ending it; they have the letter as they work, and you go on:',
  '  curl -s --data-binary @- "$ARGUS_LETTERS?to=READERS&cc=READERS" <<\'EOF\'',
  '  (the letter)',
  '  EOF',
  `Readers, comma-separated: manager, planner, an open task by its id (its holder reads it)${role === 'engineer'
    ? ', and reviewer: the Reviewer of your task looks now at what your letter asks, beside your work, and writes back into your turn'
    : role === 'reviewer' ? ', and engineer, while the Engineer of your task works on (when you look at their work under way)' : ''}. cc sends a copy, marked as one, the same way; a copy to the Planner waits for its next turn and does not start one. A letter written to the Planner starts a turn of the Planner's: write to it when the plan must change; what you did and delivered, your hand-off already tells it. Your turn still ends with your hand-off.`,
].join('\n');

/** The machine the work runs on, as far as Argus knows it: a sandboxed role sees neither the
 * workspace's disk nor the team's processes, so the disk is said here. */
function machine(workdir: string): string {
  const count = cpus().length;
  const available = availableParallelism();
  const limit = available < count ? `${available} logical CPUs available to this process, host has ` : '';
  const load = loadavg()[0]!;
  const gpus = process.env.CUDA_VISIBLE_DEVICES;
  const gib = (blocks: number, size: number): number => Math.round(blocks * size / 2 ** 30);
  let disk = '';
  try { const { bavail, blocks, bsize } = statfsSync(workdir); disk = `; the workspace's disk: ${gib(bavail, bsize)} GiB free of ${gib(blocks, bsize)}`; } catch { /* no workspace yet */ }
  return `${limit}${count} logical CPUs (load ${load.toFixed(1)}, about ${Math.max(0, count - load).toFixed(0)} free), ${Math.round(totalmem() / 2 ** 30)} GiB of memory${disk}; project GPUs: CUDA_VISIBLE_DEVICES=${(gpus ?? '(unset)') || '(none)'}.`;
}

export const managerPrompt = (message: string, resumed: boolean): string => resumed ? message : section('Message', message);

/** A turn on the operator's draft alone, whose letter is the draft rewritten. */
export const rewritePrompt = (draft: string): string => join(
  "Rewrite the operator's draft below as one clear paragraph the team can carry out as it stands. Keep the operator's language and intent, and add no requirement they did not state. Your letter, to the operator, is the rewritten paragraph alone: they read it, and send it as their own.",
  section('Draft', draft));

/** A letter to a task that is not open, or closed before its holder read it, back to its writer. */
export const unread = (task: string, letter: string): string => `Your letter to task ${task}, which is not open, was not read:\n${letter}`;

/** Standing instructions changed since a resumed session was given them, ahead of its prompt. */
export const reinstructed = (instructions: string, prompt: string): string =>
  join(section('Your standing instructions, as they now are (they replace those you were given before)', instructions), prompt);

/** A letter as its reader has it: as written, then Argus's own word on the files it names that were left out. */
export const withLeftOut = (letter: string, leftOut: HandOff['leftOut'] = []): string => !leftOut.length ? letter
  : `${letter}\n\n${section('From Argus', `Files named with this letter that cannot be opened in the workspace, and were left out: ${leftOut.map(({ path, why }) => `${path} (${why})`).join(', ')}.`)}`;

/** A letter put into a turn under way. */
/** A letter to the Manager that came while its turn goes on: its letter, when it ends the turn, answers this one too. */
export const steeredPrompt = (text: string): string => section('A letter that came during your turn; your letter answers it too', text);

export const letterPrompt = (from: Note['from'], text: string): string => section(`From the ${NAMES[from]}, during your turn`, text);

/** The Engineer's or Reviewer's turn on `task`, whichever holds it. */
export function taskPrompt(project: Project, task: Task, resumed: boolean): string {
  const note = join(task.note && section(`From the ${NAMES[task.note.from]}`, task.note.text),
    ...(task.unread ?? []).map(({ from, text }) => section(`From the ${NAMES[from]}, since the task's last turn`, text)));
  const frozen = task.holder === 'reviewer' && task.frozen?.last ? section('The candidate, frozen by Argus',
    `Commit ${task.frozen.last} holds the task's files as the Engineer handed them over, uncommitted and new ones included. What changed since the task began: \`git diff --stat ${task.frozen.start} ${task.frozen.last}\`${task.frozen.before && task.frozen.before !== task.frozen.start ? `; since the candidate before: \`git diff --stat ${task.frozen.before} ${task.frozen.last}\`` : ''}; read the files that matter to the result, not every line. The Engineer's letter guides the reading; the change is the evidence.`) : '';
  if (resumed) return join(note, frozen) || 'Continue the task.';
  // How each earlier task ended is in Argus's record, which the workspace may not say.
  const earlier = project.tasks.filter(other => other.status !== 'open')
    .map(({ id, title, note, claim }) => `- ${id} ${title}${claim ? claim.receipt?.outcome === 'accepted' ? ' (established)' : ' (NOT ESTABLISHED)' : ''}${note ? `. Its last word, from the ${NAMES[note.from]}: ${note.text.split('\n')[0]}` : ''}`);
  const beside = project.tasks.filter(other => other.status === 'open' && other !== task).map(({ id, title }) => `- ${id} ${title}`);
  const own = typeof task.place === 'object' ? task.place : null;
  const inWorkspace = project.tasks.filter(other => other.status === 'open' && other !== task && other.place === 'workspace').map(({ id }) => id);
  return join(earlier.length > 0 && section('Earlier tasks', earlier.join('\n')),
    beside.length > 0 && section(own ? 'Running beside it' : 'Running beside it, in the same workspace', beside.join('\n')),
    own && section('Where this task works', `In ${own.dir}, a git worktree of the workspace made from it as it was when the task began (commit ${own.base}, uncommitted and new files included), because ${inWorkspace.length ? `${inWorkspace.join(', ')} works in the workspace itself` : 'another task is open beside it'}. The task's work counts once it is in the workspace, ${project.workdir}: \`git diff ${own.base}\` and \`git status\` in the worktree show what it changed, and settling a conflict with what changed in the workspace meanwhile is part of the task. Whether to bring its changes back to the workspace, and whether to keep the worktree or delete it (\`git worktree remove\`), are the task's to decide.`),
    section(`Task ${task.id}, from the ${NAMES[task.from]}`, task.objective), note, frozen);
}

export function plannerPrompt(project: Project): string {
  const open = new Set(project.tasks.filter(task => task.status === 'open').map(task => task.id));
  const state = (task: Task): string => {
    if (task.status !== 'open') return !task.claim ? 'closed' : task.claim.receipt?.outcome === 'accepted' ? 'established' : 'NOT ESTABLISHED';
    const waits = (task.after ?? []).filter(id => open.has(id));
    return waits.length ? `open, waits for ${waits.join(', ')}` : `open, with the ${NAMES[task.holder]}`;
  };
  const tasks = project.tasks.map(task => `- ${task.id} [${state(task)}] ${task.title}`);
  return join(section('Tasks', [...tasks, `The next task opened is t${project.tasks.length + 1}.`].join('\n')),
    !!project.beside?.length && section('Copies and hand-overs inside your tasks since your last turn', project.beside.join('\n\n')),
    section('Since your last turn', project.inbox.join('\n\n')));
}

/** A letter that reaches the Planner or the Manager from another role. */
export function handedTo(role: Role, task: Task | null, letter: string): string {
  return `From the ${NAMES[role]}${task ? `, on task ${task.id} (${task.title})` : ''}:\n${letter}`;
}

/** A turn that failed beside work that goes on, for the Manager to tell the operator. */
export const heldLetter = (role: Role, task: Task | null, error: string): string =>
  `From Argus: the ${NAMES[role]}'s turn${task ? ` on task ${task.id} (${task.title})` : ''} failed and did not go on by itself. It waits, with whatever waits for it; the rest of the work goes on. The error: ${error}\nWhen you see what the turn needs, write it to ${task ? `task ${task.id} (to: engineer, task: ${task.id})` : 'the Planner'}: your letter sends it on, with your letter, at most twice. Otherwise, or after that, tell the operator in plain words what is held up; any word from them sends it on.`;

/** The work came to rest, and a pack says it is not finished. */
export const unfinishedLetter = (missing: string): string =>
  `From Argus: the work has come to rest, but it is not finished.\n${missing}\nOpen the task that brings what is missing, or tell the Planner. A letter to yourself opens nothing, and an accepted claim is one result, not the end of the work. If the operator ended the work here, or no route is left, tell the operator that it is unfinished and what is missing: Argus then shows it to them as unfinished.`;

/** A turn that starts a fresh session because the old one passed the project's limit of context. */
export const freshSession = (why: number | 'moved', calls: string[], prompt: string): string =>
  `${section('A fresh session', `${why === 'moved' ? 'Your worktree was removed, so the work goes on in the workspace, where your session on it cannot follow' : `Your session on this work had grown to ${why} tokens of context`}, so this turn starts a new one, without its memory. Where the work stands is in the workspace and in your task's notes. Everything the earlier session read, ran, wrote and was told is in its record${calls.length ? `: ${calls.join(', ')}` : ''}. Search it (\`grep -n\`) for what you need, rather than reading it whole.`)}\n\n${prompt}`;

/** The same, when the old session's hand-off had just come back: the new one is told why it runs again. */
export const freshAfterRefusal = (fresh: string, refused: string): string =>
  `${fresh}\n\n${section('Why this turn goes on', `The earlier session's last turn came back to it, and is yours to end:\n${refused}`)}`;

/** What an Engineer's turn is told, as it goes on, when its context passes the project's limit; {context} is filled in. */
export const overflow = (limit: number): string =>
  `From Argus: this session's context is now {context} tokens, past the ${limit} this project allows. Finish the step you are on, write in your task's notes what the next session needs (what is done, what did not work, what is next), and end this turn handing the work to yourself. The next turn starts a fresh session, which can search this one's record.`;

/** The turn that takes over from a session that could not go on. */
export const startedAfresh = (error: string, events: string, prompt: string): string =>
  `${prompt}\n\n${section('You are taking over', `The session that had this work failed twice and could not go on, so this is a new one, without its memory. Its failure: ${error}\nWhat it did is in the working folder; each step it took is in ${events}. Look at what is there before doing anything again. If the failure objects to something in how the work was going, go about that part another way.`)}`;

/** A task that closed with a letter to the Planner, as the Manager has it: the letter as written. */
export function closedTo(from: Role, task: Task, letter: string, pace = ''): string {
  return `Task ${task.id} (${task.title}) closed with the ${NAMES[from]}'s letter to the Planner:\n${letter}${pace ? `\n\n${section('Pace, as Argus measures it', pace)}` : ''}`;
}

/** Argus's own measures of how the team works since the Manager's last look at it, and what the Manager answers. */
export function reviewLetter(look: { hours: number; spent: Spending; pace: string; sentBack: string[]; operator: string[]; closed: string[];
  repeated?: string[]; library?: { long: string[]; changed: string[] } }): string {
  const list = (items: string[]): string => items.length ? items.map(item => `- ${item}`).join('\n') : 'None.';
  const library = look.library && join(
    look.repeated?.length ? `Commands the tasks keep typing, each in three or more tasks (a team tool would save each task the typing and its mistakes):\n${list(look.repeated)}` : null,
    look.library.long.length ? `Wiki pages too long to read whole, to split by topic:\n${list(look.library.long)}` : null,
    `Changed in the library since your last look: ${look.library.changed.length ? look.library.changed.join(', ') : 'nothing'}.`);
  return join(
    `From Argus: a look at how the team works, ${look.hours.toFixed(1)} h and ${costWords(look.spent, 2).replace(/^not known/, 'a cost not known')} since the last one (or since the work began). It is about the team, not the code.${look.spent.unpriced
      ? ' Calls without a price do not count towards the amount that brings this look, so spending alone may bring the next one late, or never.' : ''}`,
    look.pace && section('Pace, as Argus measures it', look.pace),
    section('What Reviewers sent back to the Engineer', list(look.sentBack)),
    section('What the operator said', list(look.operator)),
    section('Tasks closed', look.closed.length ? look.closed.join(', ') : 'None.'),
    library ? section('The team library', library) : null,
    'Answer four things. What did the operator or a Reviewer catch first since your last look, and what rule or check would have let the team catch it itself? '
      + 'Is the work split and run as it should be: a task open for hours with no result, tasks waiting while disjoint work could run beside them, a failure repeated, tools fighting over one resource? '
      + 'What does the library need: a tool for a command the tasks keep typing, a page split, a skill that no longer earns its place? Each is a short task of its own, or a part of the task closest to it. '
      + 'What changes now? Send a change of split or route, and library work, to the Planner; otherwise keep your answer as your note.');
}

/** A hand-over inside a task, which the Planner reads as the work goes, to steer it or the tasks beside it. */
export function copied(from: Role, to: Role, task: Task, letter: string): string {
  return `From the ${NAMES[from]} to the ${NAMES[to]}, on task ${task.id} (${task.title}), as the work goes:\n${letter}`;
}

/** A letter written during a turn, as its readers have it: who wrote it, on which task, to whom, copied to whom. */
export function posted(from: Role, task: Task | null, to: string[], cc: string[], text: string): string {
  const named = (names: string[]) => names.map(name => /^t\d+$/.test(name) ? `task ${name}` : `the ${NAMES[name as Role] ?? name}`).join(', ');
  const on = task ? ` on task ${task.id} (${task.title})` : '';
  return `From the ${NAMES[from]}${on}, as their turn goes on, to ${to.length ? named(to) : '(copies only)'}${cc.length ? `; copied to ${named(cc)}` : ''}:\n${text}`;
}

/** A Reviewer's look at work under way, which the Engineer asked for while going on. */
export function lookPrompt(project: Project, task: Task, look: string, resumed = false): string {
  return join(!resumed && taskPrompt(project, task, false),
    section('The Engineer asks you to look now, while they go on working', look),
    'Your letter reaches the Engineer as they work: what you see that they should know now. It is not your review of their delivery, which comes when they hand it over.');
}

/** `told`: the tasks whose letters in the refused form are delivered all the same. */
export function refusedPrompt(reason: string, told: string[] = []): string {
  // A reply longer than the model can write in one turn loses its end, the form with it, and the backend says nothing.
  const cut = reason === NO_FORM
    ? '\nIf you did end with it, your reply was cut off: a reply longer than your model can write in one turn loses its end. Hand off a short letter. Put long text in a file and name it, or send it in parts over several turns, each ending with the form.'
    : '';
  const delivered = told.length ? `${reason.endsWith('.') ? '' : '.'} Your letters to ${told.join(', ')} are delivered: leave them out` : '';
  return `Argus refused your hand-off: ${reason}${cut}${delivered}\nEnd your turn with the form again, corrected.`;
}

export function answered(question: string, answer: string): string {
  return `You asked the operator: ${question}\nThey answered: ${answer}`;
}
