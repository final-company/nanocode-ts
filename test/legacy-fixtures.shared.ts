import * as Fs from 'node:fs'

export type Event = { payload: Record<string, unknown>; type: string }

export type Host = {
  transaction(kind: 'log', operation: string, statements: [string][], access: 'write'): unknown
}

type Fixtures = {
  build: { fingerprint: string; nanocode_wasm: string }
  events: Record<string, Event[]>
  sessions: Record<string, { session_id: string; statements: number[] }>
  statements: string[]
}

const fixtures = JSON.parse(
  Fs.readFileSync(new URL('./legacy-fixtures.json', import.meta.url), 'utf8'),
) as Fixtures

export function events(name: string): Event[] {
  const found = fixtures.events[name]
  if (!found) throw new Error('no legacy event fixture ' + name)
  return found
}

export function load(host: Host, name: string): void {
  host.transaction(
    'log',
    'legacy_fixture',
    session(name).statements.map((statement) => [statement]),
    'write',
  )
}

export function session(name: string): { session_id: string; statements: string[] } {
  const found = fixtures.sessions[name]
  if (!found) throw new Error('no legacy session fixture ' + name)
  return {
    session_id: found.session_id,
    statements: found.statements.map((index) => fixtures.statements[index]!),
  }
}
