import test from 'node:test'
import assert from 'node:assert/strict'
import { setImmediate as tick } from 'node:timers/promises'
import { mkdtempSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Council, Problem } from '../lib/council.mjs'
import { Store, StorageError } from '../lib/store.mjs'
import { PlanError } from '../lib/plan.mjs'
import { minutes } from '../lib/minutes.mjs'
import { Desk } from '../lib/desk.mjs'
import { identityFixture, resource } from './identity-fixture.mjs'

const seats = ['host', 'strategy', 'research', 'business', 'tech', 'growth', 'risk']
const custom = (...selected) => ({ mode: 'custom', selected })
const discussion = { ...custom('host', 'tech', 'risk'), debate: true }
const due = 1_900_000_000_000

// All turns are local promises. Manual mode holds every reply independently,
// including late replies from a cancelled round. No account access or timers.
function setup(t, { manual = false, db = new Store() } = {}) {
  const calls = []
  const plan = {
    catalog: [{ id: 'fixture-a', name: 'A' }, { id: 'fixture-b', name: 'B' }],
    block: '', manual, closed: 0,
    ask(options) {
      const wait = Promise.withResolvers()
      const n = calls.length + 1
      const answer = (text, fields = {}) => wait.resolve({ text, turnId: 'fixture-turn-' + n, ...fields })
      calls.push({ ...options, answer, reject: wait.reject })
      if (!plan.manual) answer('fixture-answer-' + n)
      return wait.promise
    },
    close() { this.closed++ }
  }
  const c = new Council(db, plan, { label: 'fixture-account' }, 'fixture-a')
  t.after(() => {
    c.close()
    for (const call of calls) call.answer('after-close')
  })
  const state = (id = 'hall') => c.state(id)
  const change = (op, fields = {}, id = 'hall') =>
    c.change({ id, revision: c.room(id).revision, op, ...fields })
  const preview = (fields = {}, id = 'hall') =>
    c.preview({ id, revision: c.room(id).revision, text: 'fixture-question', mode: 'host', ...fields })
  const start = (fields, id) => {
    const p = preview(fields, id)
    return { ...p, ...c.send(p.ticket) }
  }
  const complete = async (fields, id) => {
    const result = start(fields, id)
    await tick()
    assert.equal(c.count, 0)
    return result
  }
  return { db, c, plan, calls, state, change, preview, start, complete }
}
const project = { kind: 'project', name: '甲方', project: 'fixture-project', description: 'fixture-project-context' }

test('council: empty rooms have seven seats and a separate reviewer, projects and guests require explicit selection', t => {
  const { change, state, calls, preview } = setup(t)
  assert.deepEqual(state().messages, [])
  assert.deepEqual(state().people.map(p => p.id), [...seats, 'audit'])
  assert.deepEqual(state().decisions, [])
  assert.deepEqual(state().watching, [])
  const owner = change('create-member', project).id
  const guest = change('create-member', { kind: 'guest', name: '乙方', description: 'fixture-guest' }).id
  assert.deepEqual(preview().to, ['host'])
  assert.deepEqual(preview({ mode: 'all' }).to, seats)
  assert.deepEqual(preview({ mode: 'smart', text: '预算和技术' }).to, ['host', 'business', 'tech'])
  assert.deepEqual(preview({ text: '@甲方 @乙方 @甲方 明确点名' }).to, [owner, guest])
  assert.deepEqual(preview({ text: 'test@example.invalid' }).to, ['host'])
  assert.deepEqual(preview({ text: '＠风险 复核' }).to, ['risk'])
  assert.equal(preview({ ...custom(owner, guest, 'host'), debate: true }).discuss, false)
  for (const fields of [{ text: '@不存在 帮忙' }, { text: '@独立复核 复核' }, custom('audit'),
    custom('tech', 'tech'), custom('unknown'), custom(), { mode: 'invalid' }]) {
    assert.throws(() => preview(fields), Problem)
  }
  for (const fields of [{ name: '甲方', project: 'other' }, { name: '另一位' },
    { name: '主持', project: 'other' }, { name: '＠伪造', kind: 'guest' }, { kind: 'audit' },
    { name: '系统', kind: 'guest' }, { description: ' ', kind: 'guest' }]) {
    assert.throws(() => change('create-member', { ...project, ...fields }), Problem)
  }
  assert.equal(state().people.length, 10)
  assert.deepEqual(calls, [])
})

test('council: private project consultations, independent review, quotations and exported records stay separate', async t => {
  const { change, c, db, preview, complete, calls, state } = setup(t)
  const owner = change('create-member', project).id
  const dm = 'dm:' + owner
  assert.equal(state(dm).room.kind, 'private')
  assert.equal(state('report').room.kind, 'report')
  assert.throws(() => state('dm:audit'), Problem)
  const a = await complete({ text: '@主持 private-one', ...discussion }, dm)
  const b = await complete({ text: 'review-only', ...discussion }, 'report')
  assert.deepEqual(a.to, [owner])
  assert.deepEqual(b.to, ['audit'])
  assert.equal(a.discuss || b.discuss, false)
  assert.match(calls[0].prompt, /fixture-project-context/)
  assert.match(calls[1].instructions, /独立复核/)
  assert.doesNotMatch(calls[1].prompt, /private-one|fixture-project-context/)
  const privateReply = state(dm).messages.find(m => m.actor === owner)
  const reviewReply = state('report').messages.find(m => m.actor === 'audit')
  await complete({ text: 'private-two', quote: privateReply.id }, dm)
  assert.match(calls[2].prompt, /private-one/)
  assert.match(calls[2].prompt, /用户选中的引文/)
  assert.doesNotMatch(calls[2].prompt, /review-only/)
  for (const id of [dm, 'report']) {
    for (const op of ['decision', 'watch', 'meeting', 'title']) {
      assert.throws(() => change(op, { confirmed: true, text: 'hidden', due, title: 'hidden' }, id), Problem)
    }
    assert.throws(() => minutes(c.room(id), db.messages(id), [], c.people()))
  }
  assert.throws(() => preview({ quote: privateReply.id }), Problem)
  assert.throws(() => preview({ quote: reviewReply.id }), Problem)
  assert.throws(() => preview({ quote: privateReply.id }, 'report'), Problem)
  assert.deepEqual(state().messages, [])
  await complete({ text: '@甲方 public-only' })
  assert.doesNotMatch(calls[3].prompt, /private-one|private-two|review-only|fixture-answer-/)
  const exported = minutes(c.room('hall'), [...db.messages('hall'), ...db.messages(dm), ...db.messages('report')], [], c.people())
  assert.match(exported, /public-only/)
  assert.doesNotMatch(exported, /private-one|private-two|review-only|fixture-answer-[123]|fixture-project-context/)
  assert.deepEqual(state().watching, [])
  assert.deepEqual(state().decisions, [])
})

test('council: daily chat and meeting share one history, while other seats and new rooms receive no unrelated context', async t => {
  const { change, complete, state, preview, calls } = setup(t)
  await complete({ text: 'prior-host-material' })
  const before = state()
  const quote = before.messages.find(m => m.actor === 'host')
  change('meeting', { value: true })
  assert.equal(state().room.meeting, true)
  assert.deepEqual(state().messages, before.messages)
  assert.throws(() => preview({ revision: before.room.revision }), Problem)
  await complete({ ...custom('host', 'risk'), text: 'meeting-question' })
  assert.match(calls[1].prompt, /prior-host-material/)
  assert.match(calls[1].prompt, /fixture-answer-1/)
  assert.doesNotMatch(calls[2].prompt, /prior-host-material|fixture-answer-/)
  change('meeting', { value: false })
  await complete({ text: 'daily-again' })
  assert.match(calls[3].prompt, /meeting-question/)
  assert.match(calls[3].prompt, /fixture-answer-2/)
  assert.doesNotMatch(calls[3].prompt, /fixture-answer-3/)
  await complete({ ...custom('risk'), quote: quote.id, text: 'explicit-sharing' })
  assert.match(calls[4].prompt, /用户选中的引文/)
  assert.match(calls[4].prompt, /fixture-answer-1/)
  assert.doesNotMatch(calls[4].prompt, /prior-host-material/)
  const other = change('new', { title: 'other' }).id
  assert.throws(() => preview({ quote: quote.id }, other), Problem)
  await complete({ text: 'other-question' }, other)
  assert.doesNotMatch(calls[5].prompt, /prior-host-material|meeting-question|fixture-answer-/)
  assert.equal(state().room.id, 'hall')
  assert.equal(state().room.meeting, false)
  assert.equal(state().messages.filter(m => m.phase === 'question').length, 4)
})

test('council: first round starts in parallel, disagreement produces two direct responses before one final summary', async t => {
  const { calls, start, state, c, plan, complete } = setup(t, { manual: true })
  const sent = start(discussion)
  assert.equal(sent.discuss, true)
  assert.equal(sent.max, 6)
  assert.equal(calls.length, 0)
  await tick()
  assert.equal(calls.length, 3)
  assert.deepEqual(state().active[0].progress.map(p => p.status), ['思考中', '思考中', '思考中'])
  for (const call of calls) assert.doesNotMatch(call.prompt, /tech-first|risk-first|host-first/)
  calls[2].answer('risk-first\n[[反对]]')
  calls[1].answer('tech-first\n[[赞同]]')
  await tick()
  assert.equal(calls.length, 3)
  calls[0].answer('host-first\n[[反对]]')
  await tick()
  assert.equal(calls.length, 5)
  assert.equal(state().active[0].stage, '回应分歧')
  for (const call of calls.slice(3)) {
    assert.match(call.instructions, /具体分歧/)
    assert.match(call.prompt, /tech-first/)
    assert.match(call.prompt, /risk-first/)
    assert.doesNotMatch(call.prompt, /host-first/)
  }
  calls[3].answer('tech-follow')
  await tick()
  assert.equal(calls.length, 5)
  calls[4].answer('risk-follow')
  await tick()
  assert.equal(calls.length, 6)
  assert.equal(state().active[0].stage, '整理意见')
  for (const raw of ['host-first', 'tech-first', 'risk-first', 'tech-follow', 'risk-follow']) {
    assert.ok(calls[5].prompt.includes(raw))
  }
  calls[5].answer('summary-only')
  await tick()
  assert.equal(c.count, 0)
  const rows = state().messages
  const first = rows.filter(x => x.phase === 'first')
  assert.equal(first.find(m => m.actor === 'host').text, 'host-first\n[[反对]]')
  assert.equal(first.find(m => m.actor === 'tech').stance, '赞同')
  assert.equal(first.find(m => m.actor === 'risk').text, 'risk-first')
  for (const reply of rows.filter(x => x.phase === 'rebuttal')) {
    assert.equal(reply.quote, first.find(x => x.actor === (reply.actor === 'risk' ? 'tech' : 'risk')).id)
  }
  assert.equal(rows.filter(m => m.phase === 'moderate').length, 1)
  assert.equal(new Set(rows.filter(m => m.turnId).map(m => m.turnId)).size, 6)
  assert.ok(rows.every(m => m.round === sent.round))
  assert.deepEqual(state().decisions, [])
  plan.manual = false
  await complete({ ...custom('tech'), text: 'next-step' })
  assert.match(calls[6].prompt, /risk-follow/)
  assert.match(calls[6].prompt, /summary-only/)
})

test('council: consensus does not provoke a rebuttal, literal markers survive private or non-debate answers', async t => {
  const { start, calls, state, c } = setup(t, { manual: true })
  start(discussion)
  await tick()
  calls[0].answer('host-answer')
  calls[1].answer('A\n[[赞同]]')
  calls[2].answer('B\n[[赞同]]')
  await tick()
  assert.equal(calls.length, 4)
  assert.match(calls[3].instructions, /保留反例/)
  calls[3].answer('close')
  await tick()
  assert.equal(c.count, 0)
  assert.equal(state().messages.filter(m => m.phase === 'rebuttal').length, 0)
  start({ text: 'return literal' }, 'dm:tech')
  await tick()
  calls[4].answer('[[赞同]]')
  await tick()
  assert.equal(state('dm:tech').messages.find(m => m.actor === 'tech').text, '[[赞同]]')
  start({ ...custom('risk'), text: 'return literal' })
  await tick()
  calls[5].answer('literal [[反对]]')
  await tick()
  assert.equal(state().messages.find(m => m.turnId === 'fixture-turn-6').text, 'literal [[反对]]')
})

test('council: two invited seats respond directly without silently adding a host or a second debate cycle', async t => {
  const { start, calls, state } = setup(t, { manual: true })
  const round = start({ ...custom('strategy', 'research'), debate: true })
  assert.deepEqual(round.to, ['strategy', 'research'])
  assert.equal(round.max, 4)
  await tick()
  calls[0].answer('option-a\n[[赞同]]')
  calls[1].answer('option-b\n[[反对]]')
  await tick()
  assert.equal(calls.length, 4)
  calls[2].answer('rebuttal-a\n[[赞同]]')
  calls[3].answer('rebuttal-b\n[[反对]]')
  await tick()
  const result = state()
  assert.equal(result.active.length, 0)
  assert.equal(calls.length, round.max)
  assert.equal(result.messages.some(m => m.actor === 'host'), false)
  assert.deepEqual(result.messages.filter(m => m.phase === 'rebuttal').map(m => m.text),
    ['rebuttal-a\n[[赞同]]', 'rebuttal-b\n[[反对]]'])
})

test('council: stopping during rebuttals suppresses the pending summary and leaves both responses marked late', async t => {
  const { start, calls, state, change } = setup(t, { manual: true })
  const { round } = start(discussion)
  await tick()
  calls[0].answer('host-first')
  calls[1].answer('positive\n[[赞同]]')
  calls[2].answer('negative\n[[反对]]')
  await tick()
  assert.equal(calls.length, 5)
  change('stop', { round })
  for (const call of calls.slice(3)) {
    assert.equal(call.signal.aborted, true)
    call.answer('fixture-late-rebuttal')
  }
  await tick()
  const s = state()
  assert.equal(calls.length, 5)
  assert.equal(s.active.length, 0)
  assert.equal(s.messages.filter(m => m.phase === 'late').length, 2)
  assert.equal(s.messages.some(m => m.phase === 'moderate'), false)
  assert.equal(s.room.stopped, true)
})

test('council: malformed content and oversize audiences cannot leave a usable ticket or dispatch requests', t => {
  const { c, calls, change, preview, state } = setup(t)
  const previous = preview()
  for (const text of ['', '   ', 123, null, {}, 'a\u0000b', 'x\u202eY', '\ud800', 'A'.repeat(8001)]) {
    assert.throws(() => preview({ text }), Problem)
  }
  assert.throws(() => c.send(previous.ticket), Problem)
  const others = ['甲席', '乙席', '丙席', '丁席'].map(name =>
    change('create-member', { name, kind: 'guest', description: 'fixture-context' }).id)
  assert.equal(preview(custom(...seats, ...others.slice(0, 3))).to.length, 10)
  assert.throws(() => preview(custom(...seats, ...others)), Problem)
  assert.throws(() => preview({ quote: 'missing' }), Problem)
  assert.deepEqual(state().messages, [])
  assert.deepEqual(calls, [])
})

test('council: member names cannot contain mention delimiters that silently redirect to another seat', t => {
  const { change, calls, state } = setup(t)
  for (const name of ['主持.甲', '主持．甲', '主持。甲', '主持,甲', '主持，甲']) {
    assert.throws(() => change('create-member', { kind: 'guest', name, description: 'fixture-context' }), Problem)
  }
  assert.deepEqual(state().people.map(p => p.id), [...seats, 'audit'])
  assert.deepEqual(calls, [])
})

test('council: non-string quotations produce a validation error before any database parameter binding', t => {
  const { c, preview, state, calls } = setup(t)
  const valid = preview()
  for (const quote of [{ x: 'fixture' }, ['fixture'], true, 17]) {
    assert.throws(() => preview({ quote }), Problem)
  }
  assert.throws(() => c.send(valid.ticket), Problem)
  assert.deepEqual(state().messages, [])
  assert.deepEqual(calls, [])
})

test('council: optional intervention is visible up front, skipping gives neither a fake answer nor future history', async t => {
  const { start, preview, calls, state, complete, plan } = setup(t, { manual: true })
  const question = { text: '发布', mode: 'smart' }
  assert.deepEqual(preview(question).to, ['host', 'strategy'])
  const invited = start({ ...question, invite: true })
  assert.deepEqual(invited.to, ['host', 'strategy', 'risk'])
  assert.equal(invited.optional, 'risk')
  await tick()
  calls[0].answer('first')
  calls[1].answer('second')
  assert.match(calls[2].instructions, /略过/)
  calls[2].answer('[[略过]]')
  await tick()
  assert.equal(state().messages.some(x => x.actor === 'risk'), false)
  assert.equal(state().messages.at(-1).progress.at(-1).status, '本轮略过')
  plan.manual = false
  await complete({ ...custom('risk'), text: 'other' })
  assert.doesNotMatch(calls[3].prompt, /发布|first|second/)
})

test('council: cancelling before dispatch leaves no pending status, and a stopped room requires explicit continuation', async t => {
  const { start, calls, change, state, preview, complete } = setup(t)
  const { round } = start(discussion)
  assert.throws(() => change('stop', { round: 'stale' }), Problem)
  change('stop', { round })
  assert.equal(state().active[0].stopping, true)
  assert.throws(() => change('continue'), Problem)
  await tick()
  assert.deepEqual(calls, [])
  assert.equal(state().room.stopped, true)
  assert.equal(state().room.running, null)
  assert.deepEqual(state().messages.at(-1).progress.map(x => x.status), ['未投递', '未投递', '未投递'])
  assert.throws(() => preview(), Problem)
  change('continue')
  await complete({ text: 'resume' })
  assert.equal(calls.length, 1)
  assert.doesNotMatch(calls[0].prompt, /fixture-question/)
})

test('council: mid-round stop cancels every call, skips follow-ups and isolates late evidence', async t => {
  const { start, calls, change, state, preview, complete, plan } = setup(t, { manual: true })
  const { round } = start(discussion)
  await tick()
  calls[1].answer('early\n[[赞同]]')
  await tick()
  change('stop', { round })
  assert.ok(calls.every(call => call.signal.aborted))
  calls[0].reject(Error('fixture-hidden-provider-detail'))
  calls[2].answer('late-answer\n[[反对]]')
  await tick()
  assert.equal(calls.length, 3)
  const s = state()
  assert.equal(s.room.stopped, true)
  const late = s.messages.find(m => m.phase === 'late')
  assert.equal(late.actor, 'risk')
  assert.equal(s.messages.some(m => ['moderate', 'rebuttal'].includes(m.phase)), false)
  assert.doesNotMatch(JSON.stringify(s), /fixture-hidden-provider-detail/)
  change('continue')
  assert.throws(() => preview({ quote: late.id }), Problem)
  assert.throws(() => preview({ quote: s.messages.at(-1).id }), Problem)
  plan.manual = false
  await complete({ ...custom('risk'), text: 'restart' })
  assert.doesNotMatch(calls[3].prompt, /late-answer|fixture-question|early/)
})

test('council: an interjection supersedes only its intended round and never forwards the previous question to new participants', async t => {
  const { start, calls, c, change, state, preview } = setup(t, { manual: true })
  const initial = start({ ...custom('tech', 'risk'), text: 'initial-scope' })
  await tick()
  assert.throws(() => preview(), Problem)
  assert.throws(() => preview({ replace: 'stale-round' }), Problem)
  assert.throws(() => change('model', { member: 'tech', model: 'fixture-b' }), Problem)
  const elsewhere = preview({}, 'dm:host')
  assert.throws(() => c.send(elsewhere.ticket), Problem)
  assert.deepEqual(state('dm:host').messages, [])
  const replacement = start({ ...custom('tech', 'business'), text: 'revised-scope', replace: initial.round })
  assert.equal(replacement.replace, true)
  assert.ok(calls.every(x => x.signal.aborted))
  assert.throws(() => change('stop', { round: initial.round }), Problem)
  await tick()
  assert.equal(calls.length, 4)
  assert.match(calls[2].prompt, /initial-scope/)
  assert.doesNotMatch(calls[3].prompt, /initial-scope/)
  assert.match(calls[3].prompt, /revised-scope/)
  calls[0].answer('late-interrupted')
  calls[1].reject(Error('stopped'))
  await tick()
  assert.equal(state().room.running, replacement.round)
  assert.equal(state().active[0].round, replacement.round)
  calls[2].answer('current-a')
  calls[3].answer('current-b')
  await tick()
  const { messages, room } = state()
  assert.equal(room.running, null)
  assert.equal(room.stopped, false)
  assert.equal(messages.find(m => m.phase === 'late').round, initial.round)
  assert.equal(messages.find(m => m.phase === 'interject').round, replacement.round)
  assert.deepEqual(messages.filter(m => m.phase === 'first').map(m => m.round), [replacement.round, replacement.round])
  assert.equal(messages.filter(m => m.phase === 'end').length, 2)
})

test('council: missing receipts and provider errors do not create voices, disclose internal errors or trigger retries', async t => {
  const { start, state, plan, preview, calls, complete } = setup(t, { manual: true })
  start({ ...discussion, text: 'failed-round' })
  await tick()
  calls[0].answer('no-receipt-answer', { turnId: '' })
  calls[1].reject(Error('fixture-sensitive-endpoint'))
  calls[2].reject(new PlanError('limit', '方案用量不足', { raw: 'fixture-sensitive-raw' }))
  plan.block = 'limit'
  await tick()
  const result = state()
  assert.equal(result.messages.length, 2)
  assert.equal(result.messages.at(-1).progress.at(-1).error, 'limit')
  assert.doesNotMatch(JSON.stringify(result), /fixture-sensitive|no-receipt-answer/)
  assert.throws(() => preview(), Problem)
  assert.equal(calls.length, 3)
  plan.block = ''
  plan.manual = false
  await complete({ text: 'fresh-after-failure' })
  assert.doesNotMatch(calls[3].prompt, /failed-round|no-receipt-answer/)
})

test('council: a plan block during the first round prevents even otherwise eligible cross-responses', async t => {
  const { start, plan, state, calls } = setup(t, { manual: true })
  start(discussion)
  await tick()
  calls[0].reject(new PlanError('permission', '需要重新授权'))
  calls[1].answer('tech\n[[赞同]]')
  calls[2].answer('risk\n[[反对]]')
  plan.block = 'permission'
  await tick()
  assert.equal(calls.length, 3)
  assert.equal(state().messages.filter(m => m.turnId).length, 2)
  assert.equal(state().active.length, 0)
})

test('council: tickets bind recipient, question, revision, model and expiry and can be consumed only once', async t => {
  let now = due
  t.mock.method(Date, 'now', () => now)
  const { c, change, plan, preview, calls, state } = setup(t)
  const obsolete = preview()
  const live = preview({ ...custom('tech'), text: 'bound-question' })
  assert.throws(() => c.send(obsolete.ticket), Problem)
  assert.throws(() => c.send('forged-ticket'), Problem)
  live.question = 'forged-question'
  live.to.push('risk')
  const receipt = c.send(live.ticket)
  assert.throws(() => c.send(live.ticket), Problem)
  await tick()
  assert.equal(calls.length, 1)
  assert.match(calls[0].instructions, /技术/)
  assert.match(calls[0].prompt, /bound-question/)
  assert.doesNotMatch(calls[0].prompt, /forged-question/)
  assert.equal(state().messages[0].round, receipt.round)
  assert.deepEqual(state().messages[0].requested, ['tech'])
  const expired = preview()
  now += 90_001
  assert.throws(() => c.send(expired.ticket), Problem)
  const oldRevision = preview()
  change('meeting', { value: true })
  assert.throws(() => c.send(oldRevision.ticket), Problem)
  const oldModel = preview()
  change('model', { member: 'host', model: 'fixture-b' })
  assert.throws(() => c.send(oldModel.ticket), Problem)
  assert.throws(() => change('model', { member: 'host', model: 'unknown' }), Problem)
  const blocked = preview()
  plan.block = 'permission'
  assert.throws(() => c.send(blocked.ticket), Problem)
  plan.block = ''
  assert.throws(() => c.send(blocked.ticket), Problem)
  c.send(preview().ticket)
  await tick()
  assert.equal(calls[1].model, 'fixture-b')
  plan.catalog.pop()
  assert.equal(state().people.find(p => p.id === 'host').ready, false)
  assert.throws(() => preview(), Problem)
  assert.equal(calls.length, 2)
})

test('council: finite call budget uses the approved worst case and resets only after one minute', async t => {
  let now = due
  t.mock.method(Date, 'now', () => now)
  const { c, preview, calls, complete, state } = setup(t)
  for (let i = 0; i < 3; i++) {
    const sent = await complete({ mode: 'all', debate: true })
    assert.equal(sent.max, 10)
  }
  assert.equal(calls.length, 24)
  await complete(custom(...seats.slice(0, 6)))
  const before = state().messages
  now += 59_999
  assert.throws(() => c.send(preview().ticket), Problem)
  assert.deepEqual(state().messages, before)
  assert.equal(calls.length, 30)
  now++
  await complete()
  assert.equal(calls.length, 31)
})

test('council: decisions require confirmation and linear amendments preserve the record while invalidating stale quotations', async t => {
  const { c, state, preview, change, calls, complete } = setup(t)
  const fields = { text: 'decision-original' }
  const other = change('new', { title: 'separate' }).id
  assert.throws(() => change('decision', fields), Problem)
  assert.throws(() => change('decision', { ...fields, confirmed: 'true' }), Problem)
  assert.deepEqual(state().decisions, [])
  change('decision', { ...fields, confirmed: true })
  const entry = state().messages[0]
  const first = state().decisions[0]
  assert.equal(entry.decision, first.id)
  const ticket = preview({ quote: entry.id })
  assert.match(ticket.quote, /decision-original/)
  const amendment = { text: 'decision-new', confirmed: true, amends: first.id }
  assert.throws(() => change('decision', amendment, other), Problem)
  change('decision', amendment)
  assert.throws(() => change('decision', amendment), Problem)
  assert.throws(() => c.send(ticket.ticket), Problem)
  assert.throws(() => preview({ quote: entry.id }), Problem)
  const [updated, old] = state().decisions
  assert.deepEqual(old, first)
  assert.equal(updated.amends, old.id)
  assert.equal(calls.length, 0)
  await complete({ quote: state().messages.at(-1).id, text: 'use-current' })
  assert.match(calls[0].prompt, /decision-new/)
  assert.doesNotMatch(calls[0].prompt, /decision-original/)
  const exported = minutes(c.room('hall'), state().messages, [], c.people())
  assert.match(exported, /更正决定 1/)
  assert.ok(exported.indexOf('decision-original') < exported.indexOf('decision-new'))
  assert.equal(state().decisions.length, 2)
})

test('council: follow-ups stay in their group, reject stale status transitions and never trigger inference', async t => {
  const { c, state, change, calls } = setup(t)
  for (const value of [null, 'text', -1, 0, 5.5, 8e15]) {
    assert.throws(() => change('watch', { text: 'invalid', due: value }), Problem)
  }
  const other = change('new', { title: 'other' }).id
  change('watch', { text: 'other-only', due }, other)
  change('watch', { text: 'complete-this', due })
  const first = state().watching[0]
  assert.equal(first.state, '待处理')
  assert.throws(() => change('finish', { item: first.id }, other), Problem)
  change('finish', { item: first.id })
  assert.throws(() => change('pause', { item: first.id }), Problem)
  change('watch', { text: 'pause-this', due: due + 1 })
  const second = state().watching[0]
  change('pause', { item: second.id })
  assert.throws(() => change('finish', { item: second.id }), Problem)
  await tick()
  const pending = state().watching
  assert.deepEqual(pending.map(item => item.state), ['已暂停', '已完成', '待处理'])
  const record = minutes(c.room('hall'), state().messages, pending, c.people())
  assert.match(record, /已完成\n    complete-this/)
  assert.match(record, /已暂停\n    pause-this/)
  assert.doesNotMatch(record, /other-only/)
  assert.deepEqual(calls, [])
})

test('council: restart records an interrupted run without resending and close suppresses all late completions', async t => {
  const db = new Store()
  db.atomic(() => {
    db.save({ id: 'hall', kind: 'group', title: 'interrupted', revision: 3, running: 'fixture-old',
      stopped: false, meeting: false, at: due })
    db.add('hall', { actor: 'me', phase: 'question', text: 'not-confirmed', round: 'fixture-old', requested: ['host'] })
  })
  const { c, state, preview, change, start, calls, plan } = setup(t, { manual: true, db })
  await tick()
  assert.equal(calls.length, 0)
  assert.equal(state().room.stopped, true)
  assert.equal(state().room.running, null)
  assert.equal(state().room.revision, 4)
  assert.equal(state().messages.at(-1).round, 'fixture-old')
  assert.match(state().messages.at(-1).text, /没有重新发送/)
  assert.throws(() => preview(), Problem)
  change('continue')
  start({ text: 'explicit-next' })
  await tick()
  assert.doesNotMatch(calls[0].prompt, /not-confirmed/)
  c.close()
  c.close()
  assert.equal(plan.closed, 1)
  assert.equal(db.closed, true)
  assert.equal(calls[0].signal.aborted, true)
  calls[0].answer('after-close')
  await tick()
  assert.equal(c.count, 0)
  assert.equal(calls.length, 1)
})

test('desk + council: capacity failure rolls back the response but still allows a read-only export of the question', async t => {
  // The offline OAuth fixture and in-process SSE promise own every upstream
  // response. The redirect URI is only a validation string, never a listener.
  const root = mkdtempSync(join(realpathSync(tmpdir()), 'council-recovery-test-'))
  const identity = identityFixture()
  const upstream = Promise.withResolvers()
  const launch = 'A'.repeat(43)
  const requests = []
  const desk = new Desk({ root, launch, now: identity.now, fetchImpl: async (url, options) => {
    if (url === resource + '/models') return Response.json({ models: [{ visibility: 'list', slug: 'fixture-a' }] })
    if (url === resource + '/responses') {
      requests.push(JSON.parse(options.body))
      return upstream.promise
    }
    return identity.fetchImpl(url, options)
  } })
  t.after(async () => {
    upstream.resolve(new Response(null, { status: 503 }))
    try { await desk.close() } finally { rmSync(root, { recursive: true, force: true }) }
  })
  desk.origin = 'http://127.0.0.1:48745'
  let { tab } = desk.claim(launch)
  const dispatch = (op, input = {}) => desk.dispatch(op, input, tab)
  const { url } = await dispatch('login')
  assert.equal(await desk.callback(identity.callback(url)), true)
  await dispatch('catalog')
  tab = (await dispatch('enter', { mode: 'temporary', confirmed: true, model: 'fixture-a' })).tab
  let failedStore
  const add = Store.prototype.add
  t.mock.method(Store.prototype, 'add', function (room, row) {
    if (row.phase === 'first') {
      failedStore = this
      throw new StorageError('fixture-capacity')
    }
    return add.call(this, room, row)
  })
  const draft = { id: 'hall', revision: 1, mode: 'host', text: 'export-committed-question' }
  const { ticket } = await dispatch('preview', draft)
  const [first, retry] = await Promise.allSettled([
    dispatch('send', { ticket, text: 'forged', selected: ['risk'] }),
    dispatch('send', { ticket })
  ])
  assert.equal(first.status, 'fulfilled')
  assert.equal(retry.status, 'rejected')
  assert.ok(retry.reason instanceof Problem)
  await tick()
  const active = await dispatch('state')
  assert.equal(active.active.length, 1)
  assert.deepEqual(active.messages[0].requested, ['host'])
  assert.equal(active.messages[0].text, draft.text)
  assert.doesNotMatch(JSON.stringify(active), /offline-subject|offline@example|fake-[ar]-|oaiapp_|subjectHash|clientId/)
  assert.equal(requests.length, 1)
  assert.equal(requests[0].store, false)
  assert.match(requests[0].input[0].content, /export-committed-question/)
  assert.doesNotMatch(JSON.stringify(requests), /forged|@example|offline-subject|fake-[ar]-|oaiapp_|工作区/)
  const request = { id: 'hall', revision: active.room.revision }
  await assert.rejects(dispatch('minutes', request), Problem)
  const event = { type: 'response.completed', response: { id: 'fixture-completed', status: 'completed',
    output: [{ type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'not-committed' }] }] } }
  upstream.resolve(new Response('data: ' + JSON.stringify(event) + '\n\n', {
    headers: { 'content-type': 'text/event-stream' }
  }))
  for (let i = 0; !failedStore && i < 20; i++) await tick()
  assert.ok(failedStore)
  assert.equal(failedStore.readOnly, false)
  const paused = await dispatch('state')
  assert.equal(paused.readOnly, true)
  assert.equal(paused.active.length, 0)
  assert.equal(paused.messages.length, 1)
  assert.equal(requests.length, 1)
  await assert.rejects(dispatch('preview', { ...draft, revision: paused.room.revision }), Problem)
  await assert.rejects(dispatch('minutes', { id: 'report', revision: 1 }), Problem)
  const exported = await dispatch('minutes', { id: 'hall', revision: paused.room.revision })
  assert.match(exported.text, /export-committed-question/)
  assert.doesNotMatch(exported.text, /not-committed|fixture-capacity|forged/)
  assert.equal((await dispatch('logout')).revoked, true)
  await assert.rejects(dispatch('state'))
})
