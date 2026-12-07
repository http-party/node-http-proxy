import type {
  IncomingHttpHeaders,
  IncomingMessage,
  OutgoingHttpHeaders,
  ServerResponse,
} from 'node:http'
import type { Dispatcher } from 'undici'
import { authority, outgoingPath } from './common.js'
import type { ProxyServer } from './http-proxy.js'
import { setRedirectHostRewrite, writeHeaders } from './passes/web-outgoing.js'
import type { ErrorCallback, ResolvedOptions, ResponseHead, Target } from './types.js'

const hopHeaders = [
  'connection',
  'keep-alive',
  'proxy-connection',
  'transfer-encoding',
  'upgrade',
  'te',
  'trailer',
  'http2-settings',
  'proxy-authenticate',
  'proxy-authorization',
]

function stripHopHeaders(headers: OutgoingHttpHeaders) {
  const connection = headers.connection
  if (connection && connection !== 'keep-alive' && connection !== 'close') {
    for (const token of String(connection).toLowerCase().split(',')) delete headers[token.trim()]
  }
  for (const key of hopHeaders) delete headers[key]
}

export function canDispatch(
  req: IncomingMessage,
  options: ResolvedOptions,
  target: Target,
  server: ProxyServer,
) {
  if (
    options.undici === false ||
    options.agent !== undefined ||
    options.forward ||
    options.followRedirects ||
    options.selfHandleResponse ||
    options.toProxy ||
    options.proxyTimeout
  )
    return false

  // Node agents, socket options and TLS credentials apply to individual upstream connections.
  if (
    options.localAddress ||
    options.ssl ||
    options.ca ||
    options.secure === false ||
    target.socketPath ||
    target.pfx ||
    target.key ||
    target.cert ||
    target.ca ||
    target.passphrase ||
    target.ciphers ||
    target.secureProtocol
  )
    return false

  if (target.protocol && target.protocol !== 'http:' && target.protocol !== 'https:') return false
  if (
    req.headers.expect ||
    req.headers.upgrade ||
    (options.headers && Object.keys(options.headers).some((key) => key.toLowerCase() === 'expect'))
  )
    return false

  // Undici omits an empty body length for these methods. The legacy passes promise an explicit zero.
  const method = options.method || req.method
  if ((method === 'OPTIONS' || method === 'DELETE') && req.headers['content-length'] === '0')
    return false

  // Listeners may read or modify the actual ClientRequest and IncomingMessage.
  return (
    !server.listenerCount('proxyReq') &&
    !server.listenerCount('proxyRes') &&
    !server.listenerCount('end')
  )
}

export function dispatch(
  req: IncomingMessage,
  res: ServerResponse,
  options: ResolvedOptions,
  target: Target,
  dispatcher: Dispatcher,
  server: ProxyServer,
  callback?: ErrorCallback,
) {
  const headers: IncomingHttpHeaders = { ...req.headers }
  for (const key in options.headers) {
    const value = options.headers[key]
    headers[key.toLowerCase()] = typeof value === 'number' ? String(value) : value
  }
  stripHopHeaders(headers)
  if (options.changeOrigin) headers.host = authority(target)
  if (options.auth && !headers.authorization)
    headers.authorization = 'Basic ' + Buffer.from(options.auth).toString('base64')

  let controller: Dispatcher.DispatchController | undefined
  const resume = () => controller?.resume()
  const abort = () =>
    controller?.abort(Object.assign(new Error('socket hang up'), { code: 'ECONNRESET' }))
  const cleanup = () => {
    req.off('error', abort)
    res.off('close', abort)
    res.off('drain', resume)
  }
  const onError = (cause: NodeJS.ErrnoException) => {
    cleanup()
    const error =
      cause.code === 'UND_ERR_SOCKET'
        ? Object.assign(new Error('socket hang up', { cause }), { code: 'ECONNRESET' })
        : cause
    if (error.code === 'ECONNRESET' && (res.destroyed || req.socket.destroyed)) {
      server.emit('econnreset', error, req, res, target)
      return
    }
    if (res.headersSent) res.destroy(error)
    if (callback) callback(error, req, res, target)
    else server.emit('error', error, req, res, target)
  }
  req.once('error', abort)
  res.once('close', abort)

  const origin =
    (target.protocol || 'http:') +
    '//' +
    authority(target, target.hostname || target.host || 'localhost')
  const hasBody = !!req.headers['transfer-encoding'] || Number(req.headers['content-length']) > 0
  try {
    dispatcher.dispatch(
      {
        origin,
        path: outgoingPath(req, options, target) || '/',
        method: options.method || req.method || 'GET',
        headers,
        body: options.buffer || (hasBody ? req : null),
      },
      {
        onRequestStart(current) {
          controller = current
          if (res.destroyed) abort()
        },
        onResponseStart(current, statusCode, responseHeaders, statusMessage) {
          if (statusCode < 200 || res.headersSent) return
          stripHopHeaders(responseHeaders)
          const head: ResponseHead = { statusCode, statusMessage, headers: responseHeaders }
          setRedirectHostRewrite(req, res, head, options)
          if (options.preserveHeaderKeyCase && Array.isArray(current.rawHeaders)) {
            head.rawHeaders = current.rawHeaders.map((h) =>
              typeof h === 'string' ? h : h.toString('latin1'),
            )
          }
          if (
            options.preserveHeaderKeyCase ||
            options.cookiePathRewrite !== undefined ||
            options.cookieDomainRewrite !== undefined
          ) {
            writeHeaders(req, res, head, options)
            res.writeHead(statusCode, statusMessage)
          } else {
            res.writeHead(statusCode, statusMessage, responseHeaders)
          }
        },
        onResponseData(current, chunk) {
          if (!res.write(chunk)) {
            current.pause()
            res.once('drain', resume)
          }
        },
        onResponseEnd() {
          cleanup()
          res.end()
        },
        onResponseError(_current, error) {
          onError(error)
        },
      },
    )
  } catch (error) {
    onError(error as Error)
  }
}
