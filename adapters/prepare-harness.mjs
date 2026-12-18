// Optional, offline packager. Never import or run anything in node_modules.
// The API and peer dependencies below were checked against 0.2.2-rc.5.
import { createHash } from 'node:crypto';
import { lstatSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { harnessDigest } from '../lib/harness.mjs';

const version = '0.2.2-rc.5';
const packages = [
  'agent', 'agent-loop', 'brand', 'error', 'llm', 'scope', 'session',
  'session-persistence', 'session-projection', 'system-prompt', 'timeout',
  'tools', 'typert-protocol', 'util-crypto', 'util-values'
];
export const dependencies = Object.freeze({
  ...Object.fromEntries(packages.map(p => ['@deepseek-ai/dsh-' + p, version])),
  '@deepseek-ai/cordis': '4.1.0',
  '@deepseek-ai/cosmokit': '1.9.0',
  '@deepseek-ai/schemastery': '3.19.0',
  '@standard-schema/spec': '1.1.0',
  zod: '4.6.6'
});

export const archiveLimit = 8 * 1024 * 1024;
const format = 'room.dsh-core/1';
const invalid = 'Harness 内核包不符合版本或文件清单要求';
const safePart = part => /^[a-z0-9_][a-z0-9_.-]{0,95}$/i.test(part) &&
  !part.endsWith('.') && !/^(?:node_modules|con|prn|aux|nul|com\d|lpt\d)(?:\.|$)/i.test(part);
const included = file => file === 'package.json' || /\.(?:mjs|cjs|js)$/.test(file);

// Treat the archive as data, even when the operator has pinned its digest.
// Only regular JS files and package manifests in the named packages can exist.
export function parseArchive(bytes) {
  if (!bytes.length || bytes.length > archiveLimit) throw new Error(invalid);
  const archive = JSON.parse(bytes.toString('utf8'));
  if (archive?.format !== format || typeof archive.worker !== 'string' || !archive.worker || !Array.isArray(archive.files) || archive.files.length > 1024) {
    throw new Error(invalid);
  }
  const missing = new Set(Object.keys(dependencies)), seen = new Set();
  for (const row of archive.files) {
    if (!Array.isArray(row) || row.length !== 3) throw new Error(invalid);
    const [name, path, text] = row;
    if (typeof name !== 'string' || !Object.hasOwn(dependencies, name) ||
        typeof path !== 'string' || path.length > 240 || typeof text !== 'string') throw new Error(invalid);
    const parts = path.split('/');
    const key = (name + '/' + path).toLowerCase();
    if (!parts.every(safePart) || !included(parts.at(-1)) || seen.has(key)) throw new Error(invalid);
    seen.add(key);
    if (path === 'package.json') {
      const meta = JSON.parse(text);
      if (meta.name !== name || meta.version !== dependencies[name]) throw new Error(invalid);
      missing.delete(name);
    }
  }
  if (missing.size) throw new Error(invalid);
  return archive.files;
}

export function prepareArchive(modules) {
  const files = [];
  let total = 0;
  const directory = path => {
    if (!lstatSync(path).isDirectory()) throw new Error(invalid);
  };
  directory(modules);
  for (const name of Object.keys(dependencies)) {
    if (name.startsWith('@')) directory(join(modules, name.split('/')[0]));
    const base = join(modules, name);
    function collect(part) {
      const dir = join(base, part);
      directory(dir);
      for (const file of readdirSync(dir).sort()) {
        if (!safePart(file) || ['src', 'test', 'tests', 'docs', 'bin', 'locale'].includes(file)) continue;
        const relative = part ? part + '/' + file : file;
        const path = join(dir, file), stat = lstatSync(path);
        if (stat.isSymbolicLink() || relative.length > 240) throw new Error(invalid);
        if (stat.isDirectory()) collect(relative);
        else if (stat.isFile() && included(file)) {
          total += stat.size;
          if (total > archiveLimit || files.length >= 1024) throw new Error(invalid);
          files.push([name, relative, readFileSync(path, 'utf8')]);
        }
      }
    }
    collect('');
  }
  const worker = readFileSync(new URL('./harness-core.mjs', import.meta.url), 'utf8').replaceAll('\r\n', '\n');
  const bytes = Buffer.from(JSON.stringify({ format, worker, files }));
  parseArchive(bytes);
  return bytes;
}

export function createManifest(destination) {
  const folder = resolve(destination);
  const entry = lstatSync(folder, { throwIfNoEntry: false });
  if (!entry) mkdirSync(folder, { mode: 0o700 });
  else if (!entry.isDirectory() || readdirSync(folder).length) throw new Error(invalid);
  const lock = readFileSync(new URL('./harness-lock.json', import.meta.url));
  const expected = JSON.parse(lock).packages[''].dependencies;
  if (Object.keys(expected).length !== Object.keys(dependencies).length ||
      !Object.entries(dependencies).every(([name, version]) => expected[name] === version)) throw new Error(invalid);
  const options = { flag: 'wx', mode: 0o600 };
  const manifest = { name: 'room-harness-core', private: true, dependencies };
  writeFileSync(join(folder, 'package-lock.json'), lock, options);
  writeFileSync(join(folder, 'package.json'), JSON.stringify(manifest, null, 2), options);
}

export function seal(destination) {
  const folder = resolve(destination);
  if (!lstatSync(folder).isDirectory()) throw new Error(invalid);
  const bytes = prepareArchive(join(folder, 'node_modules'));
  const hash = createHash('sha256').update(bytes).digest('hex');
  if (hash !== harnessDigest) throw new Error(invalid);
  writeFileSync(join(folder, 'local.dsh.json'), bytes, { flag: 'wx', mode: 0o600 });
  return hash;
}

if (import.meta.main) {
  const [verb, destination] = process.argv.slice(2);
  try {
    if (verb === 'manifest' && destination) createManifest(destination);
    else if (verb === 'pack' && destination) console.log('ROOM_HARNESS_SHA256=' + seal(destination));
    else throw Error();
  } catch {
    console.error('准备失败，请检查独立目录、依赖版本、文件完整性和输出文件是否已存在。');
    process.exitCode = 1;
  }
}
