import PKC from '@pkcprotocol/pkc-js'
import QuickLRU from 'quick-lru'
import Debug from 'debug'
import config from '../config.js'

const debug = Debug('bitsocial-previewer:pkc')

// Initialise the protocol client once over the configured IPFS gateways.
let pkc
export const whenReady = (async () => {
  pkc = await PKC(config.pkcOptions)
  pkc.on('error', (e) => debug('pkc error:', e?.message || e))
  debug('pkc initialised with options:', Object.keys(config.pkcOptions))
})()

// Comments are immutable, so cache hard. Track repeated failures so a
// permanently-unresolvable cid stops hammering the gateways, but only for a
// cool-down: a cid shared before the gateways had it must still get its rich
// preview once it resolves.
const commentCache = new QuickLRU({ maxSize: 10_000 })
const failedCache = new QuickLRU({ maxSize: 100_000 }) // cid -> { count, lastFailedAt }
const inflight = new Map()
const MAX_ATTEMPTS = 5
const RETRY_COOLDOWN_MS = 10 * 60_000

// Underlying fetch, deduped per-cid. It caches on success even if the caller
// already gave up (timed out), so the next request serves the warm cache.
const fetchComment = (cid) => {
  let promise = inflight.get(cid)
  if (promise) return promise

  promise = pkc
    .getComment({ cid })
    .then((raw) => {
      const comment = {
        cid,
        title: raw.title,
        content: raw.content,
        link: raw.link,
        thumbnailUrl: raw.thumbnailUrl,
        communityAddress: raw.communityAddress,
        authorShortAddress: raw.author?.shortAddress,
      }
      commentCache.set(cid, comment)
      failedCache.delete(cid)
      return comment
    })
    .catch((e) => {
      failedCache.set(cid, { count: (failedCache.get(cid)?.count || 0) + 1, lastFailedAt: Date.now() })
      throw e
    })
    .finally(() => inflight.delete(cid))

  inflight.set(cid, promise)
  return promise
}

// Fetch a comment by cid, bounded by a timeout so a slow/cold fetch never hangs
// the request. On timeout we throw (the caller serves a generic card) while the
// fetch keeps running in the background to warm the cache for the retry.
export const getComment = async (cid) => {
  await whenReady

  const cached = commentCache.get(cid)
  if (cached) return cached
  const failed = failedCache.get(cid)
  if (failed?.count >= MAX_ATTEMPTS && Date.now() - failed.lastFailedAt < RETRY_COOLDOWN_MS) {
    throw new Error(`comment ${cid} failed ${failed.count}x, giving up for now`)
  }

  let timer
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(
      () => reject(new Error(`getComment timeout after ${config.getCommentTimeoutMs}ms`)),
      config.getCommentTimeoutMs,
    )
  })
  try {
    return await Promise.race([fetchComment(cid), timeout])
  } catch (e) {
    logDaemonLines(cid) // not awaited: the generic card must not wait on it
    throw e
  } finally {
    clearTimeout(timer)
  }
}

// After a failed lookup, print what the pkc daemon logged about that cid (it tags
// a comment's lines with its cid), so the failure can be read here instead of in
// the daemon's own log. RPC mode only: in standalone mode the local buffer holds
// pkc-js lines only when their DEBUG namespaces are enabled, which prints them
// already. Concurrent failures of one cid print the lines once. A daemon line can
// carry kilobytes of pretty-printed error details, so each is put on one line and
// cut short to keep a burst of failures from flooding the container log.
const DAEMON_LOG_LINES = 10
const DAEMON_LOG_LINE_CHARS = 2_000
const loggingDaemonLines = new Set()

const oneLine = (msg) => {
  const flat = String(msg).replace(/\s*\n\s*/g, ' ')
  if (flat.length <= DAEMON_LOG_LINE_CHARS) return flat
  return `${flat.slice(0, DAEMON_LOG_LINE_CHARS)}… (${flat.length - DAEMON_LOG_LINE_CHARS} more chars)`
}

const logDaemonLines = async (cid) => {
  const rpcUrl = pkc.pkcRpcClientsOptions?.[0]
  if (!rpcUrl || loggingDaemonLines.has(cid)) return
  loggingDaemonLines.add(cid)
  try {
    const { entries } = await pkc.getLogs({ tags: { cid }, rpcUrl, order: 'desc', limit: DAEMON_LOG_LINES })
    if (!entries.length) return debug(`daemon logged nothing for ${cid}`)
    debug(`daemon log for ${cid}, last ${entries.length} lines:`)
    for (const entry of [...entries].reverse()) {
      debug(`  ${new Date(entry.time).toISOString()} ${entry.level} ${entry.namespace} ${oneLine(entry.msg)}`)
    }
  } catch (e) {
    debug(`daemon log for ${cid} unavailable - ${e?.message || e}`)
  } finally {
    loggingDaemonLines.delete(cid)
  }
}
