#Requires -Version 5.1
<#
Run from a standard, non-elevated x64 PowerShell in a disposable local profile.
Use a trusted release. Check the published ZIP digest separately, or specify
-Sha256. An extracted folder must already have been verified by its owner.

  .\pack\check-windows.ps1 -Package .\release.zip
  .\pack\check-windows.ps1 -Package '.\Council Room' -Mode Launch

Full (default) also checks one-use access and an in-memory project. Neither
mode logs in, invokes a provider, changes policy, nor opens a browser.
The test controller is fed to the bundled Node over stdin. Keep this
source ASCII so Windows PowerShell 5.1 and PowerShell 7 read it identically.
#>
[CmdletBinding()]
param(
    [Parameter(Mandatory = $true, Position = 0)]
    [ValidateNotNullOrEmpty()][string]$Package,
    [ValidateSet('Full', 'Launch')][string]$Mode = 'Full',
    [ValidatePattern('^[A-Fa-f0-9]{64}$')][string]$Sha256
)

Set-StrictMode -Version 2.0
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
$phase = 'platform'
$failure = $null
$created = $false
$controller = $null
$started = $false

function Assert-LocalPath([string]$Path) {
    if ($Path -notmatch '^[a-z]:\\' -or $Path.Substring(2).Contains(':')) { throw 'path' }
    $drive = [IO.DriveInfo]::new([IO.Path]::GetPathRoot($Path))
    if ($drive.DriveType -notin @('Fixed', 'Removable')) { throw 'drive' }
    # Check each ancestor before touching a child, including junctions.
    $here = $drive.RootDirectory.FullName
    foreach ($part in $Path.Substring(3).Split('\')) {
        if (!$part) { continue }
        $here = [IO.Path]::Combine($here, $part)
        if ([IO.File]::GetAttributes($here) -band [IO.FileAttributes]::ReparsePoint) { throw 'link' }
    }
}

# Exact UTF-16 spelling of the localized top-level guide. No wildcard text
# documents or alternate placements are accepted.
$guideName = [string][char]0x53d1 + [char]0x7ed9 + ' AI ' + [char]0x52a9 + [char]0x624b + '.txt'

# Copy only regular runtime files. We never use source names as commands.
# CreateNew rejects duplicates and case aliases on Windows.
function Copy-PayloadFile([string]$Name, $Source, [bool]$Archive) {
    $allowed = '^(?:Start Council Room\.cmd|README\.txt|START\.html|runtime/(?:node\.exe|LICENSE\.node\.txt)|app/(?:ASK-AI\.txt|LICENSE(?:\.lucide)?|package\.json|server\.mjs|START\.html|THIRD_PARTY\.md|lib/(?:[a-z0-9_-]+\.mjs|antigravity_agent\.py)|web/(?:[a-z0-9_-]+\.(?:html|mjs|css|webmanifest)|assets/[a-z0-9_-]+\.(?:webp|svg))))\z'
    if ((!$Name.Equals($guideName, [StringComparison]::Ordinal) -and $Name -cnotmatch $allowed) -or
        $Name -match '(^|/)(?:con|prn|aux|nul|com[0-9]|lpt[0-9])\.') { throw 'name' }
    $length = $Source.Length
    $limit = if ($Name -ceq 'runtime/node.exe') { 180MB } else { 8MB }
    $script:totalBytes += $length
    if ($length -le 0 -or $length -gt $limit -or $script:totalBytes -gt 220MB) { throw 'size' }
    $destination = [IO.Path]::Combine($program, $Name.Replace([char]'/', [IO.Path]::DirectorySeparatorChar))
    if ($Archive) { $reader = $Source.Open() } else { $reader = $Source.OpenRead() }
    try {
        $writer = [IO.File]::Open($destination, 'CreateNew', 'Write', 'None')
        try {
            $remaining = $length
            while ($remaining -gt 0) {
                $n = $reader.Read($buffer, 0, [int][Math]::Min([long]$buffer.Length, [long]$remaining))
                if ($n -le 0) { throw 'short' }
                $writer.Write($buffer, 0, $n)
                $remaining -= $n
            }
            if ($reader.ReadByte() -ne -1) { throw 'length' }
        } finally { $writer.Dispose() }
    } finally { $reader.Dispose() }
}

function Copy-Release([string]$Path) {
    $dirs = @('', 'app', 'app/lib', 'app/web', 'app/web/assets', 'runtime')
    foreach ($dir in $dirs) {
        [void][IO.Directory]::CreateDirectory([IO.Path]::Combine($program, $dir))
    }
    if ([IO.File]::Exists($Path)) {
        if ([IO.Path]::GetExtension($Path) -ine '.zip') { throw 'type' }
        Add-Type -AssemblyName System.IO.Compression
        Add-Type -AssemblyName System.IO.Compression.FileSystem
        $file = [IO.File]::Open($Path, 'Open', 'Read', 'Read')
        try {
            if ($file.Length -gt 180MB) { throw 'archive size' }
            if ($Sha256) {
                $phaseBefore = $script:phase
                $script:phase = 'ZIP SHA-256'
                if ((Get-FileHash -Algorithm SHA256 -InputStream $file).Hash -ine $Sha256) { throw 'checksum' }
                $file.Position = 0
                $script:phase = $phaseBefore
            }
            $zip = [IO.Compression.ZipArchive]::new($file, [IO.Compression.ZipArchiveMode]::Read, $true, [Text.Encoding]::UTF8)
            try {
                if ($zip.Entries.Count -gt 128) { throw 'count' }
                foreach ($item in $zip.Entries) {
                    if (!$item.FullName.StartsWith('Council Room/', [StringComparison]::Ordinal)) { throw 'prefix' }
                    if ($item.PSObject.Properties['ExternalAttributes'] -and
                        ((($item.ExternalAttributes -shr 16) -band 0xf000) -eq 0xa000)) { throw 'link' }
                    Copy-PayloadFile ($item.FullName.Substring('Council Room/'.Length)) $item $true
                }
            } finally { $zip.Dispose() }
        } finally { $file.Dispose() }
    } else {
        if ($Sha256) { throw 'zip required' }
        if (![IO.File]::Exists([IO.Path]::Combine($Path, 'Start Council Room.cmd'))) {
            $Path = [IO.Path]::Combine($Path, 'Council Room')
            Assert-LocalPath $Path
        }
        foreach ($dir in $dirs) {
            $folder = [IO.Path]::GetFullPath([IO.Path]::Combine($Path, $dir))
            Assert-LocalPath $folder
            $prefix = if ($dir) { $dir + '/' } else { '' }
            foreach ($entry in [IO.DirectoryInfo]::new($folder).EnumerateFiles()) {
                if ($entry.Attributes -band [IO.FileAttributes]::ReparsePoint) { throw 'link' }
                Copy-PayloadFile ($prefix + $entry.Name) $entry $false
            }
        }
    }
    foreach ($entry in @($guideName, 'app/ASK-AI.txt', 'START.html', 'README.txt', 'Start Council Room.cmd', 'runtime/node.exe',
        'runtime/LICENSE.node.txt', 'app/server.mjs', 'app/package.json', 'app/LICENSE', 'app/LICENSE.lucide',
        'app/THIRD_PARTY.md', 'app/START.html', 'app/web/index.html', 'app/web/assets/mark.svg')) {
        if (![IO.File]::Exists([IO.Path]::Combine($program, $entry))) { throw 'missing' }
    }
    $outer = Get-FileHash -LiteralPath ([IO.Path]::Combine($program, $guideName)) -Algorithm SHA256
    $inner = Get-FileHash -LiteralPath ([IO.Path]::Combine($program, 'app/ASK-AI.txt')) -Algorithm SHA256
    if ($outer.Hash -cne $inner.Hash) { throw 'guide mismatch' }
}

# The child never inherits the caller's profile, keys, proxy or Node options.
# All public messages are fixed labels. Tokens only pass over anonymous pipes.
$programText = @'
import { spawn, spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { request } from 'node:http';
import { createConnection } from 'node:net';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { existsSync } from 'node:fs';

const host = '127.0.0.1';
const root = process.cwd();
const app = join(root, 'app');
const launcher = 'Start Council Room.cmd';
const deadline = (action, ms) => {
  let timer;
  return Promise.race([action, new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error()), ms);
  })]).finally(() => clearTimeout(timer));
};
const check = value => { if (!value) throw new Error(); };
let step = 'runtime';

function connect(port) {
  check(Number.isInteger(port) && port > 0 && port <= 65535);
  const origin = 'http://' + host + ':' + port;
  function call(path, body, expected, extra = {}) {
    const post = body !== undefined;
    const data = post ? Buffer.from(JSON.stringify(body)) : undefined;
    const headers = post ? { origin, 'x-council': '1', 'sec-fetch-site': 'same-origin',
      'content-type': 'application/json', 'content-length': data.length } : {};
    return new Promise((ok, fail) => {
      const req = request({ host, port, path, agent: false, method: post ? 'POST' : 'GET',
        headers: { ...headers, ...extra } }, res => {
        let bytes = 0;
        const chunks = [];
        res.on('data', chunk => {
          bytes += chunk.length;
          if (bytes > 512 * 1024) res.destroy(new Error());
          else chunks.push(chunk);
        });
        res.on('error', fail);
        res.on('end', () => {
          try {
            check(res.statusCode === expected);
            const raw = Buffer.concat(chunks).toString('utf8');
            ok(post ? JSON.parse(raw) : raw);
          } catch { fail(new Error()); }
        });
      });
      req.on('error', fail);
      req.setTimeout(4500, () => req.destroy(new Error()));
      req.end(data);
    });
  }
  return {
    get: (path, status = 200, extra) => call(path, undefined, status, extra),
    post: (name, data, tab, status = 200, extra = {}) => call('/api/' + name, data, status,
      { ...extra, ...(tab ? { 'x-council-session': tab } : {}) })
  };
}

async function inspect(port, proof) {
  const { get, post } = connect(port);
  step = 'loopback';
  check((await get('/')).includes('Council Room'));
  await get('/server.mjs', 404);
  await get('/', 403, { host: 'localhost:' + port });
  await get('/', 403, { 'x-forwarded-for': host });
  await post('claim', {}, null, 403, { origin: 'null' });
  await post('status', {}, null, 401);
  if (!proof) return;

  step = 'one-time-claim';
  const { tab } = await post('claim', { proof });
  check(/^[\w-]{43}$/.test(tab) && tab !== proof);
  await post('claim', { proof }, null, 401);
  step = 'isolated-home';
  const choose = await post('status', {}, tab);
  check(choose.stage === 'choose' && choose.list.length === 0);
  check(existsSync(join(homedir(), '.council-room-community')));

  // A synthetic, deliberately unusable credential only opens the temporary
  // workspace. No login, preview, model turn, pairing or discovery request.
  step = 'temporary-workspace';
  const blank = await post('external', {}, tab);
  check(blank.stage === 'external' && blank.sources.every(s => !s.available));
  const source = 'deepseek';
  const fake = 'fixture-' + randomUUID();
  await post('configure', { source, key: fake, confirmed: true }, tab);
  const { tab: owner } = await post('external-enter', { source, confirmed: true }, tab);
  check(owner !== tab && /^[\w-]{43}$/.test(owner));
  await post('state', {}, tab, 401);
  const before = await post('state', {}, owner);
  check(before.account.external && before.saved === false && !before.active.length);
  step = 'handoff-default';
  check(before.handoff?.enabled === false);
  step = 'project-member';
  const name = '\u6d4b\u8bd5\u5458';
  const project = '\u672c\u673a QA (x64)';
  const { id } = await post('change', {
    op: 'create-member', kind: 'project', name, project, description: 'Offline test only', source
  }, owner);
  const after = await post('state', { id: 'dm:' + id }, owner);
  check(after.people.length === before.people.length + 1 &&
    after.people.some(p => p.id === id && p.name === name && p.project === project && p.kind === 'project'));
  check(after.room.kind === 'private' && after.room.peer === id && !after.messages.length && !after.active.length);
  check(after.handoff?.enabled === false && !JSON.stringify(after).includes(fake));

  step = 'signout';
  const signedOut = await post('logout', {}, owner);
  check(signedOut.revoked === true && signedOut.tab !== owner);
  await post('state', {}, owner, 401);
  const fresh = await post('external', {}, signedOut.tab);
  check(fresh.sources.every(s => !s.available));
  step = 'shutdown';
  check((await post('shutdown', {}, signedOut.tab)).revoked === true);
}

// A launcher can exit while its Node child keeps serving. Verify that the
// same local socket is closed without sending a request to a reused port.
async function checkClosed(port) {
  const socket = createConnection({ host, port });
  try {
    await deadline(new Promise((ok, fail) => {
      socket.once('connect', () => fail(new Error()));
      socket.once('error', e => e.code === 'ECONNREFUSED' ? ok() : fail(new Error()));
    }), 5000);
  } finally { socket.destroy(); }
}

async function exercise(manual) {
  step = manual ? 'manual-startup' : 'command-launcher';
  const options = { windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'] };
  const child = manual
    ? spawn(process.execPath, ['server.mjs', '--manual'], { ...options, cwd: app })
    : spawn(process.env.ComSpec, ['/d', '/q', '/v:off', '/c', 'call "' + launcher + '" --no-open'],
      { ...options, cwd: root, windowsVerbatimArguments: true });
  const exited = new Promise(ok => {
    child.once('error', () => ok(-1));
    child.once('exit', code => ok(code));
  });
  let log = '', listening;
  const entry = new Promise((ok, fail) => {
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', data => {
      if (log.length + data.length > 4096) { fail(new Error()); return; }
      log += data;
      if (!log.endsWith('\n')) return;
      for (const line of log.trimEnd().split(/\r?\n/)) {
        const match = /^http:\/\/127\.0\.0\.1:(\d{1,5})(?:\/#open=([\w-]{43}))?$/.exec(line);
        if (match) { ok(match); return; }
      }
    });
    child.stdout.once('error', fail);
    child.stdout.once('end', () => fail(new Error()));
  });
  try {
    const [, port, proof] = await deadline(entry, 20000);
    check(Boolean(proof) === manual);
    listening = Number(port);
    await inspect(listening, proof);
    if (manual) {
      check((await deadline(exited, 8000)) === 0);
    } else {
      step = 'no-open-output';
      check(log.trim() === 'http://' + host + ':' + port);
    }
  } finally {
    // The no-open launcher intentionally has no shutdown grant. Stop exactly
    // its own process tree, never all instances by image name.
    if (child.pid && child.exitCode === null && child.signalCode === null) {
      const stop = spawnSync(join(process.env.SystemRoot, 'System32', 'taskkill.exe'),
        ['/PID', String(child.pid), '/T', '/F'], { timeout: 6000, windowsHide: true, stdio: 'ignore' });
      check(stop.status === 0);
      await deadline(exited, 6000);
    }
    log = '';
  }
  step = 'listener-cleanup';
  await checkClosed(listening);
}

try {
  check(process.platform === 'win32' && process.arch === 'x64' && process.version === 'v26.15.1');
  check(homedir() === process.env.USERPROFILE && resolve(root, '..', 'profile') === homedir());
  check(!existsSync(join(homedir(), '.council-room-community')));
  await exercise(false);
  if (process.argv[2] === 'full') await exercise(true);
  console.log('PASS');
} catch {
  console.log('FAIL ' + step);
  process.exitCode = 1;
}
'@

try {
    if ([Environment]::OSVersion.Platform -ne 'Win32NT' -or
        $env:PROCESSOR_ARCHITECTURE -ine 'AMD64' -or ![Environment]::Is64BitProcess) { throw 'platform' }
    $identity = [Security.Principal.WindowsIdentity]::GetCurrent()
    try {
        $principal = [Security.Principal.WindowsPrincipal]::new($identity)
        if ($principal.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)) {
            $phase = 'please rerun as a standard user in a non-elevated terminal'
            throw 'privileges'
        }
    } finally { $identity.Dispose() }

    $phase = 'local package and temporary directory'
    if ($PWD.Provider.Name -ne 'FileSystem') { throw 'filesystem' }
    $sourcePath = [IO.Path]::GetFullPath([IO.Path]::Combine($PWD.ProviderPath, $Package))
    Assert-LocalPath $sourcePath
    $temporary = [IO.Path]::GetFullPath([IO.Path]::GetTempPath())
    Assert-LocalPath $temporary
    $label = 'CR ' + [char]0x8bae + [char]0x4e8b + ' (x64) ' + [guid]::NewGuid().ToString('N').Substring(0, 12)
    $sandbox = [IO.Path]::Combine($temporary, $label)
    [void](New-Item -ItemType Directory -Path $sandbox -ErrorAction Stop)
    $created = $true
    $program = [IO.Path]::Combine($sandbox, 'Council Room')
    $profilePath = [IO.Path]::Combine($sandbox, 'profile')
    [void][IO.Directory]::CreateDirectory($profilePath)

    $phase = 'package layout'
    $buffer = [byte[]]::new(64KB)
    $totalBytes = 0L
    Copy-Release $sourcePath
    $phase = 'pinned Windows executable and launcher'
    $node = [IO.Path]::Combine($program, 'runtime\node.exe')
    $cmd = [IO.Path]::Combine($program, 'Start Council Room.cmd')
    $nodeSha = 'b1ace379282a421fdd144e7b4b6870bec23daba268f8919e3405b307d7c5500e'
    $cmdSha = '2d00df368200e97ceb66a953b89bc7597a40355d21e20e0a1a0f6fdceaa17bed'
    if ((Get-FileHash -LiteralPath $node -Algorithm SHA256).Hash -ine $nodeSha -or
        (Get-FileHash -LiteralPath $cmd -Algorithm SHA256).Hash -ine $cmdSha) { throw 'pin' }

    $phase = 'isolated controller'
    $system = [Environment]::SystemDirectory
    $windows = [IO.Path]::GetDirectoryName($system)
    $start = [Diagnostics.ProcessStartInfo]::new()
    $start.FileName = $node
    $start.Arguments = '--input-type=module - ' + $Mode.ToLowerInvariant()
    $start.WorkingDirectory = $program
    $start.UseShellExecute = $false
    $start.CreateNoWindow = $true
    $start.RedirectStandardInput = $true
    $start.RedirectStandardOutput = $true
    $start.RedirectStandardError = $true
    $start.EnvironmentVariables.Clear()
    $environment = @{
        SystemRoot = $windows; WINDIR = $windows; ComSpec = [IO.Path]::Combine($system, 'cmd.exe')
        PATH = $system; USERPROFILE = $profilePath; HOME = $profilePath; TEMP = $profilePath; TMP = $profilePath
        APPDATA = $profilePath; LOCALAPPDATA = $profilePath
    }
    foreach ($pair in $environment.GetEnumerator()) { $start.EnvironmentVariables[$pair.Key] = $pair.Value }
    $controller = [Diagnostics.Process]::new()
    $controller.StartInfo = $start
    $started = $controller.Start()
    if (!$started) { throw 'start' }
    $stdout = $controller.StandardOutput.ReadToEndAsync()
    $stderr = $controller.StandardError.ReadToEndAsync()
    $ascii = [Text.Encoding]::ASCII.GetBytes($programText)
    $controller.StandardInput.BaseStream.Write($ascii, 0, $ascii.Length)
    $controller.StandardInput.Close()
    if (!$controller.WaitForExit(90000)) { $phase = 'controller timeout'; throw 'timeout' }
    $result = $stdout.GetAwaiter().GetResult().Trim()
    [void]$stderr.GetAwaiter().GetResult()
    if ($controller.ExitCode -ne 0 -or $result -cne 'PASS') {
        if ($result -cmatch '^FAIL ([a-z-]{1,32})\z') { $phase = $Matches[1] }
        throw 'test'
    }
} catch {
    $failure = $phase
} finally {
    if ($controller) {
        if ($started -and !$controller.HasExited) {
            try {
                $stop = [Diagnostics.ProcessStartInfo]::new()
                $stop.FileName = [IO.Path]::Combine($system, 'taskkill.exe')
                $stop.Arguments = '/PID ' + $controller.Id + ' /T /F'
                $stop.UseShellExecute = $false
                $stop.CreateNoWindow = $true
                $stop.RedirectStandardOutput = $true
                $stop.RedirectStandardError = $true
                $killer = [Diagnostics.Process]::Start($stop)
                try { [void]$killer.WaitForExit(8000) } finally { $killer.Dispose() }
                [void]$controller.WaitForExit(4000)
            } catch { $failure = 'controller cleanup' }
        }
        $controller.Dispose()
    }
    if ($created) {
        for ($attempt = 0; $attempt -lt 10; $attempt++) {
            try { [IO.Directory]::Delete($sandbox, $true); break }
            catch { Start-Sleep -Milliseconds 200 }
        }
        if ([IO.Directory]::Exists($sandbox)) { $failure = 'temporary directory cleanup' }
    }
}

if ($failure) {
    [Console]::Error.WriteLine('FAIL Windows x64 / ' + $failure)
    exit 1
}
Write-Output ('PASS Windows x64 / ' + $Mode + ' / isolated copy cleaned')
exit 0
