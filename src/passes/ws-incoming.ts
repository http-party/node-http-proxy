import http, { type IncomingHttpHeaders, type IncomingMessage } from 'node:http'
import https from 'node:https'
import type { Socket } from 'node:net'
import {
  forwardedHeaders,
  hasEncryptedConnection,
  isSSL,
  setupOutgoing,
  setupSocket,
} from '../common.js'
import type { ResolvedOptions, WsPass } from '../types.js'

export function checkMethodAndHeader(req: IncomingMessage, socket: Socket) {
  if (req.method !== 'GET' || req.headers.upgrade?.toLowerCase() !== 'websocket') {
    socket.destroy()
    return true
  }
}

export function XHeaders(req: IncomingMessage, _socket: Socket, options: ResolvedOptions) {
  if (options.xfwd) forwardedHeaders(req, hasEncryptedConnection(req) ? 'wss' : 'ws')
}

function httpHead(status: string, headers: IncomingHttpHeaders) {
  const lines = [status]
  for (const [key, value] of Object.entries(headers)) {
    for (const item of Array.isArray(value) ? value : [value]) lines.push(key + ': ' + item)
  }
  return lines.join('\r\n') + '\r\n\r\n'
}

export const stream: WsPass = function stream(req, socket, options, head, server, callback) {
  setupSocket(socket)
  if (head?.length) socket.unshift(head)
  const transport = isSSL.test(options.target!.protocol || '') ? https : http
  const proxyReq = transport.request(setupOutgoing({ ...options.ssl }, options, req))
  server.emit('proxyReqWs', proxyReq, req, socket, options, head)
  function onError(error: Error) {
    if (callback) callback(error, req, socket)
    else server.emit('error', error, req, socket)
    socket.end()
  }
  proxyReq.on('error', onError)
  proxyReq.on('response', (response) => {
    socket.write(
      httpHead(
        `HTTP/${response.httpVersion} ${response.statusCode} ${response.statusMessage}`,
        response.headers,
      ),
    )
    response.pipe(socket)
  })
  proxyReq.on('upgrade', (response, upstream, proxyHead) => {
    upstream.on('error', onError)
    upstream.once('end', () => server.emit('close', response, upstream, proxyHead))
    socket.on('error', () => upstream.end())
    setupSocket(upstream)
    if (proxyHead.length) upstream.unshift(proxyHead)
    socket.write(httpHead('HTTP/1.1 101 Switching Protocols', response.headers))
    upstream.pipe(socket).pipe(upstream)
    server.emit('open', upstream)
    server.emit('proxySocket', upstream)
  })
  proxyReq.end()
}
