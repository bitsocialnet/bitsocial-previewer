import { test, mock } from 'node:test'
import assert from 'node:assert/strict'
import Debug from 'debug'

// Offline stand-in for pkc-js: each cid resolves only once it is "available" on
// the gateways, otherwise the fetch rejects like an unreachable comment.
const available = new Set()
const fetches = new Map()
const fakePkc = {
  on: () => {},
  getComment: async ({ cid }) => {
    fetches.set(cid, (fetches.get(cid) || 0) + 1)
    if (!available.has(cid)) throw new Error(`comment ${cid} not found on gateways`)
    return { cid, title: `title of ${cid}`, content: 'content', author: { shortAddress: 'author.bso' } }
  },
}
mock.module('@pkcprotocol/pkc-js', { defaultExport: async () => fakePkc })
const { getComment } = await import('../lib/pkc.js')

// Capture the previewer's debug output instead of printing it.
const printed = []
Debug.enable('bitsocial-previewer:*')
Debug.log = (...args) => printed.push(args.join(' '))
const flush = () => new Promise((resolve) => setImmediate(resolve))

test('a cid that kept failing is fetched again after a cool-down and then previews', async (t) => {
  t.after(() => mock.timers.reset())
  mock.timers.enable({ apis: ['Date'], now: Date.now() })
  const cid = 'QmLatePropagatedCid1'

  for (let i = 0; i < 5; i++) await assert.rejects(getComment(cid), /not found/)
  await assert.rejects(getComment(cid), /giving up/)
  assert.equal(fetches.get(cid), 5, 'no fetch while giving up')

  // The content reaches the gateways later: still skipped during the cool-down,
  // fetched once it has passed.
  available.add(cid)
  await assert.rejects(getComment(cid), /giving up/)
  mock.timers.tick(60 * 60_000)
  assert.equal((await getComment(cid)).title, `title of ${cid}`)
})

test('a resolved cid does not keep its earlier failures', async () => {
  const cid = 'QmFlakyCid2'
  for (let i = 0; i < 4; i++) await assert.rejects(getComment(cid), /not found/)
  available.add(cid)
  assert.equal((await getComment(cid)).title, `title of ${cid}`)

  // Push it out of the in-memory comment cache with other comments.
  for (let i = 0; i < 20_001; i++) {
    const other = `QmOtherCid${i}`
    available.add(other)
    await getComment(other)
  }

  // One transient failure after eviction must not count as the fifth strike.
  available.delete(cid)
  const before = fetches.get(cid)
  await assert.rejects(getComment(cid), /not found/)
  assert.equal(fetches.get(cid), before + 1, 'the evicted cid is fetched again')
  available.add(cid)
  assert.equal((await getComment(cid)).title, `title of ${cid}`)
})

test('a failed lookup over RPC prints the daemon log lines about that cid', async (t) => {
  const rpcUrl = 'ws://127.0.0.1:9138'
  const cid = 'QmDaemonLoggedCid3'
  const queries = []
  // Pretty-printed error details, as pkc-js logs them: printed on one line and cut short.
  const longMsg = `second line\nDetails:\n  {\n    "gatewayToError": "${'x'.repeat(3_000)}"\n  }`
  fakePkc.pkcRpcClientsOptions = [rpcUrl]
  fakePkc.getLogs = async (query) => {
    queries.push(query)
    await flush() // an RPC round trip
    return {
      entries: [
        { seq: 2, time: Date.UTC(2026, 11, 7, 10, 0, 2), level: 'error', namespace: 'pkc-js:comment', msg: longMsg, tags: { cid } },
        { seq: 1, time: Date.UTC(2026, 11, 7, 10, 0, 1), level: 'log', namespace: 'pkc-js:comment', msg: 'first line', tags: { cid } },
      ],
    }
  }
  t.after(() => {
    delete fakePkc.pkcRpcClientsOptions
    delete fakePkc.getLogs
  })
  printed.length = 0

  // Two requests share one failed fetch: the daemon lines are asked for and printed once.
  await Promise.all([assert.rejects(getComment(cid), /not found/), assert.rejects(getComment(cid), /not found/)])
  await flush()
  await flush()
  assert.deepEqual(queries, [{ tags: { cid }, rpcUrl, order: 'desc', limit: 10 }])
  const lines = printed.filter((line) => line.includes('pkc-js:comment'))
  assert.equal(lines.length, 2)
  assert.match(lines[0], /2026-12-07T10:00:01\.000Z log pkc-js:comment first line/)
  assert.match(lines[1], /2026-12-07T10:00:02\.000Z error pkc-js:comment second line Details: \{ "gatewayToError": "x+… \(1045 more chars\)$/)

  // A cid skipped during its cool-down was not fetched, so there is nothing new to ask for.
  for (let i = 0; i < 4; i++) {
    await assert.rejects(getComment(cid), /not found/)
    await flush()
    await flush()
  }
  assert.equal(queries.length, 5)
  await assert.rejects(getComment(cid), /giving up/)
  await flush()
  assert.equal(queries.length, 5)
})

test('a daemon without getLogs only costs a debug line', async (t) => {
  fakePkc.pkcRpcClientsOptions = ['ws://127.0.0.1:9138']
  fakePkc.getLogs = async () => {
    throw new Error('Method not found')
  }
  t.after(() => {
    delete fakePkc.pkcRpcClientsOptions
    delete fakePkc.getLogs
  })
  printed.length = 0
  await assert.rejects(getComment('QmOldDaemonCid4'), /not found/)
  await flush()
  assert.ok(printed.some((line) => line.includes('daemon log for QmOldDaemonCid4 unavailable - Method not found')))
})

test('standalone mode (no RPC) does not ask for daemon log lines', async () => {
  let asked = false
  fakePkc.getLogs = async () => {
    asked = true
    return { entries: [] }
  }
  try {
    await assert.rejects(getComment('QmGatewayOnlyCid5'), /not found/)
    await flush()
    assert.equal(asked, false)
  } finally {
    delete fakePkc.getLogs
  }
})
