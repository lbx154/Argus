// What the operator sets on a project: its directory, its name, the backend, model and reasoning
// effort of all its roles, and a fresh Manager session; and across projects: the sidebar's pins and archive, kept in $ARGUS_HOME/browser-state.json. A project's record is
// changed where it is held: by the work under way on it, or on disk. Its directory and backend
// change only while nothing is under way, since the calls under way work in them.

import { accessSync, constants, existsSync, mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { modelPriceFor } from '@argus/runtime';
import { DEFAULT_NO_PROGRESS_LIMIT, NO_PROGRESS_MODES, effortOf, modelOf, type NoProgressMode, type Project, type Store } from '../store.js';
import { DEFAULT_QUIET_MINUTES } from '../quiet.js';
import { BACKENDS, ROLES, type Backend } from '../types.js';
import { HttpError, type Handler } from './index.js';
import type { Runs } from './runs.js';
import { BACKEND_LABELS } from './views.js';
import { isRemote } from '../publish.js';

/** The optional API capabilities these routes give the page. */
export const CAPABILITIES = ['project.workdir.v1', 'project.config.v1', 'project.editions.v1'];

/** The settings the page writes: a project has one backend, which every role uses, and one model and
 * effort, which a role uses unless it is given its own (ARGUS_SKILL_<ROLE>_MODEL,
 * ARGUS_SKILL_<ROLE>_REASONING_EFFORT; '' takes the project's again). A model or effort is the backend's own word for it; '' or `auto`, the backend's default. */
const SETTINGS: Record<string, (work: Project, value: string) => void> = {
  // A backend session is the backend's own: every role starts afresh on another.
  ARGUS_SKILL_RUNNER_BACKEND: (work, backend) => {
    if (!BACKENDS.includes(backend as Backend)) throw new HttpError(400, `the backend must be one of ${BACKENDS.join(', ')}`, 'invalid_backend');
    if (backend !== work.backend) {
      Object.assign(work, { backend, sessions: {}, model: null, modelAutomatic: true });
      // A role's own model is one of the backend it was chosen on.
      delete work.models;
    }
  },
  ARGUS_SKILL_MODEL: (work, model) => { work.model = model || null; work.modelAutomatic = !model; },
  // Tokens of context past which a session is replaced by a fresh one; '' never replaces it.
  ARGUS_SKILL_FRESH_SESSION_TOKENS: (work, tokens) => {
    if (!tokens) { delete work.freshAt; return; }
    const value = /^\d+$/.test(tokens) ? Number(tokens) : NaN;
    if (!(value >= 20000)) throw new HttpError(400, `ARGUS_SKILL_FRESH_SESSION_TOKENS is a whole number of tokens, at least 20000: ${tokens}`, 'invalid_fresh_session_tokens');
    work.freshAt = value;
  },
  ARGUS_SKILL_NO_PROGRESS_TURNS: (work, turns) => {
    if (!turns) { delete work.noProgressLimit; return; }
    const value = /^\d+$/.test(turns) ? Number(turns) : NaN;
    if (!Number.isSafeInteger(value) || value < 1) throw new HttpError(400, 'ARGUS_SKILL_NO_PROGRESS_TURNS must be a positive whole number', 'invalid_no_progress_turns');
    work.noProgressLimit = value;
  },
  ARGUS_SKILL_NO_PROGRESS_MODE: (work, mode) => {
    if (!mode) { delete work.noProgressMode; return; }
    if (!NO_PROGRESS_MODES.includes(mode as NoProgressMode)) throw new HttpError(400, 'ARGUS_SKILL_NO_PROGRESS_MODE must be off, warn or pause', 'invalid_no_progress_mode');
    work.noProgressMode = mode as NoProgressMode;
  },
  // Minutes a turn may show nothing new before Argus says so; 0 never does. A week is the most.
  ARGUS_SKILL_QUIET_MINUTES: (work, minutes) => {
    if (!minutes) { delete work.quietMinutes; return; }
    const value = /^\d+$/.test(minutes) ? Number(minutes) : NaN;
    if (!(value <= 10_080)) throw new HttpError(400, 'ARGUS_SKILL_QUIET_MINUTES is a whole number of minutes up to 10080, or 0 for no warning', 'invalid_quiet_minutes');
    work.quietMinutes = value;
  },
  // Where Argus pushes the workspace's branches and its page of the work: a GitHub owner/repo or a git URL; '' nowhere.
  ARGUS_PUBLISH_REMOTE: (work, remote) => {
    if (!remote) { delete work.publish; return; }
    if (!isRemote(remote)) throw new HttpError(400, `ARGUS_PUBLISH_REMOTE is a GitHub owner/repo or a git URL: ${remote}`, 'invalid_publish_remote');
    work.publish = remote;
  },
  ARGUS_SKILL_REASONING_EFFORT: (work, effort) => {
    if (effort) work.effort = effort;
    else delete work.effort;
  },
  ...Object.fromEntries(ROLES.map(role => [`ARGUS_SKILL_${role.toUpperCase()}_REASONING_EFFORT`, (work: Project, effort: string): void => {
    const efforts = { ...work.efforts };
    if (effort) efforts[role] = effort;
    else delete efforts[role];
    if (Object.keys(efforts).length) work.efforts = efforts;
    else delete work.efforts;
  }])),
  // The role's session goes on with the new model, as the project's does when its model changes.
  ...Object.fromEntries(ROLES.map(role => [`ARGUS_SKILL_${role.toUpperCase()}_MODEL`, (work: Project, model: string): void => {
    const models = { ...work.models };
    if (model) models[role] = model;
    else delete models[role];
    if (Object.keys(models).length) work.models = models;
    else delete work.models;
  }])),
};

/** The directory a request names, `~` for home, made if it is new; '' when it names none. */
export function directory(asked: string): string {
  const expanded = asked.replace(/^~(?=$|\/)/, homedir());
  if (expanded && !isAbsolute(expanded)) throw new HttpError(400, `${asked} is relative; enter an absolute directory path or a path starting with ~/`, 'workdir_relative');
  const path = expanded && resolve(expanded);
  try {
    // Each missing folder in turn, from the nearest that exists: Node's recursive mkdir never returns
    // for a path under /proc. A root that does not exist (a drive, a share) is its own parent.
    const missing: string[] = [];
    for (let dir = path, below = ''; dir !== below && !existsSync(dir); below = dir, dir = dirname(dir)) missing.unshift(dir);
    // Under a file, Windows answers mkdir with ENOENT where POSIX says ENOTDIR: name it the same everywhere.
    const first = missing[0];
    const above = first ? dirname(first) : '';
    if (above && above !== first && existsSync(above) && !statSync(above).isDirectory()) {
      throw new HttpError(400, `${path} cannot be the working directory: ENOTDIR: ${above} is a file, not a directory`, 'workdir_not_directory');
    }
    for (const dir of missing) mkdirSync(dir);
    if (path && !statSync(path).isDirectory()) throw new HttpError(400, `${path} is a file, not a directory`, 'workdir_not_directory');
    if (path) accessSync(path, constants.R_OK | constants.W_OK | constants.X_OK);
  } catch (error) {
    if (error instanceof HttpError) throw error;
    const reason = (error as NodeJS.ErrnoException).code;
    const code = reason === 'EACCES' || reason === 'EPERM' || reason === 'EROFS' ? 'workdir_permission_denied'
      : reason === 'ENOTDIR' ? 'workdir_not_directory' : reason === 'ENOENT' ? 'workdir_parent_missing' : 'invalid_workdir';
    throw new HttpError(400, `${path} cannot be the working directory: ${error instanceof Error ? error.message : String(error)}`, code);
  }
  return path;
}

const MARKS = ['pinned', 'archived', 'followup'];

export function projectRoutes(store: Store, runs: Runs, project: (id: string) => Project): [string, RegExp, Handler][] {
  const edit = (id: string, change: (work: Project) => void, idle = false): void => {
    const { id: sid } = project(id);
    if (idle && runs.live(sid).since !== null) throw new HttpError(409, 'Work is under way on this project: stop it first.', 'work_in_progress');
    runs.edit(sid, change);
  };
  const browserState = join(store.home, 'browser-state.json');
  const kept = (): { organization?: { value: Record<string, Record<string, boolean>>; revision: number } } => {
    try { return JSON.parse(readFileSync(browserState, 'utf8')); } catch { return {}; }
  };

  return [
    ['POST', /^\/api\/projects\/([^/]+)\/workdir$/, async ({ params: [id], body }) => {
      const workdir = directory(String((await body()).workdir ?? ''));
      if (!workdir) throw new HttpError(400, 'workdir must be an existing directory', 'invalid_workdir');
      // A backend session belongs to the directory it worked in: every role starts afresh in the new one.
      edit(id!, work => { if (work.workdir !== workdir) Object.assign(work, { workdir, sessions: {} }); }, true);
      return { ok: true, workdir };
    }],
    ['PATCH', /^\/api\/projects\/([^/]+)$/, async ({ params: [id], body }) => {
      const name = String((await body()).name ?? '').replace(/\s+/g, ' ').trim();
      edit(id!, work => { if (name) work.name = name; else delete work.name; });
      return { ok: true, sid: id, name };
    }],
    ['GET', /^\/api\/projects\/([^/]+)\/config$/, ({ params: [id] }) => {
      const work = project(id!);
      const { backend, model } = work;
      const source = (value: unknown) => value ? 'persisted' : 'default';
      const knob = (name: string, saved: string, fallback = '') => ({ name, group: 'Runtime', value: saved || fallback, source: source(saved), saved, default: fallback, doc: '' });
      return {
        schema_version: 1, generated_at_utc: new Date().toISOString(),
        roles: ROLES.map(role => ({
          role, backend, backend_label: BACKEND_LABELS[backend], backend_source: 'persisted', model: modelOf(work, role) ?? '', model_source: source(modelOf(work, role)),
          reasoning_effort: effortOf(work, role) ?? null, reasoning_effort_source: source(effortOf(work, role)), description: '',
        })),
        operator_knobs: [knob('ARGUS_SKILL_RUNNER_BACKEND', backend), knob('ARGUS_SKILL_MODEL', model ?? ''), knob('ARGUS_SKILL_FRESH_SESSION_TOKENS', work.freshAt ? String(work.freshAt) : ''),
          knob('ARGUS_SKILL_NO_PROGRESS_TURNS', work.noProgressLimit ? String(work.noProgressLimit) : '', String(DEFAULT_NO_PROGRESS_LIMIT)),
          knob('ARGUS_SKILL_NO_PROGRESS_MODE', work.noProgressMode ?? '', 'warn'),
          knob('ARGUS_SKILL_QUIET_MINUTES', work.quietMinutes === undefined ? '' : String(work.quietMinutes), String(DEFAULT_QUIET_MINUTES)), knob('ARGUS_PUBLISH_REMOTE', work.publish ?? '')],
        how_to_change: [], backends: BACKEND_LABELS,
      };
    }],
    // A model tried with a short turn of its own, before the operator picks it.
    ['POST', /^\/api\/projects\/([^/]+)\/model-choices\/probe$/, async ({ params: [id], body }) => {
      const model = String((await body()).model ?? '').trim();
      const { id: sid, backend, workdir, effort } = project(id!);
      const dir = store.dir(sid);
      const started = Date.now();
      const { completed, error } = await runs.standalone(sid, 'probe', {
        backend, role: 'manager', form: 'manager', access: 'read', cwd: workdir, prompt: 'Write to the operator the one word: ok.',
        model, ...effort ? { effort } : {}, callsDir: join(dir, 'calls'), usageFile: join(dir, 'usage.jsonl'),
      }).catch((thrown: unknown) => ({ completed: false, error: thrown instanceof Error ? thrown.message : String(thrown) }));
      return { model, ok: completed, error: completed ? '' : error ?? '', duration_ms: Date.now() - started };
    }],
    ['POST', /^\/api\/projects\/([^/]+)\/config\/set$/, async ({ params: [id], body }) => {
      const { name, value } = await body();
      const set = SETTINGS[String(name ?? '').trim().toUpperCase()];
      if (!set) throw new HttpError(400, `${String(name)} is not a setting of this project: it has one backend for every role, a model and an effort (ARGUS_SKILL_MODEL, ARGUS_SKILL_REASONING_EFFORT), a role's own (ARGUS_SKILL_<ROLE>_MODEL, ARGUS_SKILL_<ROLE>_REASONING_EFFORT), the context past which a session is replaced by a fresh one (ARGUS_SKILL_FRESH_SESSION_TOKENS), the threshold and action for turns without new progress (ARGUS_SKILL_NO_PROGRESS_TURNS, ARGUS_SKILL_NO_PROGRESS_MODE), and where the project is published (ARGUS_PUBLISH_REMOTE)`, 'invalid_setting');
      const given = String(value ?? '').trim();
      const word = /^(auto|default)?$/i.test(given) ? '' : given;
      // Given to the backend's command line as one argument: never an option of its own.
      if (word && !/^\w[\w.:/@+[\]-]*$/.test(word)) throw new HttpError(400, `not a name a backend takes: ${given}`, 'invalid_model');
      edit(id!, work => set(work, word), set === SETTINGS.ARGUS_SKILL_RUNNER_BACKEND);
      // A remote just named gets the project as it stands now, not at the next task.
      if (set === SETTINGS.ARGUS_PUBLISH_REMOTE && word) runs.publish(project(id!).id);
      return { name, value: word };
    }],
    // The models to choose from are those the backend names, and the one set if it names it not;
    // the page takes any other by name.
    ['GET', /^\/api\/projects\/([^/]+)\/model-choices$/, async ({ params: [id] }) => {
      const { backend, model, workdir } = project(id!);
      const offered = await runs.callAgent.models?.(backend, workdir) ?? [];
      const named = model && !offered.some(row => row.model === model) ? [...offered, { model, default: false }] : offered;
      return {
        backend,
        options: named.map(row => {
          const price = modelPriceFor(row.model);
          return { model: row.model, default: row.default, price: price && { input: price.input_usd_per_mtok, output: price.output_usd_per_mtok } };
        }),
      };
    }],
    // The Manager's next turn starts a new session; the record it reads stays as it is.
    ['POST', /^\/api\/projects\/([^/]+)\/reset$/, ({ params: [id] }) => {
      edit(id!, work => { delete work.sessions.manager; });
      return { ok: true };
    }],
    ['GET', /^\/api\/browser-state\/organization$/, () => kept().organization ?? { value: {}, revision: 0 }],
    ['POST', /^\/api\/browser-state\/organization$/, async ({ body }) => {
      const { sid, field, value } = await body();
      const { id } = project(String(sid));
      if (!MARKS.includes(String(field)) || typeof value !== 'boolean') throw new HttpError(400, `a mark is one of ${MARKS.join(', ')}, true or false`, 'invalid_request');
      const state = kept();
      const { value: marks, revision } = state.organization ?? { value: {}, revision: 0 };
      marks[id] = { pinned: false, archived: false, followup: false, ...marks[id], [String(field)]: value };
      state.organization = { value: marks, revision: revision + 1 };
      writeFileSync(`${browserState}.tmp`, JSON.stringify(state));
      renameSync(`${browserState}.tmp`, browserState);
      return state.organization;
    }],
  ];
}
