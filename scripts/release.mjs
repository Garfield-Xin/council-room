// The same offline review gates both commands. Never import the app or run
// input code. Staging writes the bytes we reviewed, not a second tree walk.
import { createHash } from 'node:crypto';
import { lstatSync, mkdirSync, readFileSync, readdirSync, realpathSync, rmdirSync, unlinkSync, writeFileSync } from 'node:fs';
import { basename, dirname, isAbsolute, join, posix, relative, resolve, sep } from 'node:path';
import { spawnSync } from 'node:child_process';
import { isBuiltin } from 'node:module';
import { crc32 } from 'node:zlib';

const root = dirname(import.meta.dirname);
const names = (dir, list) => list.trim().split(/\s+/).map(name => dir + '/' + name);
export const runtime = Object.freeze([
  'server.mjs', 'package.json', 'ASK-AI.txt', 'LICENSE', 'LICENSE.lucide', 'START.html', 'THIRD_PARTY.md',
  ...names('lib', 'handoff.mjs tailnet.mjs antigravity.mjs antigravity_agent.py clip.mjs codex.mjs desktop.mjs local.mjs connectors.mjs council.mjs debate.mjs desk.mjs harness.mjs hub.mjs minutes.mjs oauth.mjs plan.mjs providers.mjs store.mjs vault.mjs'),
  ...names('web', 'phone.mjs qr.mjs app.mjs audio-ui.mjs editor.mjs entry.mjs thread-view.mjs icons.mjs index.html prose.mjs sources.mjs style.css view.mjs voice.mjs welcome.css'),
  ...names('web/assets', 'dawn.webp mark.svg portraits.webp siwc.svg')
].sort());
const required = [
  ...runtime, '.gitignore',
  ...names('adapters', 'README.md harness-core.mjs harness-lock.json prepare-harness.mjs'),
  ...names('pack', 'README.md check-windows.ps1 build.py share.py launch.cmd launch.sh launcher.c node-v26.15.1.sha256'),
  ...names('scripts', 'check.mjs desktop.cjs flows.cjs phone.cjs release.mjs stage.mjs stress.mjs'),
  ...names('test', 'qr.test.mjs handoff.test.mjs antigravity.test.mjs boundaries.test.mjs codex.test.mjs desktop.test.mjs desktop-fixture.mjs local.test.mjs connectors.test.mjs council.test.mjs harness.test.mjs identity-fixture.mjs mixed.test.mjs oauth.test.mjs plan.test.mjs providers.test.mjs stage.test.mjs store.test.mjs transport.test.mjs vault.test.mjs voice.test.mjs')
];
const allowed = new Set([
  ...required, 'README.md', 'SECURITY.md',
  ...names('docs', 'connections.md phone.md verification.md meeting.png phone.png')
]);
const folders = new Set(['adapters', 'docs', 'lib', 'pack', 'scripts', 'test', 'web', 'web/assets']);

// Reviewed binaries, licensing, dependency pins and platform launchers. Recheck
// provenance before deliberately changing a pin. Permit CRLF on text checkouts.
const pins = new Map([
  ['web/assets/dawn.webp', '16e76535eb0b84ca7c942360b94e390421e7ca58c383e244f9ca208ec217bb5d'],
  ['web/assets/portraits.webp', '97904de555e659746dd68ee42f95e338f39668affeda3d76676c906fff114d0c'],
  ['web/assets/mark.svg', '761d6720ba548c7534f1f72cc08fc324242b624501bd4d9f657686911671c5a0'],
  ['web/assets/siwc.svg', '568ce2e8701934856aaafc0ed1c3d0300f6c2ff384d0ae743dd1dea08570e12c'],
  ['LICENSE', 'ac96ccae495fc1bab165c33783a15c5393e664fd89fe361d3158ecb5f2dfc80c'],
  ['LICENSE.lucide', 'b495047bd93a9b06913511076f504daba17d5bbeb3e0650f3bb53a4220329c57'],
  ['pack/launch.cmd', '5c77322412bd88ab71f22a4be36d03bdad381663a82c7c6549f2d5e3f4609958'],
  ['pack/launch.sh', '8cee403fd6f0c18fcdf36c7211afe06ff12d915cdb50941eff5a470969224862'],
  ['pack/launcher.c', '0f0774f19ef2bc9e4da5bc29c0037e34672bc161dd2e351bffbe09a88765e7f2'],
  ['pack/node-v26.15.1.sha256', 'ea32991d4c814b420c570acb12d59af9f411a9f885513d1255f223bce47b7d56'],
  ['adapters/harness-lock.json', '4519fa6f7b4b8f95f4f61e8a04cec0a4c2127b2768566afa5da6eeaf0efb2cbc']
]);
const digest = data => createHash('sha256').update(data).digest('hex');
class ReviewError extends Error {}
const requireThat = (ok, why) => { if (!ok) throw new ReviewError(why); };

export function inventory(base) {
  const files = new Map();
  function visit(dir) {
    for (const entry of readdirSync(join(base, dir)).sort()) {
      const name = dir ? dir + '/' + entry : entry;
      const path = join(base, name), info = lstatSync(path);
      // Never print unexpected names, source lines, home paths or credentials.
      requireThat(!info.isSymbolicLink(), 'Symbolic link in ' + (dir || 'repository root'));
      if (name === '.git' && (info.isDirectory() || info.isFile())) continue;
      if (info.isDirectory() && folders.has(name)) { visit(name); continue; }
      requireThat(allowed.has(name) && info.isFile() && info.nlink === 1,
        'Unexpected file, directory or link in ' + (dir || 'repository root'));
      const max = name.endsWith('.png') ? 12 * 1024 * 1024 : 2 * 1024 * 1024;
      requireThat(info.size > 0 && info.size <= max, 'Unexpected file size in ' + name);
      files.set(name, readFileSync(path));
    }
  }
  requireThat(lstatSync(base).isDirectory(), 'A standalone source directory is required');
  visit('');
  const missing = required.filter(file => !files.has(file));
  requireThat(!missing.length, 'Missing required files: ' + missing.join(', '));
  return files;
}

// Source screenshots must have no text, EXIF, unknown chunks or trailing data.
// The maintainer still needs to review the displayed pixels before release.
function screenshot(bytes) {
  if (bytes.toString('hex', 0, 8) !== '89504e470d0a1a0a') return false;
  let image = false;
  for (let i = 8; i + 12 <= bytes.length;) {
    const size = bytes.readUInt32BE(i), type = bytes.toString('latin1', i + 4, i + 8);
    if (i === 8 ? type !== 'IHDR' || size !== 13 : !/^(PLTE|IDAT|IEND|tRNS|gAMA|sRGB|pHYs|cHRM)$/.test(type)) return false;
    if (i + 12 + size > bytes.length ||
        crc32(bytes.subarray(i + 4, i + 8 + size)) !== bytes.readUInt32BE(i + 8 + size)) return false;
    i += size + 12;
    if (type === 'IDAT' && size) image = true;
    if (type === 'IEND') return image && !size && i === bytes.length;
  }
  return false;
}

const utf8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
const fixtureIds = /^0{8}-0{4}-(?:0000-0000-0{12}|4000-8000-0{11}1)$/;
const official = new Set(('openai.com api.openai.com auth.openai.com developers.openai.com learn.chatgpt.com chatgpt.com help.openai.com platform.openai.com ' +
  'api-docs.deepseek.com api.deepseek.com platform.deepseek.com github.com nodejs.org registry.npmjs.org www.w3.org ' +
  'aistudio.google.com ai.google.dev antigravity.google antigravity.google.com developers.google.com generativelanguage.googleapis.com ' +
  'api.anthropic.com docs.anthropic.com platform.claude.com console.anthropic.com www.anthropic.com claude.com ' +
  'www.microsoft.com sre.google testing.googleblog.com developer.apple.com developer.mozilla.org ' +
  'cheatsheetseries.owasp.org deepseek-harness.github.io docs.github.com www.deque.com ' +
  'tailscale.com lucide.dev pypi.org python.org www.python.org playwright.dev www.npmjs.com support.apple.com support.microsoft.com').split(' '));

// Deliberately malformed URLs tested by the offline suite, scoped to the
// individual negative tests instead of trusting an entire hostname suffix.
const negativeHosts = new Map([
  ['test/antigravity.test.mjs', ['wrong.test']],
  ['test/boundaries.test.mjs', ['chatgpt.com\x40host.invalid', 'chatgpt.com.invalid']],
  ['test/codex.test.mjs', ['other.invalid']],
  ['test/connectors.test.mjs', ['vendor.example', 'wrong.invalid', 'provider.example', 'localhost',
    '192.168.1.1', 'bad.local', 'a.example', 'fake:pass\x40out.example', '[::1]', 'x.invalid', 'xn--test.example', 'test.example']],
  ['test/harness.test.mjs', ['example.invalid']],
  ['test/mixed.test.mjs', ['vendor.example']],
  ['test/oauth.test.mjs', ['localhost', '127.1', '127.0.0.1.evil.test', 'user@127.0.0.1', 'wrong.test']],
  ['test/providers.test.mjs', ['example.invalid']],
  ['test/transport.test.mjs', ['example.invalid']]
]);

// These are release tripwires, not a substitute for review of code and images.
export function scan(name, text) {
  const example = name.startsWith('test/') || name === 'scripts/flows.cjs';
  const check = (ok, category) => requireThat(ok, category + ' in ' + name);
  check(!/[\x00-\x08\x0b\x0c\x0e-\x1f\u202a-\u202e\u2066-\u2069]/u.test(text), 'Unexpected control character');
  check(!/(?:[/\\](?:users|home|volumes|root|private|var[/\\]folders|\.codex|\.ssh)[/\\]|[a-z]:[/\\]+(?:users|documents and settings)[/\\]|(?:codex:\/\/threads\/|chatgpt\.com\/(?:c|share)\/)[\da-z_-]{5})/i.test(text), 'Private path or conversation');
  check(!/\b(?:ROOM_[A-Z]+_KEY|[A-Z_]+_API_KEY|ACCESS_TOKEN|REFRESH_TOKEN|CLIENT_SECRET)\s*=\s*[A-Za-z0-9_./+-]{8,}/.test(text), 'Unquoted credential');
  check(!/(?:-----BEGIN (?:[A-Z0-9 ]+ )?PRIVATE KEY-----|\b(?:AIza[\w-]{24,}|(?:gh[pousr]_|github_pat_|xox[baprs]-|npm_)[\w-]{12,}|AKIA[A-Z0-9]{16}|eyJ[\w-]{8,}\.[\w-]{6,}\.[\w-]+|oaiapp_[\w-]{12,}))/i.test(text), 'Credential');
  check(!/[?&](?:api[_-]?key|access_token|refresh_token|client_secret|token|password)=[\w%+/._=-]{8,}/i.test(text), 'Credential in URL');
  check(!/\b[\da-f]{32}\b/i.test(text), 'Opaque identifier');
  for (const [id] of text.matchAll(/[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}/gi))
    check(name === 'test/vault.test.mjs' && fixtureIds.test(id), 'Account or conversation identifier');
  for (const [key] of text.matchAll(/\bsk-[\w-]{6,}/gi))
    check(example && /^sk-(sensitive|not-a-model|not-permitted)$/.test(key), 'API key');
  for (const [, value] of text.matchAll(/(?:['"]bearer\s+|(?:\b\w*_?api[_-]?key|\b(?:key|password|access_token|refresh_token|client_secret))['"]?\s*[:=]\s*['"])([\w.+/=-]{10,})/gi))
    check(example && /^(?:fixture-(?:storage-passphrase|only(?:-manual|-replacement)?)|fake-a-(?:offline|positive)|sk[-]sensitive)$/.test(value), 'Possible embedded credential');
  for (const [address] of text.matchAll(/[\w.+-]+@[\w.-]+\.[a-z]{2,}\b/gi))
    check(example && /^(?:(?:offline|changed|test|example)@example\.invalid|11434@wrong\.test|pass@out\.example|chatgpt\.com@host\.invalid)$/.test(address), 'Personal email address');
  for (const [, scheme, authority] of text.matchAll(/\b(https?):\/\/([\w.@:%\[\]-]+)/gi)) {
    const host = authority.replace(/:\d*$/, '');
    if (negativeHosts.get(name)?.includes(host)) continue;
    check(host === '127.0.0.1' || (official.has(host) && (scheme === 'https' || host === 'www.w3.org')), 'Unreviewed URL');
  }
}

const parserEnv = process.platform === 'win32'
  ? { Path: process.env.Path, SystemRoot: process.env.SystemRoot }
  : { PATH: process.env.PATH };
function syntax(name, bytes) {
  const python = name.endsWith('.py');
  const command = python ? (process.platform === 'win32' ? 'python' : 'python3') : process.execPath;
  // Parse the bundled modules without linking or evaluating them. Every
  // static import must resolve inside the runtime or to a Node built-in.
  const module = name.endsWith('.mjs') && runtime.includes(name);
  const args = python
    ? ['-I', '-B', '-S', '-c', 'import sys; compile(sys.stdin.buffer.read(), "source", "exec")']
    : module ? ['--experimental-vm-modules', '--no-warnings', '--input-type=module', '--eval',
      "import { SourceTextModule } from 'node:vm'; import { readFileSync } from 'node:fs';" +
      "const parsed = new SourceTextModule(readFileSync(0,'utf8'));" +
      "process.stdout.write(JSON.stringify(parsed.moduleRequests.map(x => x.specifier)));"]
    : ['--check', name.endsWith('.cjs') ? '--input-type=commonjs' : '--input-type=module'];
  const child = spawnSync(command, args, {
    input: bytes, env: parserEnv, windowsHide: true, timeout: 15_000, stdio: ['pipe', 'pipe', 'ignore']
  });
  requireThat(!child.error, python ? 'Python 3 is required to check Python sources' : 'Unable to start Node syntax checker');
  requireThat(child.status === 0, 'Syntax check failed in ' + name);
  if (module) {
    for (const specifier of JSON.parse(child.stdout.toString('utf8'))) {
      const web = name.startsWith('web/');
      if (!web && specifier.startsWith('node:') && isBuiltin(specifier)) continue;
      const file = posix.join(posix.dirname(name), specifier);
      requireThat(specifier.startsWith('./') && file.endsWith('.mjs') &&
        runtime.includes(file) && web === file.startsWith('web/'), 'Non-runtime dependency in ' + name);
    }
  }
}

export function review(name, bytes) {
  if (name.endsWith('.png')) {
    requireThat(screenshot(bytes), 'Unexpected screenshot format or metadata in ' + name);
    return;
  }
  const binary = name.endsWith('.webp');
  let text;
  if (!binary) {
    try { text = utf8.decode(bytes); }
    catch { throw new ReviewError('Invalid UTF-8 in ' + name); }
    requireThat(text.trim(), 'Blank source in ' + name);
    scan(name, text);
  }
  if (pins.has(name)) {
    requireThat(digest(binary ? bytes : text.replaceAll('\r\n', '\n')) === pins.get(name),
      'Reviewed file has changed: ' + name);
  }
  if (name === 'pack/build.py') {
    requireThat(text.includes('VERSION = "0.4.0-beta.1"') && text.includes('CFBundleVersion="4001"') && text.includes('NODE = "26.15.1"'),
      'Packaging and release versions differ');
  }
  if (name.endsWith('.json')) {
    let data;
    try { data = JSON.parse(text); } catch { throw new ReviewError('Invalid JSON in ' + name); }
    if (name === 'package.json') {
      requireThat(data?.name === 'council-room' && data.version === '0.4.0-beta.1' && data.license === 'MIT' &&
        data.type === 'module' && data.private === true && data.scripts?.start === 'node server.mjs' &&
        data.scripts.check === 'node scripts/check.mjs' &&
        !['dependencies', 'optionalDependencies', 'peerDependencies', 'devDependencies'].some(k => k in data) &&
        Object.keys(data.scripts).every(k => ['check', 'test', 'test:ui', 'start'].includes(k)),
      'Unexpected package metadata, scripts, version or dependencies');
    }
  }
  if (/\.(?:[cm]js|py)$/.test(name)) syntax(name, bytes);
}

export function check(base = root) {
  const files = inventory(base);
  for (const [name, bytes] of files) review(name, bytes);
  return files;
}

function outside(source, destination) {
  const rel = relative(source, destination);
  return isAbsolute(rel) || rel === '..' || rel.startsWith('..' + sep);
}

export function stage(files, target) {
  const source = realpathSync(root), requested = resolve(target);
  requireThat(outside(source, requested), 'Choose a destination outside the source tree');
  // Resolve parent aliases (such as the system temp directory) before checking
  // containment. Reserve the new directory itself without any overwrite window.
  const dir = join(realpathSync(dirname(requested)), basename(requested));
  requireThat(outside(source, dir), 'Choose a destination outside the source tree');
  requireThat(runtime.every(name => files.has(name)), 'Incomplete runtime');
  try { mkdirSync(dir, { mode: 0o700 }); }
  catch { throw new ReviewError('Choose a new, writable directory that does not already exist'); }
  const created = [], dirs = [dir];
  try {
    for (const name of ['lib', 'web', 'web/assets']) {
      const path = join(dir, name);
      mkdirSync(path);
      dirs.push(path);
    }
    for (const name of runtime) {
      const path = join(dir, name);
      writeFileSync(path, files.get(name), { flag: 'wx', mode: 0o644 });
      created.push(path);
      requireThat(readFileSync(path).equals(files.get(name)), 'Staging verification failed for ' + name);
    }
  } catch (error) {
    // Never recursively delete a destination. Remove only our own entries.
    for (const file of created) { try { unlinkSync(file); } catch {} }
    for (const path of dirs.reverse()) { try { rmdirSync(path); } catch {} }
    throw error;
  }
}

export function run(staging) {
  try {
    const args = process.argv.slice(2);
    requireThat(staging ? args.length === 1 && args[0].trim() && !args[0].startsWith('-') : !args.length,
      staging ? 'Usage: node scripts/stage.mjs ../runtime' : 'Usage: node scripts/check.mjs');
    const files = check();
    const hash = createHash('sha256');
    for (const name of runtime) hash.update(digest(files.get(name)) + '  ' + name + '\n');
    if (staging) stage(files, args[0]);
    console.log('Checked ' + files.size + ' source files. ' +
      (staging ? 'Staged and verified ' : 'Approved ') + runtime.length + ' runtime files.');
    console.log('Runtime manifest SHA-256 ' + hash.digest('hex'));
  } catch (error) {
    console.error(error instanceof ReviewError ? error.message : 'Unable to read sources or write the new staging directory. Check its parent and permissions.');
    process.exitCode = 1;
  }
}
