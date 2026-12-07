import type {
  Agent,
  IncomingHttpHeaders,
  IncomingMessage,
  OutgoingHttpHeaders,
  ServerResponse,
} from 'node:http'
import type { ServerOptions } from 'node:https'
import type { Socket } from 'node:net'
import type { Readable } from 'node:stream'
import type { ConnectionOptions } from 'node:tls'
import type { Dispatcher } from 'undici'
import type { ProxyServer } from './http-proxy.js'

export type Target = Pick<
  ConnectionOptions,
  'pfx' | 'key' | 'passphrase' | 'cert' | 'ca' | 'ciphers' | 'secureProtocol'
> & {
  protocol?: string | null
  hostname?: string | null
  host?: string | null
  port?: number | string | null
  path?: string | null
  socketPath?: string
}
export type CookieRewrite = string | Record<string, string | null>
export interface ProxyOptions {
  target?: string | URL | Target
  forward?: string | URL | Target
  agent?: Agent | false
  undici?: Dispatcher | false
  ssl?: ServerOptions
  ws?: boolean
  xfwd?: boolean
  secure?: boolean
  toProxy?: boolean
  prependPath?: boolean
  ignorePath?: boolean
  localAddress?: string
  changeOrigin?: boolean
  preserveHeaderKeyCase?: boolean
  auth?: string
  ca?: ConnectionOptions['ca']
  hostRewrite?: string
  autoRewrite?: boolean
  protocolRewrite?: string
  cookieDomainRewrite?: CookieRewrite
  cookiePathRewrite?: CookieRewrite
  headers?: OutgoingHttpHeaders
  method?: string
  proxyTimeout?: number
  timeout?: number
  followRedirects?: boolean
  buffer?: Readable
  selfHandleResponse?: boolean
}
export type ResolvedOptions = Omit<ProxyOptions, 'target' | 'forward'> & {
  target?: Target
  forward?: Target
}
export type ErrorCallback<R = ServerResponse> = (
  error: NodeJS.ErrnoException,
  req: IncomingMessage,
  res: R,
  target?: Target,
) => void
export type Pass<R = ServerResponse> = (
  req: IncomingMessage,
  res: R,
  options: ResolvedOptions,
  head: Buffer | undefined,
  server: ProxyServer,
  callback?: ErrorCallback<R>,
) => unknown
export type WebPass = Pass<ServerResponse>
export type WsPass = Pass<Socket>
export interface ResponseHead {
  statusCode?: number
  statusMessage?: string
  headers: IncomingHttpHeaders
  rawHeaders?: string[]
}
