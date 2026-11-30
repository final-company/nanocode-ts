import * as Crypto from 'node:crypto'
import * as Http from 'node:http'

export type Reply =
  | { kind: 'error'; status: number }
  | { kind: 'text'; textBytes: number; thinkingBytes: number }
  | { kind: 'tool'; inputBytes: number; textBytes: number; thinkingBytes: number }

export type Request = {
  bodyBytes: number
  echoed: number
  expected: number
  firstByteMs: number | null
  n: number
  readMs: number
  replied: string
  responseBytes: number
  sha256: string
  status: number
}

type Expectation = { needle: Buffer }

const deltaBytes = 65_536

const checked = 16

const words =
  'the ledger settles each payment once and the node keeps the index small while the turn log holds every record '

function filler(bytes: number, seed: number) {
  let text = 'part ' + seed + ': '
  while (text.length < bytes) text += words
  return text.slice(0, bytes)
}

function event(name: string, data: object) {
  return 'event: ' + name + '\ndata: ' + JSON.stringify(data) + '\n\n'
}

export async function start() {
  const anomalies: string[] = []
  const queue: Reply[] = []
  const requests: Request[] = []
  let expectations: Expectation[] = []
  let serial = 0

  const write = (response: Http.ServerResponse, text: string) =>
    new Promise<number>((resolve) => {
      const bytes = Buffer.byteLength(text)
      if (response.write(text)) resolve(bytes)
      else response.once('drain', () => resolve(bytes))
    })

  const stream = async (response: Http.ServerResponse, n: number, reply: Reply) => {
    if (reply.kind === 'error') throw new Error('an error reply has no stream')
    let bytes = 0
    let index = 0
    const needles: Buffer[] = []
    const send = async (name: string, data: object) => {
      bytes += await write(response, event(name, data))
    }
    const deltas = async (total: number, delta: (text: string) => object) => {
      for (let sent = 0, part = 0; sent < total; sent += deltaBytes, part++)
        await send('content_block_delta', {
          delta: delta(filler(Math.min(deltaBytes, total - sent), n * 1_000_000 + part)),
          index,
          type: 'content_block_delta',
        })
    }

    response.writeHead(200, { 'content-type': 'text/event-stream' })
    await send('message_start', {
      message: {
        content: [],
        id: 'msg_' + n,
        model: 'claude-opus-5-5',
        role: 'assistant',
        stop_reason: null,
        stop_sequence: null,
        type: 'message',
        usage: { input_tokens: 8, output_tokens: 0 },
      },
      type: 'message_start',
    })

    if (reply.thinkingBytes > 0) {
      const signature = 'sig' + n + Crypto.randomBytes(384).toString('base64')
      needles.push(Buffer.from(signature))
      await send('content_block_start', {
        content_block: { signature: '', thinking: '', type: 'thinking' },
        index,
        type: 'content_block_start',
      })
      await deltas(reply.thinkingBytes, (thinking) => ({ thinking, type: 'thinking_delta' }))
      await send('content_block_delta', {
        delta: { signature, type: 'signature_delta' },
        index,
        type: 'content_block_delta',
      })
      await send('content_block_stop', { index, type: 'content_block_stop' })
      index++
    }

    if (reply.textBytes > 0) {
      await send('content_block_start', {
        content_block: { text: '', type: 'text' },
        index,
        type: 'content_block_start',
      })
      await deltas(reply.textBytes, (text) => ({ text, type: 'text_delta' }))
      await send('content_block_stop', { index, type: 'content_block_stop' })
      index++
    }

    if (reply.kind === 'tool') {
      const id = 'toolu_' + n + '_' + Crypto.randomBytes(8).toString('hex')
      needles.push(Buffer.from(id))
      await send('content_block_start', {
        content_block: { id, input: {}, name: 'sink', type: 'tool_use' },
        index,
        type: 'content_block_start',
      })
      const partial = (text: string) => ({ partial_json: text, type: 'input_json_delta' })
      await send('content_block_delta', {
        delta: partial('{"data":"'),
        index,
        type: 'content_block_delta',
      })
      await deltas(reply.inputBytes, partial)
      await send('content_block_delta', {
        delta: partial('"}'),
        index,
        type: 'content_block_delta',
      })
      await send('content_block_stop', { index, type: 'content_block_stop' })
    }

    await send('message_delta', {
      delta: { stop_reason: reply.kind === 'tool' ? 'tool_use' : 'end_turn', stop_sequence: null },
      type: 'message_delta',
      usage: { output_tokens: 4 },
    })
    await send('message_stop', { type: 'message_stop' })
    response.end()
    return { bytes, needles }
  }

  const server = Http.createServer(async (request, response) => {
    const n = ++serial
    const began = performance.now()
    const hash = Crypto.createHash('sha256')
    const needles = expectations.slice(-checked).map((expectation) => expectation.needle)
    const seen = new Set<number>()
    const longest = Math.max(1, ...needles.map((needle) => needle.length))
    let bodyBytes = 0
    let firstByteMs: number | null = null
    let tail = Buffer.alloc(0)

    try {
      for await (const chunk of request as AsyncIterable<Buffer>) {
        firstByteMs ??= performance.now() - began
        bodyBytes += chunk.length
        hash.update(chunk)
        const window = tail.length === 0 ? chunk : Buffer.concat([tail, chunk])
        for (const [index, needle] of needles.entries())
          if (!seen.has(index) && window.includes(needle)) seen.add(index)
        tail = Buffer.from(window.subarray(Math.max(0, window.length - longest + 1)))
      }
    } catch (error) {
      anomalies.push(
        n +
          ': the body ended after ' +
          bodyBytes +
          ' of ' +
          request.headers['content-length'] +
          ' bytes: ' +
          String(error),
      )
      return
    }

    const path = new URL(request.url ?? '/', 'http://model').pathname
    const entry: Request = {
      bodyBytes,
      echoed: seen.size,
      expected: needles.length,
      firstByteMs,
      n,
      readMs: performance.now() - began,
      replied: 'none',
      responseBytes: 0,
      sha256: hash.digest('hex'),
      status: 0,
    }
    requests.push(entry)
    const fail = (status: number, type: string, message: string) => {
      entry.status = status
      response.writeHead(status, { 'content-type': 'application/json' })
      response.end(JSON.stringify({ error: { message, type }, type: 'error' }))
    }

    if (request.method !== 'POST' || path !== '/v1/messages') {
      anomalies.push(n + ': ' + request.method + ' ' + request.url)
      return fail(404, 'not_found_error', 'not scripted')
    }
    if (entry.echoed !== entry.expected)
      anomalies.push(n + ': echoed ' + entry.echoed + ' of ' + entry.expected + ' earlier blocks')
    const reply = queue.shift()
    if (!reply) {
      anomalies.push(n + ': no scripted reply')
      return fail(500, 'api_error', 'no scripted reply')
    }
    entry.replied = reply.kind
    if (reply.kind === 'error') return fail(reply.status, 'overloaded_error', 'Overloaded')

    entry.status = 200
    const sent = await stream(response, n, reply)
    entry.responseBytes = sent.bytes
    expectations = [...expectations, ...sent.needles.map((needle) => ({ needle }))]
  })

  server.keepAliveTimeout = 0
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const address = server.address()
  if (address === null || typeof address === 'string') throw new Error('the model has no port')
  return {
    anomalies,
    close: () => {
      server.closeAllConnections()
      server.close()
    },
    queue,
    requests,
    reset: () => {
      expectations = []
      queue.length = 0
    },
    url: 'http://127.0.0.1:' + address.port,
  }
}
