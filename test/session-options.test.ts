import assert from 'node:assert/strict'
import test from 'node:test'
import * as SessionOptions from '../src/cloudflare/internal/SessionOptions.ts'

test('SessionOptions.config forwards headless and thinking=max for Claude eval sessions', () => {
  assert.ok(SessionOptions.finishLevers.includes('headless'))

  const fromLimits = SessionOptions.config(
    {
      session_name: 'eval-limits',
      provider: 'claude',
      model: 'claude-opus-5-5',
      subscription: false,
      thinking: 'max',
      finish_check: true,
    },
    {
      app: {},
      both: false,
      codexEndpoint: 'https://api.openai.com/v1/responses',
      date: () => '2026-12-06',
      enabled: false,
      env: {} as never,
      hands: false,
      limits: { headless: true },
      mcpServers: [],
      model: 'claude-opus-5-5',
      provider: 'claude',
      scope: 'eval',
      sessionId: 'sess-limits',
    },
  )
  assert.equal(fromLimits.headless, true)
  assert.equal(fromLimits.thinking, 'max')
  assert.equal(fromLimits.finish_check, true)

  const fromDescriptor = SessionOptions.config(
    {
      session_name: 'eval-descriptor',
      provider: 'claude',
      model: 'claude-sonnet-5-5',
      subscription: true,
      thinking: 'max',
      headless: true,
    },
    {
      app: {},
      both: false,
      codexEndpoint: 'https://api.openai.com/v1/responses',
      date: () => '2026-12-06',
      enabled: false,
      env: {} as never,
      hands: false,
      limits: {},
      mcpServers: [],
      model: 'claude-sonnet-5-5',
      provider: 'claude',
      scope: 'eval',
      sessionId: 'sess-descriptor',
    },
  )
  assert.equal(fromDescriptor.headless, true)
  assert.equal(fromDescriptor.thinking, 'max')
})
