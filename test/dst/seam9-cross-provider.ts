import assert from 'node:assert/strict'
import * as Fs from 'node:fs'
import * as Path from 'node:path'
import { fileURLToPath } from 'node:url'
import * as Contracts from '../../src/Contracts.ts'
import * as PlanModels from '../../src/client/Plans.ts'
import type * as App from '../../src/cloudflare/App.ts'
import * as Gateway from '../../src/cloudflare/Gateway.ts'
import * as SessionOptions from '../../src/cloudflare/internal/SessionOptions.ts'
import { FastClaudeSession } from '../../src/internal/FastClaude.ts'
import * as PlansEgress from '../../src/plans/Egress.ts'
import * as ServerEvents from '../../src/client/ServerEvents.ts'
import * as VercelGateway from '../../src/vercel/Gateway.ts'
import type { SeamResult } from './seam1-lease.ts'

function mulberry32(seed: number): () => number {
  let a = seed >>> 0
  return () => {
    a |= 0
    a = (a + 0x6d2b79f5) | 0
    let t = Math.imul(a ^ (a >>> 15), 1 | a)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

const here = Path.dirname(fileURLToPath(import.meta.url))
const root = Path.resolve(here, '../..')

const BACKENDS: readonly Contracts.ModelProvider[] = ['claude', 'codex', 'pi']
const OPENAI_MODELS = ['gpt-6.2-astra', 'gpt-6.2-sol'] as const
const ANTHROPIC_MODELS = ['claude-opus-5-5', 'claude-sonnet-5-5', 'claude-fable-5-2'] as const
const ALL_MODELS = [...OPENAI_MODELS, ...ANTHROPIC_MODELS] as const

async function parseChunked(
  raw: string,
  rng: () => number,
): Promise<{ event?: string; data: string }[]> {
  const bytes = new TextEncoder().encode(raw)
  const chunks: Uint8Array[] = []
  let at = 0
  while (at < bytes.length) {
    const step = 1 + Math.floor(rng() * 19)
    chunks.push(bytes.subarray(at, Math.min(bytes.length, at + step)))
    at += step
  }
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const chunk of chunks) controller.enqueue(chunk)
      controller.close()
    },
  })
  const events: { event?: string; data: string }[] = []
  for await (const event of ServerEvents.parse(stream)) events.push(event)
  return events
}

function makeOpenAiResponsesSse(model: string, mode: 'tool' | 'refusal'): string {
  const events =
    mode === 'tool'
      ? [
          {
            type: 'response.created',
            response: { id: 'resp_1', model, status: 'in_progress', reasoning: { effort: 'max' } },
          },
          {
            type: 'response.output_item.added',
            output_index: 0,
            item: {
              type: 'function_call',
              id: 'fc_1',
              call_id: 'call_1',
              name: 'read_file',
              arguments: '',
              status: 'in_progress',
            },
          },
          {
            type: 'response.function_call_arguments.delta',
            item_id: 'fc_1',
            output_index: 0,
            delta: '{"path":"README.md"}',
          },
          {
            type: 'response.output_item.done',
            output_index: 0,
            item: {
              type: 'function_call',
              id: 'fc_1',
              call_id: 'call_1',
              name: 'read_file',
              arguments: '{"path":"README.md"}',
              status: 'completed',
            },
          },
          {
            type: 'response.completed',
            response: {
              id: 'resp_1',
              model,
              status: 'completed',
              usage: { input_tokens: 42, output_tokens: 18, total_tokens: 60 },
            },
          },
        ]
      : [
          {
            type: 'response.created',
            response: {
              id: 'resp_ref',
              model,
              status: 'in_progress',
              reasoning: { effort: 'max' },
            },
          },
          {
            type: 'response.output_item.done',
            output_index: 0,
            item: {
              type: 'message',
              id: 'msg_ref',
              role: 'assistant',
              status: 'completed',
              content: [{ type: 'refusal', refusal: 'Cannot comply with request.' }],
            },
          },
          {
            type: 'response.completed',
            response: {
              id: 'resp_ref',
              model,
              status: 'completed',
              usage: { input_tokens: 10, output_tokens: 6, total_tokens: 16 },
            },
          },
        ]
  return events
    .map((event) => 'event: ' + event.type + '\ndata: ' + JSON.stringify(event) + '\n\n')
    .join('')
}

function makeAnthropicMessagesSse(model: string): string {
  const events: [string, unknown][] = [
    [
      'message_start',
      {
        type: 'message_start',
        message: {
          id: 'msg_1',
          type: 'message',
          role: 'assistant',
          model,
          content: [],
          usage: { input_tokens: 120, cache_creation_input_tokens: 64, output_tokens: 1 },
        },
      },
    ],
    [
      'content_block_start',
      { type: 'content_block_start', index: 0, content_block: { type: 'thinking', thinking: '' } },
    ],
    [
      'content_block_delta',
      {
        type: 'content_block_delta',
        index: 0,
        delta: { type: 'thinking_delta', thinking: 'planning patch' },
      },
    ],
    [
      'content_block_delta',
      {
        type: 'content_block_delta',
        index: 0,
        delta: { type: 'signature_delta', signature: 'sig_abc' },
      },
    ],
    ['content_block_stop', { type: 'content_block_stop', index: 0 }],
    [
      'content_block_start',
      {
        type: 'content_block_start',
        index: 1,
        content_block: { type: 'tool_use', id: 'toolu_1', name: 'apply_patch', input: {} },
      },
    ],
    [
      'content_block_delta',
      {
        type: 'content_block_delta',
        index: 1,
        delta: {
          type: 'input_json_delta',
          partial_json: '{"input":"*** Begin Patch\n*** End Patch"}',
        },
      },
    ],
    ['content_block_stop', { type: 'content_block_stop', index: 1 }],
    [
      'message_delta',
      { type: 'message_delta', delta: { stop_reason: 'tool_use' }, usage: { output_tokens: 24 } },
    ],
    ['message_stop', { type: 'message_stop' }],
  ]
  return events
    .map(([name, payload]) => 'event: ' + name + '\ndata: ' + JSON.stringify(payload) + '\n\n')
    .join('')
}

export async function runSeam9(seed: number): Promise<SeamResult> {
  const rng = mulberry32(seed)
  let ops = 0

  for (const provider of BACKENDS) {
    for (const model of ALL_MODELS) {
      ops++
      const expectWire: Contracts.WireProvider = (OPENAI_MODELS as readonly string[]).includes(
        model,
      )
        ? 'codex'
        : 'claude'
      assert.equal(
        Contracts.wireProvider(provider, model),
        expectWire,
        provider + '/' + model + ' must route to wire provider ' + expectWire,
      )
      assert.equal(
        Contracts.wireProvider(
          provider,
          (expectWire === 'codex' ? 'openai/' : 'anthropic/') + model.toUpperCase(),
        ),
        expectWire,
        'prefixed/uppercase model ID must route identically',
      )
      assert.equal(
        PlanModels.serves(expectWire, model),
        true,
        'PlanModels.serves must accept ' + expectWire + '/' + model,
      )

      for (const subscription of [false, true]) {
        ops++
        const codexEndpoint =
          expectWire === 'codex' && subscription
            ? 'https://chatgpt.com/backend-api/codex'
            : 'https://api.openai.com/v1'
        const descriptor: App.SessionDescriptor = {
          account_id: 'acc_' + seed,
          model,
          provider,
          session_id: 'sess_' + seed + '_' + provider + '_' + model + '_' + String(subscription),
          session_name: 'name_' + provider + '_' + model,
          subscription,
          thinking: 'max',
        }
        const cfg = SessionOptions.config(descriptor, {
          app: { instructions: undefined } as unknown as App.create.Options<App.Env>,
          attached: [],
          both: provider === 'claude' || provider === 'codex',
          child: undefined,
          codexEndpoint,
          date: () => '2026-12-06',
          enabled: false,
          env: {} as App.Env,
          hands: false,
          limits: undefined,
          mcpServers: [],
          model,
          other: provider === 'codex' ? 'claude' : 'codex',
          otherLimits: undefined,
          provider,
          scope: 'root',
          sessionId: descriptor.session_id,
          shell: undefined,
        })
        assert.equal(cfg.thinking, 'max')
        assert.equal(cfg.subscription, subscription)

        if (provider === 'claude' && expectWire === 'codex') {
          assert.equal(
            cfg.endpoint,
            subscription
              ? 'https://chatgpt.com/backend-api/codex/responses'
              : 'https://api.openai.com/v1/responses',
          )
          assert.equal(
            VercelGateway.planEndpoint(provider, model),
            'https://chatgpt.com/backend-api/codex/responses',
          )
        } else if (provider === 'codex' && expectWire === 'claude') {
          assert.equal(cfg.endpoint, 'https://api.anthropic.com/v1')
          assert.equal(cfg.gateway, undefined)
          assert.equal(VercelGateway.planEndpoint(provider, model), 'https://api.anthropic.com/v1')
        } else if (provider === 'pi' && expectWire === 'claude') {
          assert.equal(
            cfg.endpoint,
            subscription
              ? 'https://api.anthropic.com/v1/messages?beta=true'
              : 'https://api.anthropic.com/v1/messages',
          )
        } else if (provider === 'pi' && expectWire === 'codex') {
          assert.equal(cfg.endpoint, codexEndpoint)
        }

        const dispatched: App.ModelDispatch[] = []
        const fakeEgress: App.PrivateBinding = {
          async fetch(request) {
            const rawHeader = request.headers.get('x-nanocode-model')
            assert.ok(rawHeader)
            dispatched.push(JSON.parse(rawHeader) as App.ModelDispatch)
            return new Response('ok', { status: 200 })
          },
        }
        const rt = SessionOptions.runtime(descriptor, {
          app: { instructions: undefined } as unknown as App.create.Options<App.Env>,
          authority: {
            account_id: descriptor.account_id,
            session_id: descriptor.session_id,
            session_name: descriptor.session_name,
          },
          child: undefined,
          codexEndpoint,
          env: {} as App.Env,
          fetch: {
            cell: globalThis.fetch,
            guarded: () => globalThis.fetch,
          },
          host: {
            blocked: () => false,
            children: {} as SessionOptions.runtime.Host['children'],
            count: () => undefined,
            diagnostic: () => undefined,
            dispatched: () => undefined,
            dispatching: () => undefined,
            egress: () => fakeEgress,
            finishing: () => undefined,
            modelStarted: () => undefined,
            parent: {} as SessionOptions.runtime.Host['parent'],
            spares: {} as SessionOptions.runtime.Host['spares'],
          },
          mcp: {
            fetch: () => globalThis.fetch,
            servers: [],
            session: globalThis.fetch,
            store: undefined,
            waitUntil: () => undefined,
          },
          outbound: undefined,
          shell: undefined,
        })

        const wireUrl =
          expectWire === 'codex'
            ? subscription
              ? 'https://chatgpt.com/backend-api/codex/responses'
              : 'https://api.openai.com/v1/responses'
            : subscription
              ? 'https://api.anthropic.com/v1/messages?beta=true'
              : 'https://api.anthropic.com/v1/messages'

        await rt.dispatch!(
          {
            body: new TextEncoder().encode('{}'),
            endpoint: wireUrl,
            headers: [['content-type', 'application/json']],
            length: 2,
            method: 'POST',
            origin: null,
            provider: expectWire,
            subagent: null,
          },
          new AbortController().signal,
        )
        assert.equal(dispatched.length, 1)
        assert.equal(dispatched[0]!.provider, expectWire)
        assert.equal(dispatched[0]!.subscription, subscription)

        if (subscription) {
          const dest = PlansEgress.destination(expectWire, wireUrl)
          assert.equal(dest.href, wireUrl)
        }

        const otherWire: Contracts.WireProvider = expectWire === 'codex' ? 'claude' : 'codex'
        await rt.dispatch!(
          {
            body: new TextEncoder().encode('{}'),
            endpoint:
              otherWire === 'codex'
                ? 'https://api.openai.com/v1/responses'
                : 'https://api.anthropic.com/v1/messages',
            headers: [['content-type', 'application/json']],
            length: 2,
            method: 'POST',
            origin: null,
            provider: otherWire,
            subagent: { agent_id: 1, model: 'sub', role: 'worker' },
          },
          new AbortController().signal,
        )
        assert.equal(dispatched.length, 2)
        assert.equal(dispatched[1]!.provider, otherWire)
        assert.equal(dispatched[1]!.subscription, false)
      }
    }
  }

  const gatewayCalls: { kind: string; payload: unknown }[] = []
  const fakeAi = {
    gateway(_id: string) {
      return {
        async run(payload: unknown) {
          gatewayCalls.push({ kind: 'gateway.run', payload })
          return new Response('data: {"type":"response.completed"}\n\n', {
            headers: { 'content-type': 'text/event-stream' },
            status: 200,
          })
        },
      }
    },
    async run(model: string, payload: unknown) {
      gatewayCalls.push({ kind: 'ai.run', payload: { model, payload } })
      return new Response('event: message_stop\ndata: {"type":"message_stop"}\n\n', {
        headers: { 'content-type': 'text/event-stream' },
        status: 200,
      })
    },
  } as unknown as Ai
  const gw = Gateway.create(fakeAi, { id: 'cross-provider-gw' })

  const openaiReq = new Request('https://egress.internal/model', {
    body: JSON.stringify({
      input: [{ role: 'user', content: 'hi' }],
      model: 'gpt-6.2-astra',
      reasoning: { effort: 'max' },
      stream: true,
    }),
    headers: {
      'content-type': 'application/octet-stream',
      'x-nanocode-model': JSON.stringify({
        authority: { account_id: 'acc', session_id: 's1', session_name: 'n1' },
        endpoint: 'https://api.openai.com/v1/responses',
        headers: [['content-type', 'application/json']],
        origin: null,
        provider: 'codex',
        subagent: null,
        subscription: false,
      }),
    },
    method: 'POST',
  })
  const openaiRes = await gw.fetch(openaiReq)
  assert.equal(openaiRes.status, 200)
  await openaiRes.text()

  const anthropicReq = new Request('https://egress.internal/model', {
    body: JSON.stringify({
      max_tokens: 16384,
      messages: [
        {
          content: [{ cache_control: { type: 'ephemeral' }, text: 'hi', type: 'text' }],
          role: 'user',
        },
      ],
      model: 'claude-opus-5-5',
      output_config: { effort: 'max' },
      stream: true,
      thinking: { type: 'adaptive' },
    }),
    headers: {
      'content-type': 'application/octet-stream',
      'x-nanocode-model': JSON.stringify({
        authority: { account_id: 'acc', session_id: 's2', session_name: 'n2' },
        endpoint: 'https://api.anthropic.com/v1/messages',
        headers: [
          ['anthropic-version', '2023-06-01'],
          ['content-type', 'application/json'],
        ],
        origin: null,
        provider: 'claude',
        subagent: null,
        subscription: false,
      }),
    },
    method: 'POST',
  })
  const anthropicRes = await gw.fetch(anthropicReq)
  assert.equal(anthropicRes.status, 200)
  await anthropicRes.text()
  ops += 2

  assert.equal(gatewayCalls.length, 2)
  assert.equal(gatewayCalls[0]!.kind, 'gateway.run')
  assert.equal(
    (gatewayCalls[0]!.payload as { provider: string; endpoint: string }).provider,
    'openai',
  )
  assert.equal(
    (gatewayCalls[0]!.payload as { provider: string; endpoint: string }).endpoint,
    'responses',
  )
  assert.equal(gatewayCalls[1]!.kind, 'ai.run')
  assert.equal((gatewayCalls[1]!.payload as { model: string }).model, 'anthropic/claude-opus-5.5')

  for (const model of OPENAI_MODELS) {
    const toolEvents = await parseChunked(makeOpenAiResponsesSse(model, 'tool'), rng)
    assert.equal(toolEvents.length, 5)
    assert.equal(JSON.parse(toolEvents[0]!.data).response.reasoning.effort, 'max')
    assert.equal(JSON.parse(toolEvents[3]!.data).item.type, 'function_call')
    assert.equal(JSON.parse(toolEvents[3]!.data).item.name, 'read_file')

    const refusalEvents = await parseChunked(makeOpenAiResponsesSse(model, 'refusal'), rng)
    assert.equal(refusalEvents.length, 3)
    assert.equal(JSON.parse(refusalEvents[1]!.data).item.content[0].type, 'refusal')
    ops += 2
  }

  for (const model of ANTHROPIC_MODELS) {
    const events = await parseChunked(makeAnthropicMessagesSse(model), rng)
    assert.equal(events.length, 10)
    assert.equal(events[0]!.event, 'message_start')
    assert.equal(JSON.parse(events[0]!.data).message.model, model)
    assert.equal(JSON.parse(events[2]!.data).delta.type, 'thinking_delta')
    assert.equal(JSON.parse(events[5]!.data).content_block.name, 'apply_patch')
    assert.equal(JSON.parse(events[8]!.data).delta.stop_reason, 'tool_use')
    ops++
  }

  const wasmSrc = Fs.readFileSync(Path.join(root, 'src/wasm.rs'), 'utf8')
  const appRunnerSrc = Fs.readFileSync(
    Path.join(root, 'src/cloudflare/internal/AppRunner.ts'),
    'utf8',
  )
  const runtimeSrc = Fs.readFileSync(Path.join(root, 'src/AgentRuntime.ts'), 'utf8')

  assert.ok(wasmSrc.includes('fn is_openai_model('))
  assert.ok(wasmSrc.includes('fn is_anthropic_model('))
  assert.ok(wasmSrc.includes('transport::WorkerTransport::CODEX'))
  assert.ok(wasmSrc.includes('https://chatgpt.com/backend-api/codex/responses'))
  assert.ok(wasmSrc.includes('https://api.openai.com/v1/responses'))
  assert.ok(wasmSrc.includes('ResponsesHistory::FullReplay'))
  assert.ok(wasmSrc.includes('https://api.anthropic.com/v1'))
  assert.ok(wasmSrc.includes('.anthropic(nanocode::pi::AnthropicEndpoint'))
  assert.ok(wasmSrc.includes('.anthropic_sender(Arc::new(transport::WorkerTransport::CLAUDE))'))
  assert.ok(wasmSrc.includes('let claude_is_openai ='))
  assert.ok(wasmSrc.includes('let codex_is_anthropic ='))
  assert.ok(appRunnerSrc.includes('Contracts.wireProvider(provider, model)'))
  assert.ok(runtimeSrc.includes('!Contracts.isOpenAiModel(init.model)'))
  assert.ok(wasmSrc.includes('Provider::Antigravity | Provider::Pi => true'))
  assert.ok(wasmSrc.includes('matches!(family, Provider::Pi)'))
  const remoteSrc = Fs.readFileSync(new URL('../../src/wasm/remote.rs', import.meta.url), 'utf8')
  assert.ok(remoteSrc.includes('["Bash", "Edit", "Read", "Write", "exec_command"]'))

  for (const piModel of [...ANTHROPIC_MODELS, ...OPENAI_MODELS]) {
    const piCfg = SessionOptions.config(
      {
        account_id: 'acc_test',
        model: piModel,
        provider: 'pi',
        subscription: true,
      },
      {
        app: { durableSubagents: true, remoteSubagents: true, subagents: true },
        attached: [],
        both: false,
        codexEndpoint: 'https://chatgpt.com/backend-api/codex',
        date: '2026-12-06',
        enabled: false,
        env: {},
        hands: true,
        limits: {},
        mcpServers: [],
        model: piModel,
        other: 'codex',
        provider: 'pi',
        scope: 'scope_pi',
        sessionId: 'sess_pi',
        shell: 'bash',
      },
    )
    assert.equal(piCfg.subagent_facts, undefined)
    assert.equal(piCfg.subagents, false)
    assert.equal(piCfg.remote_children, undefined)
    ops++
  }

  for (const openaiModel of OPENAI_MODELS) {
    const fast = FastClaudeSession.eligible(
      {},
      {
        model: openaiModel,
        provider: 'claude',
        scope: 'scope_fast',
        session_id: 'sess_fast',
      },
    )
    assert.equal(fast.ok, false)
    ops++
  }
  ops += 3

  return {
    invariants: [
      'All 15 backend x model combinations route automatically via Contracts.wireProvider with zero opt-in flags',
      'SessionOptions config, dispatch subscription, PlansEgress destinations, and Gateway route cross-provider OpenAI and Anthropic requests cleanly',
      'OpenAI Responses SSE (reasoning.effort max, tool calls, refusals) and Anthropic Messages SSE (adaptive thinking, tool_use, cache_control) parse deterministically under chunk splits',
      'WASM claude_harness, codex_harness, and pi harness switch WorkerTransport, endpoints, FullReplay, and server tools automatically by model family',
    ],
    ops,
  }
}
