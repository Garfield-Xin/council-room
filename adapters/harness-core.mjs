// This worker is sealed into the optional archive. It never loads a user profile,
// terminal, credentials, persistence plugin, tool backend or network adapter.
import { createInterface } from 'node:readline';
import { Context } from '@deepseek-ai/cordis';
import Session from '@deepseek-ai/dsh-session';
import Projections from '@deepseek-ai/dsh-session-projection';
import Llm, { LlmAdapter, createUserMessage } from '@deepseek-ai/dsh-llm';
import SystemPrompt from '@deepseek-ai/dsh-system-prompt';
import Tools from '@deepseek-ai/dsh-tools';
import Agents from '@deepseek-ai/dsh-agent';
import AgentLoop from '@deepseek-ai/dsh-agent-loop';

const protocol = 'room.harness-core/1';
const model = process.env.ROOM_HARNESS_MODEL;
const provider = 'room-local';
const deny = () => { throw new Error('Unsupported Harness operation'); };
if (!model || !process.permission ||
    ['net', 'fs.write', 'child', 'worker', 'addons'].some(p => process.permission.has(p))) deny();

const input = createInterface({ input: process.stdin, terminal: false });
const lines = input[Symbol.asyncIterator]();
const send = fields => process.stdout.write(JSON.stringify({ protocol, model, ...fields }) + '\n');
async function receive(type) {
  const { value } = await lines.next();
  const message = JSON.parse(value);
  if (message.protocol !== protocol || message.model !== model || message.type !== type) deny();
  return message;
}

// The host accepts a single empty request to infer the *original* user text.
// Neither endpoint, headers, model, nor any content is selected by the SDK.
class LocalText extends LlmAdapter {
  async *stream(options) {
    const [user] = options.messages;
    if (this.called || options.provider !== provider || options.model !== model || options.purpose ||
        options.tools?.length || options.messages.length !== 1 || user.role !== 'user' ||
        user.content.length !== 1 || user.content[0].type !== 'text' ||
        user.content[0].text !== this.request.prompt || options.signal?.aborted) deny();
    this.called = true;
    const { sessionId } = this.request;
    send({ type: 'infer', sessionId });
    const reply = await receive('completion');
    if (reply.sessionId !== sessionId || typeof reply.text !== 'string' || !reply.text.trim()) deny();
    const { text } = reply;
    yield { type: 'block-start', index: 0, blockType: 'text' };
    yield { type: 'text-delta', index: 0, text };
    yield { type: 'block-end', index: 0, block: { type: 'text', text } };
    yield { type: 'finish', reason: { kind: 'stop' } };
  }
}

async function turn(ctx) {
  await ctx.plugin(Session);
  await ctx.plugin(Projections);
  await ctx.plugin(Llm);
  await ctx.plugin(SystemPrompt, { includeHarnessIdentity: false, includeRuntimeContext: false, personaPrefix: '' });
  await ctx.plugin(Tools);
  ctx.tools.setExecutor({
    describe(definitions) {
      if (definitions.length) deny();
      return { schemas: [], knownNames: [] };
    },
    execute: deny
  });
  const local = new LocalText();
  ctx.llm.registerAdapter([provider], local);
  await ctx.plugin(Agents);
  await ctx.plugin(AgentLoop, { agents: [] });
  if (ctx.get('sessionPersistence') || ctx.get('fs') || ctx.get('subprocess')) deny();
  send({ type: 'ready', localOnly: true, tools: false, billing: false, persistent: false });
  const request = await receive('ask');
  const { sessionId, prompt } = request;
  local.request = request;
  const handle = await ctx.agents.create({ sessionId, agentOptions: { provider, model, maxTokens: 1024 } });
  try {
    let output, complete = false, invalid = false;
    ctx.on('agent/error', () => { invalid = true; });
    ctx.on('session/event', (session, { type, data }) => {
      if (session !== handle.agent.session || session.id !== sessionId) invalid = true;
      if (type === 'assistant/message') {
        if (output || data.interrupted) invalid = true;
        output = data.message;
      }
      if (type.startsWith('tool/') || type === 'assistant/attempt') invalid = true;
      if (type === 'turn/end') {
        if (complete || data.reason.kind !== 'completed') invalid = true;
        complete = true;
      }
    });
    handle.agent.followup(createUserMessage({ content: [{ type: 'text', text: prompt }], source: { kind: 'user' } }));
    await handle.agent.whenIdle();
    if (invalid || !complete || !local.called || output?.content?.length !== 1 ||
        output.content[0].type !== 'text') deny();
    return { type: 'result', sessionId, turnId: output.id, text: output.content[0].text };
  } finally {
    await handle.dispose();
  }
}

const ctx = new Context();
let result;
try {
  result = await turn(ctx);
} finally {
  input.close();
  await ctx.fiber.dispose();
}
send(result);
