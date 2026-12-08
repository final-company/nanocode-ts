import type * as Plans from './Plans.ts'

export function anthropicToResponses(
  body: Record<string, unknown>,
  options: anthropicToResponses.Options,
): Record<string, unknown> {
  const sys = body['system']
  const instructions = (() => {
    if (typeof sys === 'string') return sys
    if (Array.isArray(sys)) {
      const joined = sys
        .map((part) =>
          part && typeof part === 'object' && 'text' in part
            ? String((part as { text?: unknown }).text ?? '')
            : '',
        )
        .filter(Boolean)
        .join('\n')
      if (joined) return joined
    }
    return options.defaultInstructions ?? 'You are a helpful coding assistant.'
  })()

  const messages = Array.isArray(body['messages'])
    ? (body['messages'] as Record<string, unknown>[])
    : []
  const input: unknown[] = []

  for (const msg of messages) {
    const role = msg['role'] === 'assistant' ? 'assistant' : 'user'
    const content = msg['content']
    if (typeof content === 'string') {
      input.push({
        content: [{ text: content, type: role === 'assistant' ? 'output_text' : 'input_text' }],
        role,
        type: 'message',
      })
      continue
    }
    if (!Array.isArray(content)) continue

    const parts: unknown[] = []
    for (const block of content as Record<string, unknown>[]) {
      if (block['type'] === 'text' && typeof block['text'] === 'string') {
        parts.push({
          text: block['text'],
          type: role === 'assistant' ? 'output_text' : 'input_text',
        })
      } else if (block['type'] === 'tool_use') {
        input.push({
          arguments: JSON.stringify(block['input'] ?? {}),
          call_id: String(block['id'] ?? ''),
          name: String(block['name'] ?? ''),
          type: 'function_call',
        })
      } else if (block['type'] === 'tool_result') {
        const out =
          typeof block['content'] === 'string'
            ? block['content']
            : JSON.stringify(block['content'] ?? '')
        input.push({
          call_id: String(block['tool_use_id'] ?? ''),
          output: out,
          type: 'function_call_output',
        })
      }
    }
    if (parts.length > 0) input.push({ content: parts, role, type: 'message' })
  }

  const tools = Array.isArray(body['tools'])
    ? (body['tools'] as Record<string, unknown>[]).map((tool) => ({
        description: typeof tool['description'] === 'string' ? tool['description'] : '',
        name: String(tool['name'] ?? ''),
        parameters: (tool['input_schema'] as Record<string, unknown>) ?? {
          properties: {},
          type: 'object',
        },
        type: 'function',
      }))
    : undefined

  return {
    input,
    instructions,
    model: options.model,
    store: false,
    stream: true,
    ...(tools && tools.length > 0 ? { tools } : {}),
  }
}

export declare namespace anthropicToResponses {
  type Options = {
    readonly defaultInstructions?: string | undefined
    readonly model: string
  }
}

export function normalizeHeaders(
  dispatch: normalizeHeaders.Dispatch,
  options: normalizeHeaders.Options,
): [string, string][] {
  const entries: [string, string][] = Array.isArray(dispatch.headers)
    ? dispatch.headers.map((entry) => [entry[0], entry[1]])
    : []
  const has = (name: string) => entries.some((entry) => entry[0].toLowerCase() === name)

  if (!has('content-type')) entries.push(['content-type', 'application/json'])
  if (options.provider === 'claude' && !has('anthropic-version')) {
    entries.push(['anthropic-version', options.anthropicVersion ?? '2023-06-01'])
  }

  return entries
}

export declare namespace normalizeHeaders {
  type Dispatch = {
    readonly headers?: readonly (readonly [string, string])[] | undefined
  }
  type Options = {
    readonly anthropicVersion?: string | undefined
    readonly provider: Plans.Provider
  }
}

export function planModel(model: string, options: planModel.Options): string {
  const slash = model.lastIndexOf('/')
  const leaf = slash >= 0 ? model.slice(slash + 1) : model

  if (options.provider === 'claude') {
    const dashed = leaf.replace(/(\d)\.(\d)/g, '$1-$2')
    return dashed.startsWith('claude-') ? dashed : (options.fallback ?? 'claude-opus-5-5')
  }
  if (options.provider === 'codex') {
    return leaf.startsWith('gpt-') ? leaf : (options.fallback ?? 'gpt-6.2-sol')
  }
  return leaf.startsWith('gemini-') ? leaf : (options.fallback ?? leaf)
}

export declare namespace planModel {
  type Options = {
    readonly fallback?: string | undefined
    readonly provider: Plans.Provider
  }
}

export function responsesToAnthropicStream(
  upstream: Response,
  options: responsesToAnthropicStream.Options,
): Response {
  const body = upstream.body
  if (!body) return upstream

  const encoder = new TextEncoder()
  const decoder = new TextDecoder()
  const messageId = options.messageId ?? 'msg_' + crypto.randomUUID().replace(/-/g, '')
  let buffer = ''
  let started = false
  let textOpen = false
  let blockIndex = 0
  let inputTokens = 0
  let outputTokens = 0
  let stopReason = 'end_turn'

  const emit = (
    controller: TransformStreamDefaultController<Uint8Array>,
    event: string,
    data: unknown,
  ) => {
    controller.enqueue(
      encoder.encode('event: ' + event + '\ndata: ' + JSON.stringify(data) + '\n\n'),
    )
  }

  const ensureStart = (controller: TransformStreamDefaultController<Uint8Array>) => {
    if (started) return
    started = true
    emit(controller, 'message_start', {
      message: {
        content: [],
        id: messageId,
        model: options.model,
        role: 'assistant',
        stop_reason: null,
        stop_sequence: null,
        type: 'message',
        usage: { input_tokens: 0, output_tokens: 0 },
      },
      type: 'message_start',
    })
  }

  const closeText = (controller: TransformStreamDefaultController<Uint8Array>) => {
    if (!textOpen) return
    textOpen = false
    emit(controller, 'content_block_stop', { index: blockIndex, type: 'content_block_stop' })
    blockIndex += 1
  }

  const handleEvent = (controller: TransformStreamDefaultController<Uint8Array>, raw: string) => {
    let event: Record<string, unknown>
    try {
      event = JSON.parse(raw) as Record<string, unknown>
    } catch {
      return
    }

    const kind = String(event['type'] ?? '')
    if (kind === 'response.output_text.delta' && typeof event['delta'] === 'string') {
      ensureStart(controller)
      if (!textOpen) {
        textOpen = true
        emit(controller, 'content_block_start', {
          content_block: { text: '', type: 'text' },
          index: blockIndex,
          type: 'content_block_start',
        })
      }
      emit(controller, 'content_block_delta', {
        delta: { text: event['delta'], type: 'text_delta' },
        index: blockIndex,
        type: 'content_block_delta',
      })
      return
    }

    if (kind === 'response.output_item.done') {
      const item = event['item'] as Record<string, unknown> | undefined
      if (!item || item['type'] !== 'function_call') return
      ensureStart(controller)
      closeText(controller)
      stopReason = 'tool_use'
      const idx = blockIndex
      blockIndex += 1
      emit(controller, 'content_block_start', {
        content_block: {
          id: String(item['call_id'] ?? 'call_' + idx),
          input: {},
          name: String(item['name'] ?? ''),
          type: 'tool_use',
        },
        index: idx,
        type: 'content_block_start',
      })
      emit(controller, 'content_block_delta', {
        delta: { partial_json: String(item['arguments'] ?? '{}'), type: 'input_json_delta' },
        index: idx,
        type: 'content_block_delta',
      })
      emit(controller, 'content_block_stop', { index: idx, type: 'content_block_stop' })
      return
    }

    if (kind === 'response.completed') {
      const resp = event['response'] as
        | { usage?: { input_tokens?: number; output_tokens?: number } }
        | undefined
      if (resp?.usage?.input_tokens) inputTokens = resp.usage.input_tokens
      if (resp?.usage?.output_tokens) outputTokens = resp.usage.output_tokens
    }
  }

  const transform = new TransformStream<Uint8Array, Uint8Array>({
    flush(controller) {
      ensureStart(controller)
      closeText(controller)
      emit(controller, 'message_delta', {
        delta: { stop_reason: stopReason, stop_sequence: null },
        type: 'message_delta',
        usage: { input_tokens: inputTokens, output_tokens: outputTokens },
      })
      emit(controller, 'message_stop', { type: 'message_stop' })
    },
    transform(chunk, controller) {
      buffer += decoder.decode(chunk, { stream: true })
      const lines = buffer.split('\n')
      buffer = lines.pop() ?? ''
      for (const line of lines) {
        const trimmed = line.trim()
        if (!trimmed.startsWith('data:')) continue
        const data = trimmed.slice('data:'.length).trim()
        if (data && data !== '[DONE]') handleEvent(controller, data)
      }
    },
  })

  return new Response(body.pipeThrough(transform), {
    headers: { 'content-type': 'text/event-stream; charset=utf-8' },
    status: 200,
  })
}

export declare namespace responsesToAnthropicStream {
  type Options = {
    readonly messageId?: string | undefined
    readonly model: string
  }
}
