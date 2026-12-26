import assert from 'node:assert/strict'
import * as http from 'node:http'
import * as https from 'node:https'
import { createServer, type AddressInfo, type Server } from 'node:net'
import test from 'node:test'
// @ts-expect-error This package compiles without Bun's types; `bun test` provides the module.
import { mock } from 'bun:test'
import { secureFetch } from './egress'

// secureFetch only dials public addresses, so requests for this one are sent over plain
// HTTP to a local server. The runtime's own HTTP client still handles the reply.
const PUBLIC_ADDRESS = '8.8.8.8'
const realHttps = { ...https }
let server: Server

mock.module('node:https', () => ({
  ...realHttps,
  request: (options: https.RequestOptions, onResponse: (r: http.IncomingMessage) => void) =>
    options.hostname === PUBLIC_ADDRESS
      ? http.request(
          {
            ...options,
            protocol: 'http:',
            hostname: '127.0.0.1',
            port: (server.address() as AddressInfo).port,
          },
          onResponse,
        )
      : realHttps.request(options, onResponse),
}))

async function fetchReply(reply: string): Promise<Response> {
  server = createServer((socket) => {
    socket.on('error', () => {})
    socket.once('data', () => socket.write(reply))
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  try {
    return await secureFetch(`https://${PUBLIC_ADDRESS}/`, { timeoutMs: 1000 })
  } finally {
    server.close()
  }
}

test('a 101 reply fails the request instead of leaving it pending', async () => {
  await assert.rejects(
    fetchReply(
      'HTTP/1.1 101 Switching Protocols\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n\r\n',
    ),
    /closed without a response/,
  )
})

test('an ordinary reply is still returned', async () => {
  const response = await fetchReply(
    'HTTP/1.1 200 OK\r\nContent-Length: 2\r\nConnection: close\r\n\r\nok',
  )
  assert.equal(await response.text(), 'ok')
})
