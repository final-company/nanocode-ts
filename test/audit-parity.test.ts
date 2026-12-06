import assert from 'node:assert/strict'
import * as Fs from 'node:fs'
import * as Path from 'node:path'
import { test } from 'node:test'
import * as SessionOptions from '../src/cloudflare/internal/SessionOptions.ts'

const baseConfig = (overrides: Record<string, unknown>) =>
  SessionOptions.config(
    {
      account_id: 'acct-1',
      provider: 'pi',
      recorded: true,
      session_id: 'sess-1',
      session_name: 'name-1',
      subscription: false,
      ...overrides,
    } as never,
    {
      app: {} as never,
      attached: [],
      both: false,
      child: undefined,
      codexEndpoint: 'https://api.openai.com/v1',
      date: () => '2026-12-06',
      enabled: false,
      env: {} as never,
      hands: false,
      limits: undefined,
      mcpServers: [],
      model: (overrides['model'] as string | undefined) ?? undefined,
      other: 'codex',
      otherLimits: undefined,
      provider: (overrides['provider'] as 'pi' | 'claude' | 'codex' | 'antigravity') ?? 'pi',
      scope: 'scope-1',
      sessionId: 'sess-1',
      shell: undefined,
    },
  )

test('SessionOptions forwards max_output_tokens for pi and routes mythos/claude vs codex models', () => {
  const claudePi = baseConfig({
    provider: 'pi',
    model: 'mythos-5-2',
    max_output_tokens: 16384,
    subscription: true,
  })
  assert.equal(claudePi.max_tokens, 16384)
  assert.equal(claudePi.endpoint, 'https://api.anthropic.com/v1/messages?beta=true')

  const openaiPi = baseConfig({
    provider: 'pi',
    model: 'gpt-6.2-astra',
    max_output_tokens: 24576,
    subscription: false,
  })
  assert.equal(openaiPi.max_tokens, 24576)
  assert.equal(openaiPi.endpoint, 'https://api.openai.com/v1')
})

test('AppRunner, Vercel Harness, and workspace shell preserve web_search, codex max_tokens, and truncation markers', () => {
  const root = Path.resolve(import.meta.dirname, '..')
  const appRunner = Fs.readFileSync(Path.join(root, 'src/cloudflare/internal/AppRunner.ts'), 'utf8')
  const vercelHarness = Fs.readFileSync(Path.join(root, 'src/vercel/Harness.ts'), 'utf8')
  const workspaceRs = Fs.readFileSync(Path.join(root, 'src/wasm/workspace.rs'), 'utf8')

  assert.match(appRunner, /root\.web_search === false \? \{ web_search: false \} : \{\}/)
  assert.match(appRunner, /root\.max_output_tokens === undefined/)
  assert.match(vercelHarness, /codex_options: \{ max_output_tokens: session\.max_tokens \}/)
  assert.match(vercelHarness, /session\.web_search === false \? \{ web_search: false \} : \{\}/)
  assert.match(workspaceRs, /\[output truncated by workspace shell\]/)
})
