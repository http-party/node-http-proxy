import { fork } from 'node:child_process'
import { once } from 'node:events'
import autocannon from 'autocannon'

function setting(name, fallback) {
  const value = Number(process.env[name] ?? fallback)
  if (!Number.isSafeInteger(value) || value < 1)
    throw new Error(name + ' must be a positive integer')
  return value
}

const connections = setting('CONNECTIONS', 64)
const duration = setting('DURATION', 10)
const warmup = setting('WARMUP', 3)
const rounds = setting('ROUNDS', 3)
const children = []
async function start(stack, upstream) {
  const child = fork(
    new URL('./server.mjs', import.meta.url),
    upstream ? [stack, upstream] : [stack],
  )
  children.push(child)
  return Promise.race([
    once(child, 'message').then(([url]) => url),
    once(child, 'exit').then(([code]) => {
      throw new Error(stack + ' exited with code ' + code)
    }),
  ])
}

async function measure(url, seconds) {
  const result = await autocannon({
    url,
    connections,
    pipelining: 1,
    duration: seconds,
    expectBody: 'Hello world!',
  })
  if (
    !result.requests.total ||
    result.errors ||
    result.timeouts ||
    result.non2xx ||
    result.mismatches
  ) {
    throw new Error(
      `Invalid sample: ${result.errors} errors, ${result.timeouts} timeouts, ${result.non2xx} non-2xx, ${result.mismatches} wrong bodies, ${result.requests.total} requests`,
    )
  }
  return { rps: result.requests.average, p99: result.latency.p99 }
}

function median(values) {
  const sorted = values.toSorted((a, b) => a - b)
  const mid = Math.floor(sorted.length / 2)
  return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2
}

try {
  const upstream = await start('upstream')
  const stacks = []
  for (const name of ['express', 'fastify']) {
    stacks.push({ name, url: await start(name, upstream), samples: [] })
  }
  console.log(
    `Node ${process.version}, GET /, ${connections} connections, pipelining 1, warm-up ${warmup}s, ${rounds} × ${duration}s per stack`,
  )
  for (const { url } of stacks) await measure(url, warmup)
  for (let round = 0; round < rounds; round++) {
    for (const stack of round % 2 ? stacks.toReversed() : stacks) {
      const sample = await measure(stack.url, duration)
      stack.samples.push(sample)
      console.log(`Round ${round + 1} ${stack.name}: ${sample.rps} req/s, p99 ${sample.p99} ms`)
    }
  }
  const [express, fastify] = stacks.map(({ samples }) => median(samples.map((s) => s.rps)))
  console.log(
    `Median throughput: Express 5 + node-http-proxy ${express} req/s, Fastify + @fastify/http-proxy ${fastify} req/s`,
  )
  console.log(`Express / Fastify: ${((100 * express) / fastify).toFixed(1)}%`)
} finally {
  for (const child of children) child.kill()
}
