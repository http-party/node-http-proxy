import http, { type IncomingMessage, type ServerResponse } from 'node:http'
import https from 'node:https'
import followRedirects from 'follow-redirects'
import { forwardedHeaders, hasEncryptedConnection, setupOutgoing } from '../common.js'
import { canDispatch, dispatch } from '../undici.js'
import type { WebPass, ResolvedOptions, Target } from '../types.js'
import * as outgoing from './web-outgoing.js'

export function deleteLength(req: IncomingMessage) {
  if (
    (req.method === 'DELETE' || req.method === 'OPTIONS') &&
    !req.headers['content-length'] &&
    !req.headers['transfer-encoding']
  ) {
    req.headers['content-length'] = '0'
  }
}

export function timeout(req: IncomingMessage, _res: ServerResponse, options: ResolvedOptions) {
  if (options.timeout) req.socket.setTimeout(options.timeout)
}

export function XHeaders(
  req: IncomingMessage & { isSpdy?: boolean },
  _res: ServerResponse,
  options: ResolvedOptions,
) {
  if (!options.xfwd) return
  forwardedHeaders(req, req.isSpdy || hasEncryptedConnection(req) ? 'https' : 'http')
  req.headers['x-forwarded-host'] ||= req.headers.host || ''
}

export const stream: WebPass = function stream(req, res, options, _head, server, callback) {
  const { target, forward } = options
  server.emit('start', req, res, target || forward)
  if (target && canDispatch(req, options, target, server)) {
    dispatch(req, res, options, target, options.undici || server.getDispatcher(), server, callback)
    return
  }

  const input = options.buffer || req
  function request(dest: Target, key: 'target' | 'forward') {
    const protocol = dest.protocol === 'https:' ? 'https' : 'http'
    const outgoing = setupOutgoing({ ...options.ssl }, options, req, key)
    const upstream = options.followRedirects
      ? followRedirects[protocol].request(outgoing)
      : (protocol === 'https' ? https : http).request(outgoing)
    const onError = (err: NodeJS.ErrnoException) => {
      if (req.socket.destroyed && err.code === 'ECONNRESET') {
        server.emit('econnreset', err, req, res, dest)
      } else if (callback) callback(err, req, res, dest)
      else server.emit('error', err, req, res, dest)
    }
    req.on('error', onError)
    upstream.on('error', onError)
    upstream.on('close', () => req.off('error', onError))
    return upstream
  }

  if (forward) {
    const forwardReq = request(forward, 'forward')
    forwardReq.on('response', (response: IncomingMessage) => response.resume())
    input.pipe(forwardReq)
    if (!target) return res.end()
  }
  const proxyReq = request(target!, 'target')
  proxyReq.on('socket', () => {
    if (!proxyReq.getHeader('expect')) server.emit('proxyReq', proxyReq, req, res, options)
  })
  if (options.proxyTimeout) proxyReq.setTimeout(options.proxyTimeout, () => proxyReq.destroy())
  const abort = () => proxyReq.destroy()
  res.once('close', abort)
  proxyReq.on('close', () => res.off('close', abort))
  proxyReq.on('response', (upstream: IncomingMessage) => {
    server.emit('proxyRes', upstream, req, res)
    if (!res.headersSent && !options.selfHandleResponse) {
      outgoing.removeChunked(req, res, upstream)
      outgoing.setConnection(req, res, upstream)
      outgoing.setRedirectHostRewrite(req, res, upstream, options)
      outgoing.writeHeaders(req, res, upstream, options)
      outgoing.writeStatusCode(req, res, upstream)
    }
    const end = () => server.emit('end', req, res, upstream)
    if (res.writableEnded) end()
    else {
      upstream.once('end', end)
      if (!options.selfHandleResponse) {
        upstream.once('error', (err) => res.destroy(err))
        upstream.pipe(res)
      }
    }
  })
  input.pipe(proxyReq)
}
