import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Antigravity, AntigravityError } from '../lib/antigravity.mjs';

const windows = process.platform === 'win32';
const model = 'mock:7b';
const input = { confirmed: true, source: 'antigravity', model, instructions: '独立思考', prompt: '本轮问题' };
const options = {
  ROOM_ANTIGRAVITY_ENABLED: '1', ROOM_ANTIGRAVITY_PORT: '11434',
  ROOM_ANTIGRAVITY_MODEL: model, ROOM_ANTIGRAVITY_VENV: 'relative_path'
};
const rejected = code => error => error instanceof AntigravityError && error.code === code &&
  !/sensitive|private-path|\.py|Traceback|\.exe|127\.0\.0\.1/.test(error.message);

test('default is off and neither legacy credentials nor an unconfigured executable enable Antigravity', async () => {
  const service = new Antigravity({ env: { GEMINI_API_KEY: 'sensitive', ANTIGRAVITY_HARNESS_PATH: 'sensitive' } });
  const [entry] = service.list();
  assert.equal(entry.id, 'antigravity');
  assert.equal(entry.available, false);
  assert.ok(!JSON.stringify(entry).includes('sensitive'));
  await assert.rejects(service.ask(input), rejected('disabled'));
  await assert.rejects(service.ask({ ...input, confirmed: 'true' }), rejected('consent'));
  await assert.rejects(service.ask({ ...input, confirmed: false }), rejected('consent'));
  service.close();
  await assert.rejects(service.ask(input), { name: 'AbortError' });
});

test('configuration never accepts a command, remote URL, credentials or a cloud model', async () => {
  for (const [field, value] of [
    ['VENV', 'python -c "sensitive"'], ['VENV', '//host/venv'], ['VENV', '/private-path/missing'],
    ['PORT', '80'], ['PORT', '70000'], ['PORT', '0'], ['PORT', '127.0.0.1:11434'],
    ['PORT', '11434/endpoint'], ['PORT', 'https://wrong.test'],
    ['MODEL', 'sk-sensitive'], ['MODEL', 'AIzasensitive'], ['MODEL', 'model:cloud'],
    ['MODEL', 'cloud/model'], ['MODEL', 'https://wrong.test'], ['MODEL', '../model']
  ]) {
    const env = { ...options, ['ROOM_ANTIGRAVITY_' + field]: value };
    const service = new Antigravity({ env });
    assert.equal(service.list()[0].available, false);
    assert.ok(!JSON.stringify(service.list()).includes('sensitive'));
    await assert.rejects(service.ask(input), rejected('setup'));
  }
});

test('an executable shell shim named python is never launched', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'council-ag-bad-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  writeFileSync(join(dir, 'pyvenv.cfg'), 'include-system-site-packages = false\nversion = 3.12.0\n');
  const bin = join(dir, windows ? 'Scripts' : 'bin');
  mkdirSync(bin);
  writeFileSync(join(bin, windows ? 'python.exe' : 'python'), '#!/bin/sh\nexit 1\n', { mode: 0o700 });
  const service = new Antigravity({ env: { ...options, ROOM_ANTIGRAVITY_VENV: dir } });
  await assert.rejects(service.ask(input), rejected('setup'));
});

// A real isolated Python process imports only this test-double package from
// an empty temporary venv. It never imports or starts Google's native runtime.
const fakeSdk = `
import asyncio, contextlib, http.client, json, os, sys, uuid
from pathlib import Path
from types import SimpleNamespace as Obj
from urllib.parse import urlparse

assert sys.flags.isolated and sys.flags.no_site and sys.flags.dont_write_bytecode
assert not any(k in os.environ for k in (
    'GOOGLE_APPLICATION_CREDENTIALS', 'GEMINI_API_KEY', 'OPENAI_API_KEY',
    'GOOGLE_API_KEY', 'ANTIGRAVITY_TOKEN', 'PYTHONPATH', 'HTTP_PROXY', 'HTTPS_PROXY'))
assert os.environ['PATH'] == ''
assert Path(os.environ['ANTIGRAVITY_HARNESS_PATH']).parent.name == 'bin'
assert not (Path.cwd() / 'unsafe-startup').exists()

class Text(Obj): pass
class Thought(Obj): pass
class Tool(Obj): pass
types = Obj(Text=Text, Thought=Thought, BudgetConfig=Obj,
            SessionContinuationMode=Obj(CREATE_ONLY='create'),
            StopReason=Obj(UNSPECIFIED='normal', MAX_MODEL_CALLS_EXCEEDED='one-call'))
policy = Obj(deny_all=lambda: 'deny')
AgentBehavior = Obj(MINIMAL='minimal')
RetryConfig = ModelAPIRetryConfig = ModelOutputRetryConfig = Obj
CapabilitiesConfig = LocalOpenAIAgentConfig = Obj

class Agent:
    def __init__(self, config):
        self.endpoint = urlparse(config.base_url)
        assert self.endpoint.scheme == 'http' and self.endpoint.hostname == '127.0.0.1'
        assert self.endpoint.path.endswith('/v1') and uuid.UUID(self.endpoint.path.split('/')[1])
        assert config.model == 'mock:7b'
        assert config.capabilities.enabled_tools == []
        assert config.capabilities.enable_subagents is False
        assert config.capabilities.agent_behavior == 'minimal'
        assert config.policies == ['deny']
        assert config.tools == config.hooks == config.triggers == config.mcp_servers == []
        assert config.subagents == config.inline_skills == config.skills_paths == []
        assert config.session_continuation_mode == 'create'
        assert config.budget_config.max_model_calls == 1
        assert config.retry_config.api_retry.max_retries == 0
        assert config.retry_config.model_output_retry.max_retries == 0
        assert not hasattr(config, 'api_key')
        self.config = config
        self.conversation_id = str(uuid.UUID(config.conversation_id))
        for folder in [config.save_dir, config.app_data_dir] + config.workspaces:
            assert Path(folder).parent == Path.cwd()
            assert Path(folder).is_dir()
        assert Path.home() == Path.cwd()
        (Path(config.save_dir) / 'history').write_text('sensitive')

    async def __aenter__(self): return self
    async def __aexit__(self, *args): pass

    async def chat(self, prompt):
        assert prompt not in sys.argv
        print('sensitive diagnostics')
        if prompt == 'error': raise RuntimeError('sensitive')
        if prompt == 'stall': await asyncio.sleep(15)
        if prompt == 'no-id': self.conversation_id = ''
        text = json.dumps(dict(prompt=prompt, path=Path.cwd().name, instructions=self.config.system_instructions))
        payload = json.dumps(dict(
            model=('other' if prompt == 'bad-request-model' else self.config.model), stream=True,
            tool_choice=('auto' if prompt == 'bad-request-tool' else 'none'),
            messages=[dict(role='system',content=str(Path.cwd())),dict(role='user',content=text)]))
        def send():
            with contextlib.closing(http.client.HTTPConnection(self.endpoint.hostname, self.endpoint.port, timeout=5)) as conn:
                conn.request("POST", self.endpoint.path + "/chat/completions", body=payload,
                             headers={"Content-Type": "application/json"})
                response = conn.getresponse()
                data = response.read()
                if response.status == 200:
                    assert data.endswith(b'data: [DONE]\\n\\n')
                return response.status
        if prompt != 'skip-model':
            assert send() == 200
            if prompt == 'second-call': assert send() == 403
        async def stream():
            yield Thought(text='sensitive')
            yield Text(text=' ')
            if prompt == 'tool': yield Tool(name='arbitrary')
            if prompt == 'oversize': yield Text(text='x' * 48001)
            if prompt != 'empty':
                yield Text(text='different' if prompt == 'mismatch' else text)
        reason = 'normal' if prompt == 'normal' else ('budget' if prompt == 'incomplete' else 'one-call')
        return Obj(chunks=stream(), stop_reason=reason)
`;

// This is the entire local model for the test. It echoes only the synthetic
// request. Never connect to the default port or any real model provider.
async function localModel(t) {
  const requests = [];
  const server = createServer(async (req, res) => {
    const data = [];
    for await (const c of req) data.push(c);
    if (req.url !== '/v1/chat/completions') {
      requests.push({ path: req.url });
      res.writeHead(404).end();
      return;
    }
    const body = JSON.parse(Buffer.concat(data));
    const content = body.messages[1].content;
    const { prompt } = JSON.parse(content);
    requests.push({ path: req.url, headers: req.headers, body });
    if (prompt === 'redirect') return res.writeHead(307, { location: '/unexpected' }).end();
    if (prompt === 'http-error') return res.writeHead(503).end('sensitive');
    res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8' });
    const frame = (delta, finish_reason) => 'data: ' + JSON.stringify({
      id: 'fake-id', model: prompt === 'wrong-model' ? 'other' : model,
      choices: [{ index: 0, delta, finish_reason }]
    }) + '\r\n\r\n';
    const chunk = frame({ role: 'assistant', content,
      ...(prompt === 'model-tool' && { tool_calls: [{ type: 'function' }] }) }, null);
    res.write(chunk);
    if (prompt !== 'interrupted') res.write(frame({}, prompt === 'length' ? 'length' : 'stop'));
    if (prompt !== 'short-stream') res.write('data: [DONE]\r\n\r\n');
    if (prompt === 'late-data') res.write(chunk);
    res.end();
  });
  await new Promise((resolve, reject) => server.once('error', reject).listen(0, '127.0.0.1', resolve));
  t.after(() => { server.close(); server.closeAllConnections(); });
  return { port: String(server.address().port), requests };
}

test('dedicated Python worker uses the pinned, no-tools local-only SDK contract', { timeout: 25_000 }, async t => {
  const python = process.env.ROOM_TEST_PYTHON || (windows ? 'python.exe' : 'python3');
  const dir = mkdtempSync(join(tmpdir(), 'council-ag-test-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const isolated = { cwd: dir, shell: false, windowsHide: true, timeout: 6000, encoding: 'utf8',
    env: { PATH: process.env.PATH || '', HOME: dir, USERPROFILE: dir, TMPDIR: dir,
      ...(windows && { SystemRoot: process.env.SystemRoot, TEMP: dir, TMP: dir }) } };
  const probe = spawnSync(python, ['-I', '-B', '-S', '-c', 'import sys; print(sys.version_info.minor)'], isolated);
  if (probe.status !== 0 || Number(probe.stdout) < 10) {
    t.skip('Optional worker integration requires Python 3.10+ with venv. Set ROOM_TEST_PYTHON to its absolute path.');
    return;
  }
  const venv = join(dir, 'dedicated venv');
  const made = spawnSync(python, ['-I', '-B', '-S', '-m', 'venv', '--without-pip', venv], isolated);
  assert.equal(made.status, 0, 'Could not create an empty local Python venv');
  const { port, requests } = await localModel(t);
  const env = { ...options, ROOM_ANTIGRAVITY_PORT: port, ROOM_ANTIGRAVITY_VENV: venv };
  const service = new Antigravity({ env });
  t.after(() => service.close());
  assert.equal(service.list()[0].available, false);
  const site = join(venv, windows ? 'Lib' : 'lib/python3.' + Number(probe.stdout), 'site-packages');
  const info = join(site, 'google_antigravity-0.1.24.dist-info');
  const sdk = join(site, 'google', 'antigravity');
  mkdirSync(info, { recursive: true });
  mkdirSync(join(sdk, 'bin'), { recursive: true });
  writeFileSync(join(site, 'unsafe.pth'), 'import pathlib; pathlib.Path("unsafe-startup").touch()\n');
  writeFileSync(join(info, 'METADATA'), 'Name: google-antigravity\nVersion: 0.1.24\n');
  writeFileSync(join(sdk, '__init__.py'), fakeSdk);
  writeFileSync(join(sdk, 'bin', windows ? 'localharness.exe' : 'localharness'), '', { mode: 0o700 });
  assert.equal(service.list()[0].available, true);
  assert.equal(service.list()[0].model, model);

  await t.test('an otherwise valid installation refuses a remote target or mismatched distribution', () => {
    for (const overrides of [
      { ROOM_ANTIGRAVITY_MODEL: 'cloud/other' }, { ROOM_ANTIGRAVITY_MODEL: 'sensitive:cloud' },
      { ROOM_ANTIGRAVITY_MODEL: 'sk-sensitive' }, { ROOM_ANTIGRAVITY_PORT: 'https://wrong.test' },
      { ROOM_ANTIGRAVITY_PORT: '11434@wrong.test' }, { ROOM_ANTIGRAVITY_PORT: '65536' }
    ]) {
      const invalid = new Antigravity({ env: { ...env, ...overrides } });
      assert.equal(invalid.list()[0].available, false);
      assert.ok(!JSON.stringify(invalid.list()).includes('sensitive'));
    }
    writeFileSync(join(info, 'METADATA'), 'Name: google-antigravity\nVersion: 0.1.23\n');
    assert.equal(service.list()[0].available, false);
    writeFileSync(join(info, 'METADATA'), 'Name: google-antigravity\nVersion: 0.1.24\n');
  });

  await t.test('invalid target, unapproved text and oversized content cannot enter the worker', async () => {
    for (const changes of [
      { source: 'gemini' }, { model: 'other' }, { prompt: ' ' }, { instructions: '' },
      { prompt: 'x'.repeat(32001) }, { instructions: 'x'.repeat(3001) }
    ]) await assert.rejects(service.ask({ ...input, ...changes }), rejected('input'));
    await assert.rejects(service.ask({ ...input, confirmed: 1 }), rejected('consent'));
    await assert.rejects(service.ask({ ...input, signal: AbortSignal.abort() }), { name: 'AbortError' });
  });

  await t.test('each confirmed request gets a fresh disposable directory, literal input and separate receipt', async () => {
    const prompts = ['不要运行 $(test) 或 /command', '分行\n中文和 🌍'];
    const results = await Promise.all(prompts.map(prompt => service.ask({ ...input, prompt })));
    const answers = results.map(r => JSON.parse(r.text));
    assert.notEqual(results[0].turnId, results[1].turnId);
    assert.notEqual(answers[0].path, answers[1].path);
    assert.deepEqual(answers.map(a => a.prompt), prompts);
    for (const answer of answers) {
      assert.equal(answer.instructions, input.instructions);
      assert.match(answer.path, /^council-antigravity-/);
      assert.equal(existsSync(join(tmpdir(), answer.path)), false);
    }
    assert.ok(!JSON.stringify(results).includes('sensitive'));
    assert.equal(requests.length, 2);
    for (const { headers, body } of requests) {
      assert.equal(headers.authorization, undefined);
      assert.equal(body.model, model);
      assert.equal(body.tool_choice, 'none');
      assert.equal(body.max_completion_tokens, 8192);
      assert.equal(body.messages[0].content, '[workspace]');
    }
  });

  await t.test('the worker cannot change model, retry or assert a reply without a matching stream', async () => {
    const before = requests.length;
    for (const prompt of ['bad-request-tool', 'bad-request-model', 'skip-model']) {
      await assert.rejects(service.ask({ ...input, prompt }), rejected('failed'));
    }
    assert.equal(requests.length, before);
    for (const prompt of ['normal', 'second-call']) {
      const result = await service.ask({ ...input, prompt });
      assert.equal(JSON.parse(result.text).prompt, prompt);
    }
    assert.equal(requests.length, before + 2);
    await assert.rejects(service.ask({ ...input, prompt: 'mismatch' }), rejected('failed'));
  });

  await t.test('model failures, redirects, tools, truncation and extra frames cannot publish any answer', async () => {
    for (const prompt of ['redirect', 'http-error', 'model-tool', 'interrupted', 'short-stream', 'wrong-model', 'length', 'late-data']) {
      const before = requests.length;
      await assert.rejects(service.ask({ ...input, prompt }), rejected('failed'));
      assert.equal(requests.length, before + 1);
    }
  });

  await t.test('tools, budget interruptions, missing receipts and SDK errors never become answers', async () => {
    for (const prompt of ['tool', 'incomplete', 'empty', 'no-id', 'oversize', 'error']) {
      await assert.rejects(service.ask({ ...input, prompt }), rejected('failed'));
    }
  });

  await t.test('abort and timeout stop even a hanging agent', async sub => {
    const stop = new AbortController();
    const pending = service.ask({ ...input, signal: stop.signal, prompt: 'stall' });
    setTimeout(() => stop.abort(), 170);
    await assert.rejects(pending, { name: 'AbortError' });
    const timeout = AbortSignal.timeout.bind(AbortSignal);
    sub.mock.method(AbortSignal, 'timeout', () => timeout(170));
    await assert.rejects(service.ask({ ...input, prompt: 'stall' }), rejected('timeout'));
  });

  await t.test('close cancels live work and prevents reuse', async () => {
    const active = service.ask({ ...input, prompt: 'stall' });
    setTimeout(() => service.close(), 170);
    await assert.rejects(active, { name: 'AbortError' });
    assert.equal(service.list()[0].available, false);
    await assert.rejects(service.ask(input), { name: 'AbortError' });
  });
});
