export type Event = {
  id?: string
  event: string
  data: string
}

function decodeBlock(block: string): Event | undefined {
  let id: string | undefined
  let event = 'message'
  const lines: string[] = []
  let sawField = false
  for (const line of block.split('\n')) {
    if (line.startsWith('id:')) {
      sawField = true
      id = line.slice(3).trim()
    } else if (line.startsWith('event:')) {
      sawField = true
      event = line.slice(6).trim()
    } else if (line.startsWith('data:')) {
      sawField = true
      const rest = line.slice(5)
      lines.push(rest.startsWith(' ') ? rest.slice(1) : rest)
    }
  }
  if (!sawField) return undefined
  return { ...(id === undefined ? {} : { id }), data: lines.join('\n'), event }
}

export async function* parse(body: ReadableStream<Uint8Array>): AsyncGenerator<Event> {
  const reader = body.getReader()
  const decoder = new TextDecoder()
  let buffered = ''
  let pendingCr = false
  const append = (chunk: string) => {
    if (chunk.length === 0) return
    let text = chunk
    if (pendingCr) {
      pendingCr = false
      if (text.startsWith('\n')) text = text.slice(1)
    }
    if (text.endsWith('\r')) {
      pendingCr = true
      text = text.slice(0, -1) + '\n'
    }
    buffered += text.replace(/\r\n?/g, '\n')
  }
  try {
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      append(decoder.decode(value, { stream: true }))
      let end: number
      while ((end = buffered.indexOf('\n\n')) >= 0) {
        const block = buffered.slice(0, end)
        buffered = buffered.slice(end + 2)
        const message = decodeBlock(block)
        if (message) yield message
      }
    }
    append(decoder.decode())
    let end: number
    while ((end = buffered.indexOf('\n\n')) >= 0) {
      const block = buffered.slice(0, end)
      buffered = buffered.slice(end + 2)
      const message = decodeBlock(block)
      if (message) yield message
    }
    if (buffered.trim().length > 0) {
      const trailing = decodeBlock(buffered)
      if (trailing) yield trailing
    }
  } finally {
    reader.releaseLock()
  }
}
