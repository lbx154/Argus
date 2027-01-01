// Files over HTTP: the web cockpit's own build, and a project's results. A result is a file of
// the workdir the work created or changed; nothing is read out of what a role wrote in prose. A
// result the Manager delivers is kept as it was then, its text files copied into the project's
// delivered/, so that what a later delivery changed can be shown.

import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { closeSync, constants, mkdirSync, openSync, readdirSync, readFileSync, readSync, realpathSync, rmSync, statSync, writeFileSync, type Stats } from 'node:fs';
import { open } from 'node:fs/promises';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { basename, extname, isAbsolute, join, posix, relative, resolve, sep } from 'node:path';
import type { ArtifactInfo, ArtifactKind, DeliverySnapshot } from '@argus/contracts';
import type { Project } from '../store.js';

const TYPES: Record<string, [ArtifactKind, string]> = {
  '.html': ['html', 'text/html; charset=utf-8'], '.htm': ['html', 'text/html; charset=utf-8'],
  '.js': ['text', 'text/javascript; charset=utf-8'], '.mjs': ['text', 'text/javascript; charset=utf-8'],
  '.css': ['text', 'text/css; charset=utf-8'], '.md': ['markdown', 'text/markdown; charset=utf-8'],
  '.json': ['json', 'application/json'], '.webmanifest': ['json', 'application/manifest+json'],
  '.csv': ['table', 'text/csv; charset=utf-8'], '.tsv': ['table', 'text/tab-separated-values; charset=utf-8'],
  '.svg': ['image', 'image/svg+xml'], '.png': ['image', 'image/png'], '.jpg': ['image', 'image/jpeg'], '.jpeg': ['image', 'image/jpeg'],
  '.gif': ['image', 'image/gif'], '.webp': ['image', 'image/webp'], '.ico': ['image', 'image/x-icon'],
  '.pdf': ['pdf', 'application/pdf'], '.mp3': ['audio', 'audio/mpeg'], '.wav': ['audio', 'audio/wav'],
  '.mp4': ['video', 'video/mp4'], '.webm': ['video', 'video/webm'],
  // A robot or a mesh, which the cockpit opens in 3D; the files it names are read by modelAssets.
  '.urdf': ['model', 'application/xml'], '.stl': ['model', 'model/stl'], '.obj': ['model', 'model/obj'],
  '.dae': ['model', 'model/vnd.collada+xml'], '.glb': ['model', 'model/gltf-binary'], '.gltf': ['model', 'model/gltf+json'],
  '.woff2': ['binary', 'font/woff2'], '.woff': ['binary', 'font/woff'], '.ttf': ['binary', 'font/ttf'], '.wasm': ['binary', 'application/wasm'],
};
const PREVIEW_BYTES = 128 * 1024;
const LISTED = 200;
/** The most a text result holds to be edited in the page, or copied as delivered. */
export const TEXT_LIMIT = 512 * 1024;
/** The copies kept of each delivered file, the newest. */
const COPIES = 10;

export function typeOf(file: string, path = file): [ArtifactKind, string] {
  const ext = extname(path).toLowerCase();
  return TYPES[ext] ?? (looksText(file) ? ['text', 'text/plain; charset=utf-8'] : ['binary', 'application/octet-stream']);
}

/** A file's first `bytes`, read without the rest: a result may be a checkpoint of gigabytes. */
function head(file: string, bytes: number): Buffer {
  const fd = openSync(file, 'r');
  try {
    const buffer = Buffer.alloc(bytes);
    return buffer.subarray(0, readSync(fd, buffer, 0, bytes, 0));
  } finally { closeSync(fd); }
}

/** Whether a file reads as text by its first bytes: UTF-8, without a NUL. */
function looksText(file: string): boolean {
  try {
    const read = head(file, 8192);
    new TextDecoder('utf-8', { fatal: true }).decode(read, { stream: true });
    return !read.includes(0);
  } catch { return false; }
}

/** The file, or the part a `Range: bytes=` header asks for (PDF.js reads by ranges). */
export async function sendFile(request: IncomingMessage, response: ServerResponse, file: string, headers: Record<string, string>): Promise<void> {
  let handle;
  let stat: Stats;
  try {
    handle = await open(file, constants.O_RDONLY | constants.O_NONBLOCK);
    stat = await handle.stat();
  } catch (error) {
    await handle?.close();
    if (response.destroyed) return;
    const { code } = error as NodeJS.ErrnoException;
    const missing = code === 'ENOENT' || code === 'ENOTDIR';
    response.writeHead(missing ? 404 : 500, { 'cache-control': 'no-store', 'content-type': 'text/plain; charset=utf-8' })
      .end(missing ? 'Not Found' : 'Could not read the file.');
    return;
  }
  if (response.destroyed || !stat.isFile()) {
    await handle.close();
    if (!response.destroyed) response.writeHead(404).end();
    return;
  }
  const { size } = stat;
  const range = /^bytes=(\d*)-(\d*)$/.exec(request.headers.range ?? '');
  const partial = Boolean(range?.[1] || range?.[2]);
  let [start, end] = [0, size - 1];
  if (range && partial) {
    start = range[1] ? Number(range[1]) : Math.max(0, size - Number(range[2]));
    if (range[1] && range[2]) end = Math.min(Number(range[2]), size - 1);
    if (start > end) {
      await handle.close();
      response.writeHead(416, { 'content-range': `bytes */${size}` }).end();
      return;
    }
  }
  const length = Math.max(0, end - start + 1);
  const fileHeaders = {
    ...headers, 'accept-ranges': 'bytes', 'content-length': String(length),
    ...(partial ? { 'content-range': `bytes ${start}-${end}/${size}` } : {}),
  };
  const status = partial ? 206 : 200;
  if (request.method === 'HEAD' || size === 0) {
    await handle.close();
    response.writeHead(status, fileHeaders).end();
    return;
  }
  const stream = handle.createReadStream({ start, end });
  response.once('close', () => stream.destroy());
  stream.once('error', () => response.destroy());
  stream.once('end', () => {
    if (stream.bytesRead === length) response.end();
    else response.destroy();
  });
  response.writeHead(status, fileHeaders);
  stream.pipe(response, { end: false });
}

/** A file under `root` by its path there; null outside it, hidden, or not a file. */
export function under(root: string, path: string): { file: string; path: string; stat: Stats } | null {
  let file: string;
  try {
    // The names the file system keeps: on Windows a hidden file's short name (HIDDEN~1) is not hidden.
    root = realpathSync.native(root);
    file = realpathSync.native(resolve(root, path));
  } catch { return null; }
  const inside = relative(root, file);
  if (!inside || inside.startsWith('..') || isAbsolute(inside) || inside.split(sep).some(part => part.startsWith('.'))) return null;
  const stat = statSync(file, { throwIfNoEntry: false });
  return stat?.isFile() ? { file, path: inside.split(sep).join('/'), stat } : null;
}

/** Why `under` gives no file for a path, in a word for the record. It only names the refusal: what may be
 * served is `under`'s to say. A path that leads to nothing is judged as written; a folder is no file: missing. */
export type Unopened = 'missing' | 'hidden' | 'outside';
export function unopened(root: string, path: string): Unopened {
  const roots = [resolve(root)];
  let file = resolve(root, path);
  try { roots.push(realpathSync.native(root)); } catch { /* no workspace to be in: judged as written */ }
  try { file = realpathSync.native(file); } catch { /* not there */ }
  const inside = roots.map(from => relative(from, file)).find(way => way !== '..' && !way.startsWith(`..${sep}`) && !isAbsolute(way));
  return inside === undefined ? 'outside' : inside.split(sep).some(part => part.startsWith('.')) ? 'hidden' : 'missing';
}

/** A file's text; null when it cannot be read, is not UTF-8, or holds a NUL, as binary files do. */
export function textOf(file: string): string | null {
  try {
    const text = new TextDecoder('utf-8', { fatal: true }).decode(readFileSync(file));
    return text.includes('\0') ? null : text;
  } catch { return null; }
}

/** The copy kept of a delivered file by its version; null when there is none. */
export const kept = (dir: string, version: string): string | null =>
  /^[0-9a-f]{32}$/.test(version) ? textOf(join(dir, 'delivered', version)) : null;

/** The copy a delivery kept of a text file; null once it is gone. */
export function atDelivery(dir: string, { path, version }: DeliverySnapshot): ReturnType<typeof under> {
  const file = join(dir, 'delivered', version);
  const stat = /^[0-9a-f]{32}$/.test(version) ? statSync(file, { throwIfNoEntry: false }) : undefined;
  return stat?.isFile() ? { file, path, stat } : null;
}

/** Each file of a result the Manager delivers, as it is now. A text file is copied into `dir`'s
 * delivered/ under a new version, unless it is the same as its last copy, whose version it keeps;
 * past ten copies of a file, the oldest is deleted. A file too large or not text is named by its
 * size and time and not copied; a path that names no result is left out. */
export function keep(project: Project, dir: string, paths: string[]): DeliverySnapshot[] {
  return paths.flatMap((path): DeliverySnapshot[] => {
    try {
      const found = under(project.workdir, path);
      if (!found) return [];
      const { size, mtimeMs } = found.stat;
      const text = size <= TEXT_LIMIT ? textOf(found.file) : null;
      if (text === null) return [{ path, version: `${size}:${mtimeMs}`, size, stored: false }];
      const versions = (project.delivered ??= {})[path] ??= [];
      let version = versions.at(-1);
      if (version === undefined || kept(dir, version) !== text) {
        version = randomUUID().replaceAll('-', '');
        mkdirSync(join(dir, 'delivered'), { recursive: true });
        writeFileSync(join(dir, 'delivered', version), text);
        versions.push(version);
        for (const old of versions.splice(0, versions.length - COPIES)) rmSync(join(dir, 'delivered', old), { force: true });
      }
      return [{ path, version, size, stored: true }];
    } catch { return []; }
  });
}

/** A result's name: its main file's own title, a Markdown heading or an HTML title, else the file's name. */
export function titleOf(project: Project, path: string): string {
  const found = under(project.workdir, path);
  const text = found && found.stat.size <= TEXT_LIMIT ? textOf(found.file) ?? '' : '';
  const own = /\.(md|markdown)$/i.test(path) ? /^#{1,6}\s+(.+)$/m.exec(text)?.[1]
    : /\.html?$/i.test(path) ? /<title[^>]*>([^<]*)<\/title>/i.exec(text)?.[1] : undefined;
  return own?.trim() || basename(path);
}

export function artifactInfo(found: { file: string; path: string; stat: Stats }, preview = false): ArtifactInfo {
  const [kind, mime] = typeOf(found.file, found.path);
  const info: ArtifactInfo = {
    path: found.path, name: basename(found.path), kind, mime,
    size: found.stat.size, mtime: found.stat.mtimeMs / 1000,
  };
  if (!preview || !['text', 'markdown', 'json', 'table', 'html'].includes(kind)) return info;
  const text = head(found.file, PREVIEW_BYTES).toString('utf8');
  return { ...info, preview: text, truncated: found.stat.size > PREVIEW_BYTES };
}

/** Git run outside the sandbox on a repository the roles write: it changes nothing, and runs
 * none of the programs the repository's own config or attributes name (an fsmonitor, a filter, a
 * diff driver, a signature check), nor goes into a submodule, whose config is the roles' too. */
export const SAFE_GIT = ['--no-optional-locks', '-c', 'core.fsmonitor=false', '-c', 'log.showSignature=false'];
/** Git's environment: the repository is the one the directory is in, never one the server's own
 * environment names; and no transport, so a partial clone fetching what it lacks runs no program
 * its config names (an upload-pack, an `ext::` remote). */
export const GIT_ENV = { ...Object.fromEntries(Object.entries(process.env).filter(([name]) => !/^GIT_(DIR|WORK_TREE|INDEX_FILE|COMMON_DIR)$/.test(name))),
  GIT_ALLOW_PROTOCOL: '' };

/** What a build or a cache writes, and what is hidden. */
const unlisted = (name: string): boolean => name.startsWith('.') || name === 'node_modules' || name === '__pycache__';

/** The files under `root` changed since `since` (epoch ms), newest first: the LISTED newest. In a
 * git repository, those git lists, tracked or not ignored; elsewhere, those six folders deep. None
 * hidden, in node_modules or __pycache__. */
export function changed(root: string, since = 0): { file: string; path: string; stat: Stats }[] {
  // A workdir moved or deleted lists nothing.
  if (!statSync(root, { throwIfNoEntry: false })?.isDirectory()) return [];
  const git = spawnSync('git', [...SAFE_GIT, 'ls-files', '-z', '--cached', '--others', '--exclude-standard'],
    { cwd: root, env: GIT_ENV, encoding: 'utf8', maxBuffer: 1 << 28, timeout: 10_000 });
  const walk = (dir: string, depth: number): string[] => readdirSync(join(root, dir), { withFileTypes: true }).flatMap(entry => {
    const path = dir ? `${dir}/${entry.name}` : entry.name;
    return unlisted(entry.name) ? [] : entry.isDirectory() ? depth < 6 ? walk(path, depth + 1) : [] : entry.isFile() ? [path] : [];
  });
  const paths = git.status === 0 ? git.stdout.split('\0').filter(path => path && !path.split('/').some(unlisted)) : walk('', 0);
  return paths.flatMap(path => {
    const file = join(root, path);
    const stat = statSync(file, { throwIfNoEntry: false });
    return stat?.isFile() && stat.mtimeMs >= since ? [{ file, path, stat }] : [];
  }).sort((a, b) => b.stat.mtimeMs - a.stat.mtimeMs).slice(0, LISTED);
}

/** What the project delivered, then the workdir's other files it created or changed since it
 * began, newest first. */
export const artifacts = (project: Project): ArtifactInfo[] => {
  const delivered = Object.keys(project.delivered ?? {});
  return [
    ...delivered.flatMap(path => under(project.workdir, path) ?? []),
    ...changed(project.workdir, Date.parse(project.created)).filter(({ path }) => !delivered.includes(path)),
  ].map(found => artifactInfo(found));
};

/** Where a file a model names may be, from the model's folder: a relative path from there; a ROS
 * `package://name/rest` from the nearest enclosing folder named `name`, then `name/rest` or `rest`
 * beside the model or above it. Nothing outside the workdir is found by `under`. */
export function modelAssets(model: string, ref: string): string[] {
  const dirs: string[] = [];
  for (let dir = posix.dirname(model); ; dir = posix.dirname(dir)) {
    dirs.push(dir);
    if (dir === '.' || dir === '/') break;
  }
  const pkg = /^package:\/\/([^/]+)\/(.+)$/.exec(ref);
  if (!pkg) return /^(?:[a-z][\w+.-]*:|\/|~)/i.test(ref) ? [] : [posix.join(dirs[0]!, ref)];
  const [, name, rest] = pkg;
  return [
    ...dirs.filter(dir => posix.basename(dir) === name).map(dir => posix.join(dir, rest!)),
    ...dirs.map(dir => posix.join(dir, name!, rest!)), ...dirs.map(dir => posix.join(dir, rest!)),
  ];
}

/** How a result is sent: as what it is, so that an SVG shows as an image, but never as a page of
 * this origin, which holds the cockpit's token: a page or XML that carries a script runs sandboxed. */
export function rawHeaders(file: string, download: boolean, path = file): Record<string, string> {
  return {
    'content-type': typeOf(file, path)[1], 'x-content-type-options': 'nosniff', 'content-security-policy': 'sandbox',
    ...(download ? { 'content-disposition': `attachment; filename*=UTF-8''${encodeURIComponent(basename(path))}` } : {}),
  };
}

/** The built cockpit: the shell is never cached, the fingerprinted assets always are. */
export async function sendStatic(request: IncomingMessage, response: ServerResponse, web: string, pathname: string): Promise<boolean> {
  const found = under(web, pathname === '/' ? 'index.html' : `.${pathname}`);
  if (!found) return false;
  const cache = found.path === 'index.html' ? 'no-store' : found.path.startsWith('assets/') ? 'public, max-age=31536000, immutable' : '';
  // The build keeps a gzipped copy beside each file it shrinks.
  const gzip = /\bgzip\b/i.test(request.headers['accept-encoding'] ?? '') ? under(web, `${found.path}.gz`) : null;
  const sent = gzip ?? found;
  await sendFile(request, response, sent.file, {
    'content-type': typeOf(found.file, found.path)[1], vary: 'Accept-Encoding',
    ...(cache ? { 'cache-control': cache } : {}), ...(gzip ? { 'content-encoding': 'gzip' } : {}),
  });
  return true;
}
