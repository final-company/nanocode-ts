import assert from 'node:assert/strict'
import { test } from 'node:test'
import type * as Lease from '../src/cloudflare/internal/Lease.ts'
import * as RemoteSql from '../src/cloudflare/internal/RemoteSql.ts'

const bytes = (...values: number[]) => Uint8Array.from(values).buffer

function host(readAhead: Lease.ReadAhead[]) {
  const sent: Lease.read.Request[] = []
  const sql = RemoteSql.readOnly(
    {
      async sqlRead(request) {
        sent.push(request)
        return { kind: 'rows', rows: [[['remote']]] }
      },
    },
    { readAhead, valueLimit: 1024 },
  )
  return { sent, sql }
}

test('a read-only host answers a read it read ahead once, then over sqlRead', async () => {
  const { sent, sql } = host([
    { kind: 'log', rows: [[['ahead']]], shared: false, statements: [['SELECT ?1', 'a']] },
  ])
  assert.deepEqual(await sql.transaction('log', 'format', [['SELECT ?1', 'a']], 'read'), [
    [['ahead']],
  ])
  assert.equal(sent.length, 0)
  assert.deepEqual(await sql.transaction('log', 'format', [['SELECT ?1', 'a']], 'read'), [
    [['remote']],
  ])
  assert.equal(sent.length, 1)
})

test('a shared read-ahead answer serves every identical read, matched by bytes', async () => {
  const { sent, sql } = host([
    { kind: 'log', rows: [[['body']]], shared: true, statements: [['SELECT ?1', bytes(1, 2)]] },
  ])
  for (let i = 0; i < 3; i++)
    assert.deepEqual(await sql.transaction('log', 'mws_template', [['SELECT ?1', bytes(1, 2)]]), [
      [['body']],
    ])
  assert.equal(sent.length, 0)
  await sql.transaction('log', 'mws_template', [['SELECT ?1', bytes(1, 3)]])
  assert.equal(sent.length, 1)
})

test('a read that differs from the read ahead in kind, text or parameter types goes over sqlRead', async () => {
  const { sent, sql } = host([
    { kind: 'log', rows: [[['ahead']]], shared: true, statements: [['SELECT ?1', '1']] },
  ])
  await sql.transaction('store', 'x', [['SELECT ?1', '1']], 'read')
  await sql.transaction('log', 'x', [['SELECT ?1 ', '1']], 'read')
  await sql.transaction('log', 'x', [['SELECT ?1', 1]], 'read')
  await sql.transaction('log', 'x', [['SELECT ?1', '1'], ['SELECT 2']], 'read')
  assert.equal(sent.length, 4)
  await assert.rejects(sql.transaction('log', 'x', [['SELECT ?1', '1']], 'write'))
})
