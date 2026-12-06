import * as Contracts from '../Contracts.ts'

function toAb(u8: Uint8Array): ArrayBuffer {
  return u8.buffer.slice(u8.byteOffset, u8.byteOffset + u8.byteLength) as ArrayBuffer
}

const encoder = new TextEncoder()
const decoder = new TextDecoder()

const DDL_STMTS: readonly [string, ...Contracts.SqlValue[]][] = [
  [
    'CREATE TABLE IF NOT EXISTS nanocode_formats (component TEXT PRIMARY KEY, version INTEGER NOT NULL) WITHOUT ROWID',
  ],
  [
    'CREATE TABLE IF NOT EXISTS mws_root (session INTEGER PRIMARY KEY, slot INTEGER NOT NULL, root INTEGER NOT NULL, id TEXT NOT NULL)',
  ],
  ['CREATE TABLE IF NOT EXISTS mws_gate (id INTEGER PRIMARY KEY, body BLOB NOT NULL, chunks BLOB)'],
  ['CREATE TABLE IF NOT EXISTS mws_template (digest BLOB PRIMARY KEY, body BLOB NOT NULL)'],
  [
    "INSERT INTO nanocode_formats (component, version) VALUES ('gatelog', 1) ON CONFLICT (component) DO NOTHING",
  ],
]

const SQL_ENROL =
  'INSERT INTO mws_root (session, slot, root, id) VALUES (CAST(?1 AS INTEGER), (SELECT coalesce(max(slot), 0) + 1 FROM mws_root), 0, ?2) ON CONFLICT (session) DO NOTHING'
const SQL_PUT_RECORD =
  'INSERT INTO mws_template (digest, body) VALUES (?1, ?2) ON CONFLICT (digest) DO UPDATE SET body = excluded.body'
const SQL_PUT_TEMPLATE =
  'INSERT INTO mws_template (digest, body) VALUES (?1, ?2) ON CONFLICT (digest) DO NOTHING'
const SQL_FIRST_GATE =
  'INSERT INTO mws_gate (id, body, chunks) SELECT m.slot * 4294967296 + CAST(?2 AS INTEGER), ?3, null FROM mws_root m WHERE m.session = CAST(?1 AS INTEGER) RETURNING CAST(id / 4294967296 AS TEXT)'
const SQL_SOLE_GATE =
  'INSERT INTO mws_gate (id, body, chunks) VALUES (CAST(?1 AS INTEGER), ?2, null)'

type ToolSpec = {
  name: string
  description?: string
  effect?: string
  parameters?: unknown
}

type FastLoadReply =
  | { kind: 'fresh'; session_key: string }
  | {
      kind: 'loaded'
      session_key: string
      slot: number
      root: number
      last_seq: number
      turn_ordinal: number
      call_next: number
      template_digest_hex: string
      template_json: string
      tools: string[]
      messages: string[]
      seen_prompts: string[]
    }
  | { kind: 'declined'; reason: string }

type SealParts = {
  sessionKey: string
  templateDigest: Uint8Array
  templateBlob: Uint8Array
  metaKey: Uint8Array
  metaBlob: Uint8Array
  gateBlob: Uint8Array
}

function decodeSealParts(buf: Uint8Array): SealParts {
  if (buf.byteLength === 0 || buf[0] !== 0) {
    throw new Error(decoder.decode(buf.subarray(1)) || 'fast_seal failed')
  }
  const view = new DataView(buf.buffer, buf.byteOffset, buf.byteLength)
  let at = 1
  const next = () => {
    const len = view.getUint32(at, true)
    at += 4
    const slice = buf.subarray(at, at + len)
    at += len
    return slice
  }
  const sessionKey = decoder.decode(next())
  const templateDigest = next().slice()
  const templateBlob = next().slice()
  const metaKey = next().slice()
  const metaBlob = next().slice()
  const gateBlob = next().slice()
  return { sessionKey, templateDigest, templateBlob, metaKey, metaBlob, gateBlob }
}

function toHex(bytes: Uint8Array): string {
  let s = ''
  for (let i = 0; i < bytes.length; i++) {
    s += bytes[i]!.toString(16).padStart(2, '0')
  }
  return s
}

function encodeFastSql(sql: Contracts.SqlHost, statementsBytes: Uint8Array): Uint8Array {
  const view = new DataView(
    statementsBytes.buffer,
    statementsBytes.byteOffset,
    statementsBytes.byteLength,
  )
  let at = 0
  const count = view.getUint32(at, true)
  at += 4
  const stmts: [string, ...Contracts.SqlValue[]][] = []
  for (let i = 0; i < count; i++) {
    const sqlLen = view.getUint32(at, true)
    at += 4
    const query = decoder.decode(statementsBytes.subarray(at, at + sqlLen))
    at += sqlLen
    const pCount = view.getUint32(at, true)
    at += 4
    const params: Contracts.SqlValue[] = []
    for (let j = 0; j < pCount; j++) {
      const kind = statementsBytes[at++]
      const len = view.getUint32(at, true)
      at += 4
      const raw = statementsBytes.subarray(at, at + len)
      at += len
      params.push(kind === 0 ? decoder.decode(raw) : toAb(raw))
    }
    stmts.push([query, ...params])
  }
  let results: Contracts.SqlValue[][][]
  try {
    const tx = sql.transaction('log', 'fast_load', stmts, 'read')
    if (tx instanceof Promise) {
      throw new Error('async SQL unsupported in fast_load')
    }
    results = tx
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err)
    if (msg.includes('no such table')) {
      const empty = new Uint8Array(4)
      return empty
    }
    throw err
  }
  const chunks: Uint8Array[] = []
  let rowCount = 0
  let totalBytes = 4
  for (let sIdx = 0; sIdx < results.length; sIdx++) {
    const rows = results[sIdx]!
    for (let rIdx = 0; rIdx < rows.length; rIdx++) {
      rowCount++
      const row = rows[rIdx]!
      const encodedCols: (Uint8Array | null)[] = Array.from<Uint8Array | null>({
        length: row.length,
      })
      let rowLen = 8
      for (let cIdx = 0; cIdx < row.length; cIdx++) {
        const cell = row[cIdx]
        if (cell === null || cell === undefined) {
          encodedCols[cIdx] = null
          rowLen += 4
        } else if (cell instanceof Uint8Array) {
          encodedCols[cIdx] = cell
          rowLen += 4 + cell.byteLength
        } else if (cell instanceof ArrayBuffer) {
          const u8 = new Uint8Array(cell)
          encodedCols[cIdx] = u8
          rowLen += 4 + u8.byteLength
        } else {
          const u8 = encoder.encode(String(cell))
          encodedCols[cIdx] = u8
          rowLen += 4 + u8.byteLength
        }
      }
      const buf = new Uint8Array(rowLen)
      const dv = new DataView(buf.buffer)
      let off = 0
      dv.setUint32(off, sIdx, true)
      off += 4
      dv.setUint32(off, encodedCols.length, true)
      off += 4
      for (let cIdx = 0; cIdx < encodedCols.length; cIdx++) {
        const col = encodedCols[cIdx]
        if (col === null) {
          dv.setUint32(off, 0xffffffff, true)
          off += 4
        } else {
          dv.setUint32(off, col.byteLength, true)
          off += 4
          buf.set(col, off)
          off += col.byteLength
        }
      }
      chunks.push(buf)
      totalBytes += rowLen
    }
  }
  const out = new Uint8Array(totalBytes)
  new DataView(out.buffer).setUint32(0, rowCount, true)
  let off = 4
  for (let i = 0; i < chunks.length; i++) {
    out.set(chunks[i]!, off)
    off += chunks[i]!.byteLength
  }
  return out
}

type SseResult = {
  id: string
  model: string
  stopReason: string
  usage: {
    input_tokens: number
    output_tokens: number
    cache_creation_input_tokens?: number
    cache_read_input_tokens?: number
  }
  blocks: Array<
    | { type: 'text'; text: string }
    | { type: 'tool_use'; id: string; name: string; inputJson: string }
    | { type: 'thinking'; thinking: string; signature: string }
    | { type: 'redacted_thinking'; data: string }
  >
  error?: string
}

async function parseClaudeSse(response: Response): Promise<SseResult> {
  const result: SseResult = {
    id: '',
    model: '',
    stopReason: '',
    usage: { input_tokens: 0, output_tokens: 0 },
    blocks: [],
  }
  const rawBlocks: Array<
    { type: string; id?: string; name?: string; text: string; sig: string } | undefined
  > = []
  const text = await response.text()
  let pos = 0
  const len = text.length
  while (pos < len) {
    let nl = text.indexOf('\n', pos)
    if (nl < 0) nl = len
    const line = text.slice(pos, nl).trimEnd()
    pos = nl + 1
    if (!line.startsWith('data:')) continue
    const payload = line.slice(5).trimStart()
    if (!payload || payload === '[DONE]') continue
    let evt: Record<string, unknown>
    try {
      evt = JSON.parse(payload) as Record<string, unknown>
    } catch {
      continue
    }
    const kind = evt.type
    if (kind === 'message_start') {
      const msg = evt.message as Record<string, unknown> | undefined
      if (msg) {
        if (typeof msg.id === 'string') result.id = msg.id
        if (typeof msg.model === 'string') result.model = msg.model
        const u = msg.usage as Record<string, number> | undefined
        if (u) {
          if (typeof u.input_tokens === 'number') result.usage.input_tokens = u.input_tokens
          if (typeof u.output_tokens === 'number') result.usage.output_tokens = u.output_tokens
          if (typeof u.cache_creation_input_tokens === 'number')
            result.usage.cache_creation_input_tokens = u.cache_creation_input_tokens
          if (typeof u.cache_read_input_tokens === 'number')
            result.usage.cache_read_input_tokens = u.cache_read_input_tokens
        }
      }
    } else if (kind === 'content_block_start') {
      const idx = evt.index as number
      const cb = evt.content_block as Record<string, unknown> | undefined
      if (cb && typeof idx === 'number') {
        const btype = String(cb.type ?? '')
        if (btype === 'tool_use') {
          rawBlocks[idx] = {
            type: 'tool_use',
            id: String(cb.id ?? ''),
            name: String(cb.name ?? ''),
            text: '',
            sig: '',
          }
        } else if (btype === 'text') {
          rawBlocks[idx] = { type: 'text', text: String(cb.text ?? ''), sig: '' }
        } else if (btype === 'thinking') {
          rawBlocks[idx] = {
            type: 'thinking',
            text: String(cb.thinking ?? ''),
            sig: String(cb.signature ?? ''),
          }
        } else if (btype === 'redacted_thinking') {
          rawBlocks[idx] = { type: 'redacted_thinking', text: String(cb.data ?? ''), sig: '' }
        } else {
          result.error = 'unsupported content block: ' + btype
          return result
        }
      }
    } else if (kind === 'content_block_delta') {
      const idx = evt.index as number
      const delta = evt.delta as Record<string, unknown> | undefined
      const slot = rawBlocks[idx]
      if (slot && delta) {
        const dt = delta.type
        if (dt === 'text_delta' && typeof delta.text === 'string') {
          slot.text += delta.text
        } else if (dt === 'input_json_delta' && typeof delta.partial_json === 'string') {
          slot.text += delta.partial_json
        } else if (dt === 'thinking_delta' && typeof delta.thinking === 'string') {
          slot.text += delta.thinking
        } else if (dt === 'signature_delta' && typeof delta.signature === 'string') {
          slot.sig += delta.signature
        }
      }
    } else if (kind === 'message_delta') {
      const delta = evt.delta as Record<string, unknown> | undefined
      if (delta && typeof delta.stop_reason === 'string') {
        result.stopReason = delta.stop_reason
      }
      const u = evt.usage as Record<string, number> | undefined
      if (u && typeof u.output_tokens === 'number') {
        result.usage.output_tokens = u.output_tokens
      }
    } else if (kind === 'error') {
      result.error = JSON.stringify(evt.error ?? evt)
      return result
    }
  }
  for (let idx = 0; idx < rawBlocks.length; idx++) {
    const b = rawBlocks[idx]
    if (!b) continue
    if (b.type === 'text') {
      result.blocks.push({ type: 'text', text: b.text })
    } else if (b.type === 'tool_use') {
      result.blocks.push({
        type: 'tool_use',
        id: b.id ?? '',
        name: b.name ?? '',
        inputJson: b.text || '{}',
      })
    } else if (b.type === 'thinking') {
      result.blocks.push({ type: 'thinking', thinking: b.text, signature: b.sig })
    } else if (b.type === 'redacted_thinking') {
      result.blocks.push({ type: 'redacted_thinking', data: b.text })
    }
  }
  return result
}

export class FastClaudeSession {
  readonly scope: string
  readonly sessionId: string
  readonly persistent: boolean

  private readonly engine: Contracts.Engine
  private readonly sql: Contracts.SqlHost
  private readonly init: Record<string, unknown>
  private readonly options: Record<string, unknown>
  private readonly toolSpecs: Map<string, ToolSpec>
  private readonly toolNames: string[]
  private readonly prefixBytes: Uint8Array
  private readonly suffixBytes: Uint8Array
  private readonly templateJson: string
  private readonly headers: [string, string][]
  private readonly compactThreshold: number

  private loaded = false
  private schemaReady = false
  private sessionKey = ''
  private slot = 0
  private seq = 0
  private turnOrdinal = 0
  private callNext = 0
  private templateDigestHex = ''
  private templateStored = false
  private toolsEmitted = false
  private wireBuf = new Uint8Array(16384)
  private wireLen = 0
  private encodeBuf = new Uint8Array(65536)
  private readonly seenLo: Uint32Array
  private readonly seenHi: Uint32Array
  private seenCursor = 0
  private seenCount = 0
  private lastCompletedId = ''
  private lastCompletedView: Contracts.TurnView | null = null
  private queued: {
    request_id: string
    prompt: string
    metadata: unknown
    first_seq: number
  } | null = null

  constructor(
    engine: Contracts.Engine,
    sql: Contracts.SqlHost,
    init: Record<string, unknown>,
    options: Record<string, unknown>,
    persistent: boolean,
  ) {
    this.engine = engine
    this.sql = sql
    this.init = init
    this.options = options
    this.persistent = persistent
    this.scope = String(init.scope)
    this.sessionId = String(init.session_id)
    this.toolSpecs = new Map()
    this.toolNames = []
    const apiTools: Array<{ name: string; description: string; input_schema: unknown }> = []
    for (const t of (init.tools ?? []) as ToolSpec[]) {
      this.toolSpecs.set(t.name, t)
      this.toolNames.push(t.name)
      apiTools.push({
        name: t.name,
        description: t.description ?? '',
        input_schema: t.parameters ?? { type: 'object', properties: {} },
      })
    }
    const maxTokens = (init.max_tokens as number | undefined) ?? 64000
    const contextWindow = (init.auto_compact_window_tokens as number | undefined) ?? 200000
    this.compactThreshold = Math.floor(contextWindow * 0.8)
    const reqTemplate = {
      model: String(init.model),
      max_tokens: maxTokens,
      cache_control: { type: 'ephemeral' },
      tools: apiTools,
      stream: true,
    }
    const tplObj = {
      rendering: {
        request: {
          model: String(init.model),
          max_tokens: maxTokens,
          cache_control: { type: 'ephemeral' },
          messages: [],
          tools: apiTools,
        },
        tool_result_tokens: 25000,
        policy: {
          model: String(init.model),
          context_window_tokens: contextWindow,
          omit_custom_model_thinking: false,
          thinking: 'session',
        },
        wire_profile: {
          enabled: false,
          identity: {
            installId: init.session_id,
            accountUuid: null,
            userId: null,
            platform: 'linux',
            arch: 'x64',
            version: '2.1.337',
          },
          session: init.session_id,
        },
      },
    }
    this.templateJson = JSON.stringify(tplObj)
    // Pre-serialize fixed prefix/suffix of /v1/messages request body for O(1) assembly!
    const prefixObj = JSON.stringify(reqTemplate)
    this.prefixBytes = encoder.encode(prefixObj.slice(0, -1) + ',"messages":[')
    this.suffixBytes = encoder.encode(']}')
    const retained = Number(options.log_retained_turns ?? 1000)
    const maxSeen = Number.isFinite(retained) && retained > 0 ? Math.max(1024, retained) : 1024
    this.seenLo = new Uint32Array(maxSeen)
    this.seenHi = new Uint32Array(maxSeen)
    // Place prefixBytes once at offset 0 of wireBuf so buildRequestBytes is zero-copy!
    this.ensureWireCap(this.prefixBytes.byteLength + 16384)
    this.wireBuf.set(this.prefixBytes, 0)
    this.wireLen = this.prefixBytes.byteLength
    this.headers = [
      ['anthropic-version', '2023-06-01'],
      ['content-type', 'application/json'],
      ['accept', 'text/event-stream'],
    ]
    if (typeof init.api_key === 'string' && init.api_key.length > 0) {
      this.headers.push(['x-api-key', init.api_key])
    }
  }

  static eligible(
    engine: Contracts.Engine,
    init: Record<string, unknown>,
    options: Record<string, unknown>,
    hostOptions: Contracts.HostOptions,
    soleWriter: boolean,
  ): { ok: boolean; persistent: boolean } {
    if (init.provider !== 'claude') return { ok: false, persistent: false }
    if (Contracts.isOpenAiModel(typeof init.model === 'string' ? init.model : undefined))
      return { ok: false, persistent: false }
    if (init.claude_orchestration !== undefined && init.claude_orchestration !== 'direct') {
      return { ok: false, persistent: false }
    }
    if (init.code_mode !== false) return { ok: false, persistent: false }
    if (init.subscription) return { ok: false, persistent: false }
    if (init.hands || init.remote) return { ok: false, persistent: false }
    if (init.gateway !== undefined && init.gateway !== 'vercel')
      return { ok: false, persistent: false }
    if (Array.isArray(init.mcp_servers) && init.mcp_servers.length > 0)
      return { ok: false, persistent: false }
    if (typeof init.instructions === 'string' && init.instructions.length > 0)
      return { ok: false, persistent: false }
    if (options.workspace || options.subagents || options.hooks)
      return { ok: false, persistent: false }
    if (options.onEvent || options.onDelta) return { ok: false, persistent: false }
    const declaredTools = (init.tools ?? []) as ToolSpec[]
    if (declaredTools.some((t) => t.effect !== undefined && t.effect !== 'none'))
      return { ok: false, persistent: false }
    const persistent = soleWriter && hostOptions.gate_shard === undefined
    const inMemory = !soleWriter && hostOptions.gate_shard !== undefined
    if (!persistent && !inMemory) return { ok: false, persistent: false }
    if (
      persistent &&
      (typeof engine.fast_load !== 'function' || typeof engine.fast_seal !== 'function')
    ) {
      return { ok: false, persistent: false }
    }
    return { ok: true, persistent }
  }

  private hashPromptLo(id: string): number {
    let h = 0x811c9dc5
    for (let i = 0; i < id.length; i++) {
      h = Math.imul(h ^ id.charCodeAt(i), 0x01000193)
    }
    return (h >>> 0) || 1
  }

  private hashPromptHi(id: string): number {
    let h = 0x9e3779b9
    for (let i = 0; i < id.length; i++) {
      h = Math.imul(h ^ (id.charCodeAt(i) + 17), 0x85ebca6b)
    }
    return (h >>> 0) || 1
  }

  private hasSeenPrompt(id: string): boolean {
    if (this.seenCount === 0) return false
    const lo = this.hashPromptLo(id)
    const hi = this.hashPromptHi(id)
    const limit = this.seenCount
    for (let i = 0; i < limit; i++) {
      if (this.seenLo[i] === lo && this.seenHi[i] === hi) return true
    }
    return false
  }

  private rememberSeenPrompt(id: string): void {
    this.seenLo[this.seenCursor] = this.hashPromptLo(id)
    this.seenHi[this.seenCursor] = this.hashPromptHi(id)
    this.seenCursor = (this.seenCursor + 1) % this.seenLo.length
    if (this.seenCount < this.seenLo.length) this.seenCount++
  }

  private encodeIntoScratch(text: string): Uint8Array {
    const maxBytes = text.length * 3
    if (maxBytes > this.encodeBuf.byteLength) {
      let cap = this.encodeBuf.byteLength
      while (cap < maxBytes) cap *= 2
      this.encodeBuf = new Uint8Array(cap)
    }
    const { written } = encoder.encodeInto(text, this.encodeBuf)
    return this.encodeBuf.subarray(0, written)
  }

  private ensureWireCap(need: number): void {
    if (need <= this.wireBuf.byteLength) return
    let cap = this.wireBuf.byteLength
    while (cap < need) cap *= 2
    const next = new Uint8Array(cap)
    next.set(this.wireBuf.subarray(0, this.wireLen))
    this.wireBuf = next
  }

  private appendWireBytes(bytes: Uint8Array, withComma: boolean): void {
    const hasMessages = this.wireLen > this.prefixBytes.byteLength
    const extra = bytes.byteLength + (withComma && hasMessages ? 1 : 0)
    this.ensureWireCap(this.wireLen + extra)
    if (withComma && hasMessages) {
      this.wireBuf[this.wireLen++] = 44 // ','
    }
    this.wireBuf.set(bytes, this.wireLen)
    this.wireLen += bytes.byteLength
  }

  private buildRequestBytes(extraChunks: Uint8Array[]): Uint8Array {
    const hasMessages = this.wireLen > this.prefixBytes.byteLength
    let extraLen = 0
    for (let i = 0; i < extraChunks.length; i++) {
      if (hasMessages || i > 0) extraLen += 1
      extraLen += extraChunks[i]!.byteLength
    }
    const total = this.wireLen + extraLen + this.suffixBytes.byteLength
    this.ensureWireCap(total)
    let off = this.wireLen
    for (let i = 0; i < extraChunks.length; i++) {
      if (hasMessages || i > 0) this.wireBuf[off++] = 44
      const c = extraChunks[i]!
      this.wireBuf.set(c, off)
      off += c.byteLength
    }
    this.wireBuf.set(this.suffixBytes, off)
    return this.wireBuf.subarray(0, total)
  }

  private ensureLoaded(): 'ok' | 'fallback' {
    if (this.loaded) return 'ok'
    if (!this.persistent) {
      this.loaded = true
      return 'ok'
    }
    const raw = this.engine.fast_load!(encoder.encode(this.sessionId), (stmts) =>
      encodeFastSql(this.sql, stmts),
    )
    if (raw.byteLength === 0 || raw[0] !== 0) {
      return 'fallback'
    }
    const dv = new DataView(raw.buffer, raw.byteOffset, raw.byteLength)
    const metaLen = dv.getUint32(1, true)
    const reply = JSON.parse(decoder.decode(raw.subarray(5, 5 + metaLen))) as FastLoadReply
    const wireLen = dv.getUint32(5 + metaLen, true)
    const wireSlice = wireLen > 0 ? raw.subarray(9 + metaLen, 9 + metaLen + wireLen) : null
    if (reply.kind === 'declined') {
      return 'fallback'
    }
    if (reply.kind === 'fresh') {
      this.sessionKey = reply.session_key
      this.loaded = true
      return 'ok'
    }
    this.sessionKey = reply.session_key
    this.slot = reply.slot
    this.seq = reply.last_seq
    this.turnOrdinal = reply.turn_ordinal
    this.callNext = reply.call_next
    this.templateDigestHex = reply.template_digest_hex
    this.templateStored = true
    this.toolsEmitted = reply.tools.length > 0
    this.schemaReady = true
    if (wireSlice) this.appendWireBytes(wireSlice, false)
    for (const p of reply.seen_prompts) {
      this.rememberSeenPrompt(p)
    }
    this.loaded = true
    return 'ok'
  }

  pending(scope: string): Contracts.TurnView[] | 'fallback' {
    if (scope !== this.scope) return 'fallback'
    if (this.queued) {
      return [
        {
          report: { request_id: this.queued.request_id, status: 'pending' },
          first_seq: this.queued.first_seq,
          last_seq: null,
          cancel_requested: false,
          metadata: this.queued.metadata,
        },
      ]
    }
    if (this.ensureLoaded() === 'fallback') return 'fallback'
    return []
  }

  submit(
    scope: string,
    input: {
      buffered?: boolean | undefined
      request_id: string
      prompt: string
      images?: string[]
      hand?: string
      instruction_revision?: number
      metadata: unknown
    },
  ): Contracts.Submitted | 'fallback' {
    if (scope !== this.scope) return 'fallback'
    if (typeof input.prompt !== 'string') return 'fallback'
    if (Array.isArray(input.images) && input.images.length > 0) return 'fallback'
    if (input.instruction_revision !== undefined) return 'fallback'
    if (this.ensureLoaded() === 'fallback') return 'fallback'
    if (this.hasSeenPrompt(input.request_id)) {
      const existing =
        this.lastCompletedId === input.request_id && this.lastCompletedView
          ? this.lastCompletedView
          : {
        report: { request_id: input.request_id, status: 'completed' },
        first_seq: this.seq,
        last_seq: this.seq,
        cancel_requested: false,
        metadata: input.metadata ?? {},
      }
      return { submitted: 'existing', turn: existing }
    }
    if (this.queued) return 'fallback'
    const firstSeq = this.seq + 1
    this.queued = {
      request_id: input.request_id,
      prompt: input.prompt,
      metadata: input.metadata ?? {},
      first_seq: firstSeq,
    }
    return {
      submitted: 'accepted',
      turn: {
        report: { request_id: input.request_id, status: 'pending' },
        first_seq: firstSeq,
        last_seq: null,
        cancel_requested: false,
        metadata: input.metadata ?? {},
      },
    }
  }

  async drive(requestId?: string): Promise<Contracts.Driven | 'fallback'> {
    if (!this.queued || (requestId !== undefined && this.queued.request_id !== requestId))
      return 'fallback'
    if (this.ensureLoaded() === 'fallback') return 'fallback'

    const turn = this.queued
    const userMsg = JSON.stringify({
      role: 'user',
      content: [{ type: 'text', text: turn.prompt }],
    })
    const turnChunks: Uint8Array[] = [encoder.encode(userMsg)]

    const sealRounds: Array<{
      call: number
      envelope_json: string
      blocks: Array<
        | { type: 'text'; text: string }
        | { type: 'tool_use'; id: string; tool: number; input_json: string }
        | { type: 'thinking'; text: string; signature: string }
        | { type: 'redacted'; data: string }
      >
      results: Array<{ block: number; ok: boolean; output_json: string }>
    }> = []

    let callCursor = this.callNext
    let totalIn = 0
    let totalOut = 0
    let finalText = ''
    const controller = new AbortController()

    for (let roundIdx = 0; roundIdx < 16; roundIdx++) {
      const bodyBytes = this.buildRequestBytes(turnChunks)
      const dispatch = this.options.dispatch as (
        req: unknown,
        signal: AbortSignal,
      ) => Promise<Response>
      const response = await dispatch(
        {
          provider: 'claude',
          endpoint: String(this.init.endpoint),
          method: 'POST',
          headers: this.headers,
          body: bodyBytes,
          length: bodyBytes.byteLength,
          origin: null,
          subagent: null,
        },
        controller.signal,
      )
      if (!response.ok) return 'fallback'
      const sse = await parseClaudeSse(response)
      if (sse.error) return 'fallback'
      if (sse.stopReason !== 'tool_use' && sse.stopReason !== 'end_turn') {
        return 'fallback'
      }
      totalIn += sse.usage.input_tokens
      totalOut += sse.usage.output_tokens
      if (sse.usage.input_tokens > this.compactThreshold) {
        return 'fallback'
      }

      const callId = callCursor++
      const envelopeJson = JSON.stringify({
        id: sse.id,
        role: 'assistant',
        model: sse.model || String(this.init.model),
        stop_reason: sse.stopReason,
        container: null,
        usage: sse.usage,
      })

      const apiAssistantBlocks: unknown[] = []
      const sealBlocks: (typeof sealRounds)[number]['blocks'] = []
      const toolCalls: Array<{ blockIndex: number; id: string; name: string; input: unknown }> = []

      for (let i = 0; i < sse.blocks.length; i++) {
        const b = sse.blocks[i]!
        if (b.type === 'text') {
          finalText = b.text
          apiAssistantBlocks.push({ type: 'text', text: b.text })
          sealBlocks.push({ type: 'text', text: b.text })
        } else if (b.type === 'tool_use') {
          const spec = this.toolSpecs.get(b.name)
          if (!spec || spec.effect !== 'none') {
            // Side-effect / external tools MUST use full Rust pre-tool durability!
            return 'fallback'
          }
          const toolIdx = this.toolNames.indexOf(b.name)
          if (toolIdx < 0) return 'fallback'
          let parsedInput: unknown
          try {
            parsedInput = JSON.parse(b.inputJson)
          } catch {
            return 'fallback'
          }
          apiAssistantBlocks.push({ type: 'tool_use', id: b.id, name: b.name, input: parsedInput })
          sealBlocks.push({ type: 'tool_use', id: b.id, tool: toolIdx, input_json: b.inputJson })
          toolCalls.push({ blockIndex: i + 1, id: b.id, name: b.name, input: parsedInput })
        } else if (b.type === 'thinking') {
          apiAssistantBlocks.push({
            type: 'thinking',
            thinking: b.thinking,
            signature: b.signature,
          })
          sealBlocks.push({ type: 'thinking', text: b.thinking, signature: b.signature })
        } else if (b.type === 'redacted_thinking') {
          apiAssistantBlocks.push({ type: 'redacted_thinking', data: b.data })
          sealBlocks.push({ type: 'redacted', data: b.data })
        }
      }

      const assistantMsg = JSON.stringify({ role: 'assistant', content: apiAssistantBlocks })
      turnChunks.push(encoder.encode(assistantMsg))

      if (sse.stopReason === 'end_turn' || toolCalls.length === 0) {
        sealRounds.push({
          call: callId,
          envelope_json: envelopeJson,
          blocks: sealBlocks,
          results: [],
        })
        break
      }

      if (!this.options.tools) return 'fallback'
      const results = await Promise.all(
        toolCalls.map(async (tc) => {
          const toolsHost = this.options.tools as {
            call: (n: string, i: unknown, s: AbortSignal, c: unknown) => Promise<unknown>
          }
          const raw = await toolsHost.call(tc.name, tc.input, controller.signal, {
            request_id: turn.request_id,
            scope: this.scope,
            tool_call_id: tc.id,
          })
          const textOut = typeof raw === 'string' ? raw : JSON.stringify(raw ?? null)
          return { tc, textOut }
        }),
      )

      const toolResultBlocks: unknown[] = []
      const sealResults: Array<{ block: number; ok: boolean; output_json: string }> = []
      for (const { tc, textOut } of results) {
        toolResultBlocks.push({
          type: 'tool_result',
          tool_use_id: tc.id,
          content: textOut,
        })
        sealResults.push({
          block: tc.blockIndex,
          ok: true,
          output_json: JSON.stringify({
            output: textOut,
            success: true,
            structured_result: null,
            metadata: null,
            process_trace: null,
          }),
        })
      }
      sealRounds.push({
        call: callId,
        envelope_json: envelopeJson,
        blocks: sealBlocks,
        results: sealResults,
      })
      const userToolMsg = JSON.stringify({ role: 'user', content: toolResultBlocks })
      turnChunks.push(encoder.encode(userToolMsg))
    }

    const nextSeq = this.seq + 1
    if (this.persistent) {
      const needTemplate = !this.templateStored
      const needMeta = !this.schemaReady
      const nowMs = Date.now()
      const metaJson = needMeta
        ? JSON.stringify({
            preview: turn.prompt.slice(0, 200),
            attributes: { family: 'claude', model: String(this.init.model), origin: 'root' },
            updated_at_ms: nowMs,
            value: JSON.stringify({
              session_id: this.sessionId,
              model: String(this.init.model),
              lineage: {
                root_session_id: this.sessionId,
                parent_session_id: null,
                origin: 'root',
                depth: 0,
              },
              created_at_ms: nowMs,
              updated_at_ms: nowMs,
            }),
          })
        : null
      const sealReq = {
        session_id: this.sessionId,
        request_id: turn.request_id,
        prompt: turn.prompt,
        metadata_json: JSON.stringify(turn.metadata ?? {}),
        tools: this.toolNames,
        template_json: needTemplate ? this.templateJson : null,
        template_digest_hex: needTemplate ? null : this.templateDigestHex,
        meta_json: metaJson,
        emit_tools: !this.toolsEmitted,
        seq: nextSeq,
        turn_ordinal: this.turnOrdinal,
        first_seq: turn.first_seq,
        rounds: sealRounds,
        cost: 0,
      }
      const sealedBytes = this.engine.fast_seal!(this.encodeIntoScratch(JSON.stringify(sealReq)))
      const parts = decodeSealParts(sealedBytes)
      this.sessionKey = parts.sessionKey
      if (needTemplate) {
        this.templateDigestHex = toHex(parts.templateDigest)
      }

      if (this.sql.value_limit !== undefined) {
        const maxBlob = Math.max(
          parts.gateBlob.byteLength,
          parts.templateBlob.byteLength,
          parts.metaBlob.byteLength,
        )
        if (maxBlob + 256 > this.sql.value_limit) {
          return 'fallback'
        }
      }
      if (!this.schemaReady || this.slot === 0) {
        const stmts: [string, ...Contracts.SqlValue[]][] = [...DDL_STMTS]
        stmts.push([SQL_ENROL, this.sessionKey, this.sessionId])
        if (parts.metaKey.byteLength > 0) {
          stmts.push([SQL_PUT_RECORD, toAb(parts.metaKey), toAb(parts.metaBlob)])
        }
        if (parts.templateBlob.byteLength > 0) {
          stmts.push([SQL_PUT_TEMPLATE, toAb(parts.templateDigest), toAb(parts.templateBlob)])
        }
        stmts.push([SQL_FIRST_GATE, this.sessionKey, String(nextSeq), toAb(parts.gateBlob)])
        const res = await this.sql.transaction('log', 'mws_gate', stmts, 'write')
        const lastRow = res[res.length - 1]?.[0]?.[0]
        if (lastRow !== undefined && lastRow !== null) {
          this.slot = Number(lastRow)
        }
        this.schemaReady = true
        this.templateStored = true
        this.toolsEmitted = true
      } else {
        const gateId = BigInt(this.slot) * 4294967296n + BigInt(nextSeq)
        const stmts: [string, ...Contracts.SqlValue[]][] = []
        if (parts.templateBlob.byteLength > 0) {
          stmts.push([SQL_PUT_TEMPLATE, toAb(parts.templateDigest), toAb(parts.templateBlob)])
        }
        stmts.push([SQL_SOLE_GATE, gateId.toString(), toAb(parts.gateBlob)])
        await this.sql.transaction('log', 'mws_gate', stmts, 'write')
        this.templateStored = true
        this.toolsEmitted = true
      }
    }

    for (let i = 0; i < turnChunks.length; i++) this.appendWireBytes(turnChunks[i]!, true)
    this.seq = nextSeq
    this.turnOrdinal++
    this.callNext = callCursor
    this.rememberSeenPrompt(turn.request_id)
    this.queued = null

    const view: Contracts.TurnView = {
      report: {
        request_id: turn.request_id,
        status: 'completed',
        response: finalText,
        usage: { input_tokens: totalIn, output_tokens: totalOut },
      },
      first_seq: turn.first_seq,
      last_seq: nextSeq,
      cancel_requested: false,
      metadata: turn.metadata,
    }
    this.lastCompletedId = turn.request_id
    this.lastCompletedView = view
    return { idle: false, request_id: turn.request_id, waiting: false }
  }

  turn(scope: string, requestId: string): Contracts.TurnView | undefined | 'fallback' {
    if (scope !== this.scope) return 'fallback'
    if (this.lastCompletedId === requestId && this.lastCompletedView) return this.lastCompletedView
    return 'fallback'
  }

  takePendingSubmit(): {
    scope: string
    input: {
      buffered?: boolean | undefined
      request_id: string
      prompt: string
      images?: string[]
      hand?: string
      instruction_revision?: number
      metadata: unknown
    }
  } | null {
    if (!this.queued) return null
    const q = this.queued
    this.queued = null
    return {
      scope: this.scope,
      input: {
        request_id: q.request_id,
        prompt: q.prompt,
        metadata: q.metadata as Record<string, unknown>,
      },
    }
  }
}
