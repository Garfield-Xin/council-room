// All model and billing boundaries are fakes. No local model, profile,
// authentication service, external host or optional core is required.
import test from 'node:test';
import assert from 'node:assert/strict';
import { setImmediate as nextTick } from 'node:timers/promises';
import { Hub } from '../lib/hub.mjs';
import { Council } from '../lib/council.mjs';
import { ExternalProviders } from '../lib/providers.mjs';
import { Store } from '../lib/store.mjs';

const keys = { deepseek: 'fixture-only-deep', openai: 'fixture-only-open' };
const absent = { list: () => [] };
const env = {
  ROOM_ENABLE_API: '1', ROOM_DEEPSEEK_KEY: 'fixture-ambient-deep', ROOM_OPENAI_KEY: 'fixture-ambient-open'
};
const configure = (source, key) => ({ source, key, confirmed: true });

test('application hubs require per-session cloud keys and never inherit the previous owner', async t => {
  let requests = 0;
  function session() {
    const hub = new Hub({ env, fetchImpl: () => { requests++; throw Error('Offline'); }, custom: absent, gravity: absent });
    t.after(() => hub.close());
    return hub;
  }
  const first = session();
  const ready = hub => hub.list().filter(s => s.available).map(s => s.id);
  assert.deepEqual(ready(first), []);
  for (const [source, key] of Object.entries(keys)) first.configure(configure(source, key));
  assert.deepEqual(ready(first), ['deepseek', 'openai']);
  assert.doesNotMatch(JSON.stringify(first.list()), /fixture-/);
  first.close();
  const second = session();
  assert.deepEqual(ready(second), []);
  assert.throws(() => second.select('deepseek'));
  assert.equal(requests, 0);
});

test('a confirmed round starts three independent sources concurrently and stores only their receipts', async t => {
  const requests = [], resume = Promise.withResolvers();
  const api = new ExternalProviders({ env: {}, fetchImpl: async (url, init) => {
    const source = new Map([
      ['https://api.deepseek.com/chat/completions', 'deepseek'],
      ['https://api.openai.com/v1/responses', 'openai']
    ]).get(url);
    requests.push({ source, authorization: init.headers.authorization, body: JSON.parse(init.body) });
    await resume.promise;
    if (source === 'deepseek') return Response.json({ id: 'receipt-deep', choices: [
      { finish_reason: 'stop', message: { role: 'assistant', content: 'answer-deep' } }
    ] });
    if (source === 'openai') return Response.json({ id: 'receipt-open', status: 'completed', output: [
      { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'answer-open' }] }
    ] });
    throw Error('Unrecognized mock route');
  } });
  // Replace just the local core. The optional pinned-core integration suite
  // separately tests its real process boundary against a loopback stub.
  const fixed = {
    list: () => api.list().map(r => r.id === 'harness' ? { ...r, model: 'local-text', available: true } : r),
    configure: data => api.configure(data),
    close: () => api.close(),
    async ask(data) {
      if (data.source !== 'harness') return api.ask(data);
      assert.equal(data.confirmed, true);
      assert.equal(data.model, 'local-text');
      requests.push({ source: 'harness', body: { instructions: data.instructions, prompt: data.prompt } });
      await resume.promise;
      return { text: 'answer-local', turnId: 'receipt-local', model: data.model };
    }
  };
  const hub = new Hub({ env: {}, fixed, custom: absent, gravity: absent,
    fetchImpl: () => { throw Error('Unexpected request'); } });
  for (const [source, key] of Object.entries(keys)) hub.configure(configure(source, key));
  hub.select('deepseek');
  const room = new Council(new Store(), hub, { label: 'temporary' }, hub.catalog[0].id);
  t.after(() => { resume.resolve(); room.close(); hub.close(); });
  room.change({ op: 'model', member: 'strategy', source: 'openai', confirmed: true });
  room.change({ op: 'model', member: 'risk', source: 'harness', confirmed: true });
  const { id, revision } = room.state().room;
  const query = { id, revision, mode: 'custom', selected: ['host', 'strategy', 'risk'], text: '核对分工' };
  const preview = room.preview(query);
  assert.equal(preview.confirm, true);
  assert.deepEqual(preview.destinations.map(s => [s.source, s.metered]), [
    ['deepseek', true], ['openai', true], ['harness', false]
  ]);
  assert.throws(() => room.send(preview.ticket, false));
  assert.equal(requests.length, 0);
  const ticket = room.preview(query).ticket;
  room.send(ticket, true);
  assert.throws(() => room.send(ticket, true));
  await nextTick();
  assert.deepEqual(requests.map(r => r.source).sort(), ['deepseek', 'harness', 'openai']);
  assert.equal(room.state().messages.some(m => m.turnId), false);
  for (const request of requests) {
    const { source, body, authorization } = request;
    assert.equal(authorization, source === 'harness' ? undefined : 'Bearer ' + keys[source]);
    assert.match(JSON.stringify(body), /核对分工/);
    assert.doesNotMatch(JSON.stringify(body), /fixture-|answer-/);
  }
  resume.resolve();
  for (let tick = 0; tick < 10 && room.count; tick++) await nextTick();
  assert.equal(room.count, 0);
  const state = room.state();
  assert.doesNotMatch(JSON.stringify(state), /fixture-/);
  assert.deepEqual(state.messages.filter(m => m.turnId).map(m => [m.actor, m.source, m.turnId, m.text]).sort(), [
    ['host', 'deepseek', 'receipt-deep', 'answer-deep'],
    ['risk', 'harness', 'receipt-local', 'answer-local'],
    ['strategy', 'openai', 'receipt-open', 'answer-open']
  ]);
  assert.equal(requests.length, 3);
});

test('ChatGPT, Codex, four preset APIs, a compatible vendor and both local engines can share one independent round', async t => {
  const { Connectors } = await import('../lib/connectors.mjs');
  const gate = Promise.withResolvers(), requests = [];
  const passwords = { deepseek:'fixture-d', openai:'fixture-o', gemini:'fixture-g', claude:'fixture-c', custom:'fixture-x', gpt:'fixture-plan' };
  async function record(source, body, token) {
    requests.push({source,body,token});
    await gate.promise;
    return 'reply-from-' + source;
  }
  const chat = (model,text) => ({ id:'chat-receipt',model,choices:[{message:{role:'assistant',content:text},finish_reason:'stop'}] });
  const response = (model,text) => ({id:'resp-test',status:'completed',model,output:[
    {type:'message',role:'assistant',phase:'final_answer',content:[{type:'output_text',text}]}]});
  const local = id => ({
    list:()=>[{id,model:id==='codex'?'':'test-local',name:id,available:true}],
    async ask({prompt,model,confirmed}) {
      assert.ok(confirmed);
      return {text:await record(id,prompt),turnId:'rcpt-'+id,model};
    }
  });
  const fetchImpl = async (url,init) => {
    if(url.endsWith('/models'))return Response.json({models:[{slug:'test-model',display_name:'Test',visibility:'list'}]});
    const body=JSON.parse(init.body);
    const source=body.messages?'deepseek':body.stream?'gpt':'openai';
    const answer=await record(source,body,init.headers.authorization);
    if(source==='deepseek')return Response.json(chat(body.model,answer));
    const output=response(body.model,answer);
    if(source==='gpt')return new Response('data: '+JSON.stringify({type:'response.completed',response:output})+'\n\n',
      {headers:{'content-type':'text/event-stream'}});
    return Response.json(output);
  };
  const presets=new ExternalProviders({env:{},fetchImpl});
  const harness=local('harness');
  const fixed={
    list:()=>presets.list().map(p=>p.id==='harness'?harness.list()[0]:p),
    configure:data=>presets.configure(data),
    close:()=>presets.close(),
    ask:data=>data.source==='harness'?harness.ask(data):presets.ask(data)
  };
  const custom=new Connectors({resolve:async()=>[{family:4,address:'1.1.1.1'}],
    post:async({url,headers,body})=>{
      const source=({'generativelanguage.googleapis.com':'gemini','api.anthropic.com':'claude','vendor.example':'custom'})[url.hostname];
      const result=await record(source,body,headers.Authorization||headers['x-api-key']);
      if(source==='claude')return {status:200,body:{id:'rcpt',type:'message',role:'assistant',model:body.model,
        stop_reason:'end_turn',content:[{type:'text',text:result}]}};
      return {status:200,body:source==='gemini'?chat(body.model,result):response(body.model,result)};
    }});
  const hub=new Hub({grant:{planEnabled:true,bearer:async()=>passwords.gpt},env:{},fixed,custom,fetchImpl,
    codex:local('codex'),gravity:local('antigravity')});
  await hub.load();
  const c=new Council(new Store(),hub,{},'test-model');
  t.after(()=>{gate.resolve();c.close()});
  const invited=['host'];
  for(const source of ['deepseek','openai','gemini','claude','custom','codex','harness','antigravity']){
    const id=passwords[source]?c.configure({source,key:passwords[source],confirmed:true,model:'test-model',
      ...(source==='custom'?{name:'Vendor',base:'https://vendor.example/v1',format:'responses'}:{})}).id:source;
    invited.push(c.change({op:'create-member',name:'Member'+invited.length,description:'Independent assessment',kind:'guest',
      source:id,model:['antigravity','harness'].includes(id)?'test-local':'test-model'}).id);
  }
  const p=c.preview({id:'hall',revision:c.room('hall').revision,text:'collect-nine-answers',mode:'custom',selected:invited,debate:true});
  assert.equal(p.max,9);
  assert.equal(p.discuss,false);
  assert.equal(requests.length,0);
  assert.equal(p.destinations.filter(x=>x.metered).length,5);
  c.send(p.ticket,true);
  for(let i=0;i<10&&requests.length<9;i++)await nextTick();
  assert.deepEqual(requests.map(x=>x.source).sort(),[...Object.keys(passwords),'antigravity','harness','codex'].sort());
  assert.equal(c.state().messages.filter(m=>m.turnId).length,0);
  for(const {source,body,token} of requests){
    assert.equal(token,source==='claude'?passwords[source]:passwords[source]?'Bearer '+passwords[source]:undefined);
    assert.match(JSON.stringify(body),/collect-nine-answers/);
    assert.doesNotMatch(JSON.stringify(body),/fixture-|reply-from-/);
  }
  gate.resolve();
  for(let i=0;i<20&&c.count;i++)await nextTick();
  assert.equal(c.count,0);
  assert.equal(requests.length,9);
  assert.equal(c.state().messages.filter(m=>m.turnId&&m.text.includes('reply-from-')).length,9);
  assert.doesNotMatch(JSON.stringify(c.state()),/fixture-/);
});
