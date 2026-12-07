import type { IncomingMessage } from 'node:http'
import type { RequestOptions } from 'node:https'
import { isIPv6, type Socket } from 'node:net'
import { urlToHttpOptions } from 'node:url'
import type { TLSSocket } from 'node:tls'
import type { ProxyOptions, ResolvedOptions, Target } from './types.js'

export const isSSL = /^(?:https|wss):?$/
const upgradeHeader = /(^|,)\s*upgrade\s*($|,)/i

export function resolveTarget(target: ProxyOptions['target']): Target | undefined {
  if (typeof target === 'string') {
    target = new URL(target)
  }
  if (target instanceof URL) {
    return { ...urlToHttpOptions(target), host: target.host, port: target.port }
  }
  return target
}

export function urlJoin(...parts: string[]) {
  const last = parts.pop() ?? ''
  const query = last.indexOf('?')
  parts.push(query < 0 ? last : last.slice(0, query))
  const path = parts
    .filter(Boolean)
    .join('/')
    .replace(/\/{2,}/g, '/')
    .replace(/https?:\//g, '$&/')
  return query < 0 ? path : path + last.slice(query)
}

export function outgoingPath(req: IncomingMessage, options: ResolvedOptions, target: Target) {
  let path = options.ignorePath ? '' : req.url || ''
  if (!options.toProxy && path) {
    if (/^https?:\/\//i.test(path)) {
      const url = new URL(path)
      path = url.pathname + url.search
    } else {
      path = path.split('#', 1)[0]
    }
  }
  const prefix = options.prependPath === false ? '' : target.path || ''
  return urlJoin(prefix, path)
}

export function authority(
  target: Target,
  hostname = target.host || target.hostname || 'localhost',
) {
  const host = isIPv6(hostname) ? '[' + hostname + ']' : hostname
  const port = Number(target.port)
  // A parsed URL already includes a non-default port in its host.
  if (
    port &&
    port !== (isSSL.test(target.protocol || '') ? 443 : 80) &&
    !host.endsWith(':' + port)
  ) {
    return host + ':' + port
  }
  return host
}

export function setupOutgoing(
  outgoing: RequestOptions,
  options: ResolvedOptions,
  req: IncomingMessage,
  dest: 'target' | 'forward' = 'target',
) {
  const target = resolveTarget(options[dest])!
  const tls = isSSL.test(target.protocol || '')
  const headers = { ...req.headers, ...options.headers }
  if (!options.agent && !upgradeHeader.test(String(headers.connection)))
    headers.connection = 'close'
  if (options.changeOrigin) headers.host = authority(target)
  return Object.assign(outgoing, {
    host: target.host,
    hostname: target.hostname,
    port: target.port || (tls ? 443 : 80),
    socketPath: target.socketPath,
    pfx: target.pfx,
    key: target.key,
    passphrase: target.passphrase,
    cert: target.cert,
    ca: options.ca ?? target.ca,
    ciphers: target.ciphers,
    secureProtocol: target.secureProtocol,
    ...(tls && { rejectUnauthorized: options.secure !== false }),
    method: options.method || req.method,
    headers,
    auth: options.auth,
    agent: options.agent || false,
    localAddress: options.localAddress,
    path: outgoingPath(req, options, target),
  })
}

export function setupSocket(socket: Socket) {
  socket.setTimeout(0)
  socket.setNoDelay(true)
  socket.setKeepAlive(true, 0)
  return socket
}

export function hasEncryptedConnection(req: IncomingMessage) {
  const socket = (req.connection || req.socket) as TLSSocket & { pair?: unknown }
  return Boolean(socket.encrypted || socket.pair)
}

export function getPort(req: IncomingMessage) {
  return req.headers.host?.match(/:(\d+)$/)?.[1] || (hasEncryptedConnection(req) ? '443' : '80')
}

export function forwardedHeaders(req: IncomingMessage, protocol: string) {
  const values = {
    for: (req.socket || req.connection).remoteAddress,
    port: getPort(req),
    proto: protocol,
  }
  for (const [key, value] of Object.entries(values)) {
    const header = 'x-forwarded-' + key
    req.headers[header] = req.headers[header] ? req.headers[header] + ',' + value : value
  }
}
