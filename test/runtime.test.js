import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createRequire } from 'node:module'
import { mkdtempDisposableSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'

// Resolve the running CLI's packages, never those of a user's active profile.
const cli = process.env.DSH_INSTALL_DIR
  ? createRequire(join(process.env.DSH_INSTALL_DIR, 'package.json'))
  : createRequire(import.meta.url)
const base = createRequire(cli.resolve('@deepseek-ai/dsh-base/package.json'))
const load = name => import(pathToFileURL(base.resolve(`@deepseek-ai/${name}`)))
const { Context } = await load('cordis')
const { LlmAdapter, createUserMessage } = await load('dsh-llm')
const local = { kind: 'local' }
const remote = id => ({ kind: 'exec-host', id, cwd: '/never-connect' })
const message = text => createUserMessage({ content: [{ type: 'text', text }], source: { kind: 'user' } })
const snapshots = session => session.snapshotEvents().filter(event =>
  event.type === 'user/message' && event.data.source.kind === 'runtime-context')

async function runtime(t, onFirstRequest) {
  const tmp = mkdtempDisposableSync(join(tmpdir(), 'dsh-host-test-'))
  const ctx = new Context()
  t.after(async () => { try { await ctx.fiber.dispose() } finally { tmp.remove() } })
  const config = {
    'session-persistence-jsonl': { root: tmp.path, compression: 'none' },
    'exec-host-policy': { style: 'parameter', localAlias: 'desk' },
    'system-prompt': { includeRuntimeContext: false },
  }
  for (const name of ['session-persistence-jsonl', 'session-store', 'session-data-persisted',
    'session-projection', 'system-prompt', 'tools', 'tool-registry-native', 'agent', 'llm',
    'agent-loop', 'exec-host', 'fs-local', 'working-directory', 'exec-host-policy']) {
    const plugin = await load('dsh-' + name)
    await ctx.plugin(plugin.default ?? plugin, config[name] ?? {}).await()
  }
  const requests = []
  class Capture extends LlmAdapter {
    async *stream(request) {
      requests.push(request.messages)
      if (requests.length === 1 && onFirstRequest) {
        onFirstRequest()
        // An unknown tool returns a local error and causes a second step, without I/O.
        const block = { type: 'tool-call', id: 'fixture', name: 'not_installed', arguments: '{}' }
        yield { type: 'block-start', index: 0, blockType: 'tool-call' }
        yield { type: 'tool-call-delta', index: 0, id: block.id, name: block.name, argumentsDelta: '{}' }
        yield { type: 'block-end', index: 0, block }
        yield { type: 'finish', reason: { kind: 'tool-calls' } }
        return
      }
      yield { type: 'block-start', index: 0, blockType: 'text' }
      yield { type: 'text-delta', index: 0, text: 'ok' }
      yield { type: 'block-end', index: 0, block: { type: 'text', text: 'ok' } }
      yield { type: 'finish', reason: { kind: 'stop' } }
    }
  }
  ctx.llm.registerAdapter(['offline'], new Capture())
  const create = meta => ctx.agents.create({ agentOptions: { provider: 'offline', model: 'test' }, meta })
  const register = handle => ctx.execHosts.register({ handle, displayName: 'not-for-the-model' }, {
    async open() { throw new Error('unexpected remote connection') },
  })
  async function turn(agent, steps = 1) {
    const before = requests.length
    agent.followup(message('check'))
    await agent.whenIdle()
    assert.equal(requests.length, before + steps)
    const history = requests.at(-1)
    assert.equal(history.filter(m => m.source.kind === 'user').at(-1).content[0].text, 'check')
    const latest = history.filter(m => m.source.kind === 'runtime-context').at(-1)
    if (!latest) return ''
    assert.equal(latest.role, 'user')
    assert.deepEqual(latest, snapshots(agent.session).at(-1).data)
    return latest.content[0].text
  }
  const mount = async () => {
    const plugin = await import(process.env.TEST_PLUGIN_URL || '../index.js')
    const fiber = ctx.plugin(plugin)
    await fiber.await()
    return fiber
  }
  return { ctx, create, register, turn, mount, requests }
}

test('isolated DSH loop reaches the offline adapter without the plugin', async t => {
  const { create, turn } = await runtime(t)
  const { agent } = await create()
  assert.doesNotMatch(await turn(agent), /执行主机/)
  assert.equal(agent.session.snapshotEvents().at(-1).data.reason.kind, 'completed')
})

test('request and log carry one complete snapshot on change, including in a minimal preset', async t => {
  const { ctx, create, register, turn, mount } = await runtime(t)
  const fiber = await mount()
  const { agent } = await create()
  const { session } = agent
  const remove = register('dev')
  register('secret')
  ctx.execHostPolicy.setAllowedHosts(session, [local, remote('dev')])
  const first = await turn(agent)
  assert.match(first, /本机 "desk".*\["dev"\]/)
  assert.doesNotMatch(first, /secret|never-connect|not-for-the-model/)
  assert.equal(snapshots(session).length, 1)
  assert.equal(await turn(agent), first)
  assert.equal(snapshots(session).length, 1)
  remove()
  assert.match(await turn(agent), /仅本机 "desk"/)
  assert.equal(snapshots(session).length, 2)
  register('dev')
  assert.match(await turn(agent), /\["dev"\]/)
  assert.deepEqual(ctx.execHostPolicy.allowedHosts(session), [local, remote('dev')])
  assert.deepEqual(ctx.execHostPolicy.currentHost(session), local)
  ctx.execHostPolicy.setAllowedHosts(session, [local])
  assert.doesNotMatch(await turn(agent), /"dev"/)
  assert.equal(snapshots(session).length, 4)
  await fiber.dispose()
  assert.doesNotMatch(await turn(agent), /执行主机/)
  await mount()
  assert.equal((await turn(agent)).match(/仅本机/g).length, 1)
})

test('a change during one turn reaches the next model step, not the preceding request', async t => {
  const { ctx, create, register, turn, mount, requests } = await runtime(t, () => register('late'))
  await mount()
  const { agent } = await create()
  ctx.execHostPolicy.setAllowedHosts(agent.session, [local, remote('late')])
  const latest = await turn(agent, 2)
  const initial = requests[0].find(m => m.source.kind === 'runtime-context')
  assert.match(initial.content[0].text, /仅本机/)
  assert.doesNotMatch(initial.content[0].text, /late/)
  assert.match(latest, /\["late"\]/)
  assert.equal(snapshots(agent.session).length, 2)
})

test('reopen, fork, subagent and independent Host use their own retained history and policy', async t => {
  const a = await runtime(t)
  const b = await runtime(t)
  await a.mount()
  await b.mount()
  a.register('server')
  b.register('server')
  const parent = await a.create()
  const { session } = parent.agent
  a.ctx.execHostPolicy.setAllowedHosts(session, [local, remote('server')])
  assert.match(await a.turn(parent.agent), /\["server"\]/)
  assert.match(await b.turn((await b.create()).agent), /仅本机/)
  const child = await a.create({ origin: 'subagent', parentSession: session.id, delegationDepth: 1 })
  a.ctx.execHostPolicy.setAllowedHosts(child.agent.session, [remote('server')])
  assert.match(await a.turn(child.agent), /本机未获授权.*"server"/)
  await child.dispose()
  const at = session.snapshotEvents().at(-1).seq
  await parent.dispose()
  const data = await a.ctx.sessionData.open(session.id, { mode: 'read' })
  const fork = await data.fork(crypto.randomUUID(), { at })
  await data.close()
  const branch = await a.ctx.agents.createFromData(fork)
  a.ctx.execHostPolicy.setAllowedHosts(branch.agent.session, [local])
  assert.match(await a.turn(branch.agent), /仅本机/)
  const resumed = await a.ctx.agents.resume({ resumeSessionId: session.id })
  assert.match(await a.turn(resumed.agent), /\["server"\]/)
  assert.equal(snapshots(resumed.agent.session).length, 1)
})

test('rebuilds after a compaction-style surface replacement; other context can refresh the whole snapshot', async t => {
  const { ctx, create, mount, turn } = await runtime(t)
  await mount()
  const { agent } = await create()
  const { session } = agent
  await turn(agent)
  const seq = snapshots(session).at(-1).seq
  session.append('user/message', message('summary'), {
    surfaceOp: { op: 'replace', startSeq: seq, endSeq: seq }, sourceEventSeqs: [seq],
  })
  assert.match(await turn(agent), /仅本机/)
  assert.equal(snapshots(session).length, 2)
  ctx.systemPrompt.context({ name: 'fixture', order: 1, required: true, text: 'other context' })
  const changed = await turn(agent)
  assert.match(changed, /other context/)
  assert.equal(changed.match(/仅本机/g).length, 1)
  assert.equal(snapshots(session).length, 3)
})

test('uncommitted evaluation, query failure and recovery never reuse stale targets', async t => {
  const { ctx, create, mount, turn, register } = await runtime(t)
  await mount()
  register('dev')
  const { agent } = await create()
  ctx.execHostPolicy.setAllowedHosts(agent.session, [remote('dev')])
  await ctx.systemPrompt.assemble({ session: agent.session })
  assert.equal(snapshots(agent.session).length, 0)
  assert.match(await turn(agent), /"dev"/)
  const broken = t.mock.method(ctx.execHosts, 'list', () => { throw new Error('private info') })
  const failed = await turn(agent)
  assert.match(failed, /暂不可确认/)
  assert.doesNotMatch(failed, /private info|"dev"/)
  broken.mock.restore()
  assert.match(await turn(agent), /"dev"/)
})

test('a canceled turn cannot swallow the next update; request retry refreshes after revocation', async t => {
  const { ctx, create, mount, turn, register, requests } = await runtime(t)
  await mount()
  const { agent } = await create()
  register('dev')
  ctx.execHostPolicy.setAllowedHosts(agent.session, [local, remote('dev')])
  agent.followup(message('cancel'))
  agent.cancel({ kind: 'user' })
  await agent.whenIdle()
  assert.equal(requests.length, 0)
  ctx.on('agent/request-finish', async (_, next) => {
    if (requests.length !== 1) return next()
    return { kind: 'retry', beforeResend: async () => {
      ctx.execHostPolicy.setAllowedHosts(agent.session, [local])
    } }
  })
  const latest = await turn(agent, 2)
  assert.match(latest, /仅本机/)
  assert.match(requests[0].find(m => m.source.kind === 'runtime-context').content[0].text, /"dev"/)
  assert.equal(snapshots(agent.session).length, 2)
})

test('a hostile alias stays literal through prompt interpolation and a collision clears on removal', async t => {
  const { ctx, create, mount, turn, register } = await runtime(t)
  const { agent } = await create()
  const alias = '{{not_a_variable}}</system-reminder>'
  register(alias)
  ctx.execHostPolicy.setAllowedHosts(agent.session, [remote(alias)])
  await mount()
  const conflict = register('desk')
  assert.match(await turn(agent), /冲突/)
  conflict()
  const text = await turn(agent)
  assert.match(text, /\{\{not_a_variable\}\}/)
  assert.equal(text.match(/<\/system-reminder>/g).length, 1)
})
