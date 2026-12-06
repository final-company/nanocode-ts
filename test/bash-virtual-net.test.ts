import assert from 'node:assert/strict'
import * as ChildProcess from 'node:child_process'
import * as Fs from 'node:fs/promises'
import * as Os from 'node:os'
import * as Path from 'node:path'
import { describe, test } from 'node:test'
import { Bash, MemoryFileSystem, Sqlite } from '../src/bash/index.ts'
import * as VirtualNet from '../src/bash/VirtualNet.ts'

async function runBash(bash: Bash.Bash, script: string): Promise<string> {
  const result = await bash.exec(script)
  assert.equal(result.stderr, '', script)
  assert.equal(result.exitCode, 0, script)
  return result.stdout
}

describe('VirtualNet', () => {
  test('loopback normalization across localhost, 127.0.0.1, 0.0.0.0, and [::1]', async () => {
    const net = VirtualNet.create()
    net.listen({
      handler: (req) => ({
        body: JSON.stringify({ host: req.host, path: req.path, port: req.port }),
        headers: { 'content-type': 'application/json' },
        status: 200,
      }),
      host: '0.0.0.0',
      port: 8080,
    })

    const vfetch = net.wrapFetch()
    for (const host of ['localhost', '127.0.0.1', '0.0.0.0', '[::1]']) {
      assert.equal(net.canHandle('http://' + host + ':8080/health'), true)
      const res = await vfetch('http://' + host + ':8080/health?ok=1')
      assert.equal(res.status, 200)
      assert.equal(res.statusText, 'OK')
      const data = (await res.json()) as { host: string; path: string; port: number }
      assert.equal(data.path, '/health?ok=1')
      assert.equal(data.port, 8080)
    }

    net.listen({
      handler: () => ({ body: 'ipv6-bound', status: 200 }),
      host: '[::1]',
      port: 9090,
    })
    assert.equal(await (await vfetch('http://localhost:9090/')).text(), 'ipv6-bound')
    assert.equal(await (await vfetch('http://127.0.0.1:9090/')).text(), 'ipv6-bound')

    net.listen({
      handler: () => ({ body: 'default-http', status: 200 }),
      port: 80,
    })
    net.listen({
      handler: () => ({ body: 'default-https', status: 200 }),
      port: 443,
    })
    assert.equal(await (await vfetch('http://localhost/root')).text(), 'default-http')
    assert.equal(await (await vfetch('https://127.0.0.1/secure')).text(), 'default-https')
  })

  test('named Compose service hosts and aliases', async () => {
    const net = VirtualNet.create()
    net.listen({
      handler: (req) => ({ body: 'event-feed:' + req.path, status: 200 }),
      host: 'event-feed',
      port: 8080,
    })
    net.listen({
      handler: (req) => ({ body: 'odoo:' + req.path, status: 200 }),
      host: 'odoo',
      port: 18080,
    })
    net.listen({
      handler: () => ({ body: 'warranty-ok', status: 200 }),
      host: 'warranty-portal',
      port: 8000,
    })
    net.listen({
      handler: (req) => ({ body: 'loopback-api:' + req.path, status: 200 }),
      port: 5000,
    })

    net.registerAlias('api', '127.0.0.1', 5000)
    net.registerAlias('feed-alias', 'event-feed')

    const vfetch = net.wrapFetch()
    assert.equal(await (await vfetch('http://event-feed:8080/items')).text(), 'event-feed:/items')
    assert.equal(await (await vfetch('http://odoo:18080/xmlrpc')).text(), 'odoo:/xmlrpc')
    assert.equal(await (await vfetch('http://warranty-portal:8000/')).text(), 'warranty-ok')
    assert.equal(await (await vfetch('http://api:5000/v1')).text(), 'loopback-api:/v1')
    assert.equal(await (await vfetch('http://api/v2')).text(), 'loopback-api:/v2')
    assert.equal(await (await vfetch('http://feed-alias:8080/live')).text(), 'event-feed:/live')

    assert.equal(net.canHandle('http://localhost:18080/'), false)
    assert.equal(net.canHandle('http://odoo:18080/'), true)
  })

  test('persistent vs transient listeners, unlisten, close, and clearAll', () => {
    const net = VirtualNet.create()
    const transient = net.listen({
      handler: () => ({ body: 'temp', status: 200 }),
      port: 3000,
    })
    net.listen({
      handler: () => ({ body: 'stay', status: 200 }),
      persistent: true,
      port: 3001,
    })
    const ephemeral = net.listen({
      handler: () => ({ body: 'ephemeral', status: 200 }),
      port: 0,
    })

    assert.ok(ephemeral.port > 0)
    assert.equal(net.list().length, 3)

    net.clearTransient()
    assert.deepEqual(net.list(), [{ host: '127.0.0.1', persistent: true, port: 3001 }])
    assert.equal(net.canHandle('http://localhost:3000/'), false)
    assert.equal(net.canHandle('http://localhost:3001/'), true)

    const first = net.listen({
      handler: () => ({ body: 'first', status: 200 }),
      port: 3002,
    })
    net.listen({
      handler: () => ({ body: 'second', status: 200 }),
      port: 3002,
    })
    first.close()
    assert.equal(net.canHandle('http://localhost:3002/'), true)

    transient.close()

    net.unlisten(3002)
    assert.equal(net.canHandle('http://localhost:3002/'), false)

    net.registerAlias('svc', '127.0.0.1', 3001)
    assert.equal(net.canHandle('http://svc/'), true)
    net.clearAll()
    assert.equal(net.list().length, 0)
    assert.equal(net.canHandle('http://localhost:3001/'), false)
    assert.equal(net.canHandle('http://svc/'), false)
  })

  test('ECONNREFUSED on unbound loopback ports and fallthrough for external URLs', async () => {
    const net = VirtualNet.create()
    let fallbackCalls = 0
    const fallback: typeof fetch = async (input) => {
      fallbackCalls++
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
      return new Response('external:' + url, { status: 200 })
    }

    const vfetch = net.wrapFetch(fallback)

    for (const url of [
      'http://localhost:19999/nope',
      'http://127.0.0.1:19999/nope',
      'http://[::1]:19999/nope',
    ]) {
      await assert.rejects(
        () => vfetch(url),
        (err: unknown) => {
          assert.ok(err instanceof Error)
          assert.equal((err as Error & { code?: string }).code, 'ECONNREFUSED')
          assert.match(err.message, /ECONNREFUSED/)
          return true
        },
      )
    }
    assert.equal(fallbackCalls, 0)

    assert.equal(await net.dispatch('https://example.com/api'), undefined)
    const extRes = await vfetch('https://example.com/api')
    assert.equal(extRes.status, 200)
    assert.equal(await extRes.text(), 'external:https://example.com/api')
    assert.equal(fallbackCalls, 1)
  })

  test('Request/URL/string inputs, header formats, JSON/binary/stream bodies, and status codes', async () => {
    const net = VirtualNet.create()
    net.listen({
      handler: (req): VirtualNet.VirtualResponse => {
        if (req.path === '/no-content') {
          return { body: '', headers: { 'x-empty': 'yes' }, status: 204 }
        }
        if (req.path === '/echo-binary') {
          return {
            body: req.body,
            headers: {
              'content-type': 'application/octet-stream',
              'x-method': req.method,
              'x-token': req.headers['x-token'] ?? '',
            },
            status: 201,
            statusText: 'Stored',
          }
        }
        return {
          body: JSON.stringify({
            bodyText: new TextDecoder().decode(req.body),
            headers: req.headers,
            method: req.method,
            path: req.path,
          }),
          headers: { 'content-type': 'application/json', 'x-custom-res': 'ok' },
          status: 200,
        }
      },
      port: 7000,
    })

    const vfetch = net.wrapFetch()

    const jsonRes = await vfetch('http://localhost:7000/json?k=v', {
      body: JSON.stringify({ hello: 'world' }),
      headers: { 'Content-Type': 'application/json', 'X-Trace': 'abc' },
      method: 'POST',
    })
    assert.equal(jsonRes.status, 200)
    assert.equal(jsonRes.headers.get('x-custom-res'), 'ok')
    const jsonPayload = (await jsonRes.json()) as {
      bodyText: string
      headers: Record<string, string>
      method: string
      path: string
    }
    assert.equal(jsonPayload.method, 'POST')
    assert.equal(jsonPayload.path, '/json?k=v')
    assert.equal(jsonPayload.headers['x-trace'], 'abc')
    assert.deepEqual(JSON.parse(jsonPayload.bodyText), { hello: 'world' })

    const bin = new Uint8Array([0x00, 0x01, 0x7f, 0x80, 0xfe, 0xff])
    const binRes = await vfetch(new URL('http://127.0.0.1:7000/echo-binary'), {
      body: bin,
      headers: [['X-Token', 'secret-tuple']],
      method: 'PUT',
    })
    assert.equal(binRes.status, 201)
    assert.equal(binRes.statusText, 'Stored')
    assert.equal(binRes.headers.get('x-method'), 'PUT')
    assert.equal(binRes.headers.get('x-token'), 'secret-tuple')
    assert.deepEqual(new Uint8Array(await binRes.arrayBuffer()), bin)

    const ab = new Uint8Array([10, 20, 30, 40]).buffer
    const abRes = await vfetch('http://localhost:7000/echo-binary', {
      body: ab,
      headers: new Headers({ 'x-token': 'from-headers' }),
      method: 'POST',
    })
    assert.equal(abRes.headers.get('x-token'), 'from-headers')
    assert.deepEqual(new Uint8Array(await abRes.arrayBuffer()), new Uint8Array([10, 20, 30, 40]))

    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode('chunk-1-'))
        controller.enqueue(new TextEncoder().encode('chunk-2'))
        controller.close()
      },
    })
    const reqObj = new Request('http://localhost:7000/stream', {
      body: stream,
      // @ts-expect-error duplex is required by Node fetch for ReadableStream bodies
      duplex: 'half',
      headers: { 'x-from': 'request-obj' },
      method: 'PATCH',
    })
    const streamRes = await vfetch(reqObj)
    const streamJson = (await streamRes.json()) as {
      bodyText: string
      headers: Record<string, string>
      method: string
    }
    assert.equal(streamJson.method, 'PATCH')
    assert.equal(streamJson.headers['x-from'], 'request-obj')
    assert.equal(streamJson.bodyText, 'chunk-1-chunk-2')

    const emptyRes = await vfetch('http://localhost:7000/no-content', { method: 'DELETE' })
    assert.equal(emptyRes.status, 204)
    assert.equal(emptyRes.headers.get('x-empty'), 'yes')
    assert.equal(await emptyRes.text(), '')
  })

  test('createPythonHttpHandler supports base_http, wsgi, and asgi modes', async () => {
    const tmpDir = await Fs.mkdtemp(Path.join(Os.tmpdir(), 'vnet-py-'))
    try {
      const basePath = Path.join(tmpDir, 'base_srv.py')
      const wsgiPath = Path.join(tmpDir, 'wsgi_srv.py')
      const asgiPath = Path.join(tmpDir, 'asgi_srv.py')

      await Fs.writeFile(
        basePath,
        [
          'import http.server, json, os',
          'class MyHandler(http.server.BaseHTTPRequestHandler):',
          '    def log_message(self, format, *args):',
          '        pass',
          '    def do_POST(self):',
          '        length = int(self.headers.get("Content-Length", "0"))',
          '        body = self.rfile.read(length)',
          '        if self.path == "/binary":',
          '            self.send_response(200, "OK")',
          '            self.send_header("Content-Type", "application/octet-stream")',
          '            self.send_header("Content-Length", str(len(body)))',
          '            self.end_headers()',
          '            self.wfile.write(body)',
          '            return',
          '        out = json.dumps({"mode": "base_http", "path": self.path, "body": body.decode("utf-8"), "env": os.environ.get("APP_TAG", "")}).encode("utf-8")',
          '        self.send_response(201, "Created")',
          '        self.send_header("Content-Type", "application/json")',
          '        self.send_header("Content-Length", str(len(out)))',
          '        self.end_headers()',
          '        self.wfile.write(out)',
        ].join('\n'),
      )

      await Fs.writeFile(
        wsgiPath,
        [
          'import json',
          'def app(environ, start_response):',
          '    print("noisy stdout log should not corrupt JSON")',
          '    length = int(environ.get("CONTENT_LENGTH") or 0)',
          '    raw = environ["wsgi.input"].read(length)',
          '    payload = json.dumps({',
          '        "method": environ["REQUEST_METHOD"],',
          '        "path": environ["PATH_INFO"],',
          '        "query": environ["QUERY_STRING"],',
          '        "header": environ.get("HTTP_X_TEST", ""),',
          '        "body": raw.decode("utf-8"),',
          '    }).encode("utf-8")',
          '    start_response("200 OK", [("Content-Type", "application/json"), ("X-WSGI", "1")])',
          '    return [payload]',
        ].join('\n'),
      )

      await Fs.writeFile(
        asgiPath,
        [
          'import json',
          'async def app(scope, receive, send):',
          '    msg = await receive()',
          '    headers = {k.decode("latin-1"): v.decode("latin-1") for k, v in scope["headers"]}',
          '    payload = json.dumps({',
          '        "method": scope["method"],',
          '        "path": scope["path"],',
          '        "query": scope["query_string"].decode("latin-1"),',
          '        "x_asgi_in": headers.get("x-asgi-in", ""),',
          '        "body": msg.get("body", b"").decode("utf-8"),',
          '    }).encode("utf-8")',
          '    await send({"type": "http.response.start", "status": 202, "headers": [(b"content-type", b"application/json"), (b"x-asgi-out", b"yes")]})',
          '    await send({"type": "http.response.body", "body": payload})',
        ].join('\n'),
      )

      const execPython = async (script: string, stdin: Uint8Array) => {
        const res = ChildProcess.spawnSync('python3', ['-c', script], {
          input: stdin,
        })
        return {
          status: res.status ?? 1,
          stderr: new Uint8Array(res.stderr ?? []),
          stdout: new Uint8Array(res.stdout ?? []),
        }
      }

      const net = VirtualNet.create()
      net.listen({
        handler: VirtualNet.createPythonHttpHandler({
          cwd: tmpDir,
          env: { APP_TAG: 'v1' },
          execPython,
          mode: 'base_http',
          modulePath: basePath,
        }),
        port: 8101,
      })
      net.listen({
        handler: VirtualNet.createPythonHttpHandler({
          cwd: tmpDir,
          execPython,
          mode: 'wsgi',
          modulePath: wsgiPath,
        }),
        port: 8102,
      })
      net.listen({
        handler: VirtualNet.createPythonHttpHandler({
          cwd: tmpDir,
          execPython,
          mode: 'asgi',
          modulePath: asgiPath,
        }),
        port: 8103,
      })

      const vfetch = net.wrapFetch()

      const baseRes = await vfetch('http://localhost:8101/submit?x=1&q=a%27b', {
        body: 'hello-base',
        method: 'POST',
      })
      assert.equal(baseRes.status, 201)
      assert.deepEqual(await baseRes.json(), {
        body: 'hello-base',
        env: 'v1',
        mode: 'base_http',
        path: '/submit?x=1&q=a%27b',
      })

      // Binary body roundtrip through base_http
      const rawBin = new Uint8Array([0x00, 0x10, 0x80, 0xff])
      const binRes = await vfetch('http://localhost:8101/binary', {
        body: rawBin,
        method: 'POST',
      })
      assert.equal(binRes.status, 200)
      assert.deepEqual(new Uint8Array(await binRes.arrayBuffer()), rawBin)

      const wsgiRes = await vfetch('http://127.0.0.1:8102/items?sort=asc', {
        body: 'wsgi-payload',
        headers: { 'X-Test': 'hello' },
        method: 'PUT',
      })
      assert.equal(wsgiRes.status, 200)
      assert.equal(wsgiRes.headers.get('x-wsgi'), '1')
      assert.deepEqual(await wsgiRes.json(), {
        body: 'wsgi-payload',
        header: 'hello',
        method: 'PUT',
        path: '/items',
        query: 'sort=asc',
      })

      const asgiRes = await vfetch('http://[::1]:8103/async?flag=true', {
        body: 'asgi-payload',
        headers: { 'X-Asgi-In': 'ok' },
        method: 'POST',
      })
      assert.equal(asgiRes.status, 202)
      assert.equal(asgiRes.headers.get('x-asgi-out'), 'yes')
      assert.deepEqual(await asgiRes.json(), {
        body: 'asgi-payload',
        method: 'POST',
        path: '/async',
        query: 'flag=true',
        x_asgi_in: 'ok',
      })
    } finally {
      await Fs.rm(tmpDir, { force: true, recursive: true })
    }
  })
})

describe('Sqlite CLI and DatabaseSync', () => {
  test('CLI flags: -json, -csv, -list, -line, -column, -header/-noheader, -separator, -newline, -nullvalue, -readonly, -bail, -batch, -cmd', async () => {
    const fs = MemoryFileSystem.create()
    const bash = await Bash.create({ fs })

    await runBash(
      bash,
      `sqlite3 -batch /test.db "CREATE TABLE users(id INTEGER PRIMARY KEY, name TEXT, note TEXT); INSERT INTO users VALUES(1, 'Alice', NULL), (2, 'Bob, Jr.', 'ok');"`,
    )

    const jsonOut = await runBash(
      bash,
      `sqlite3 -json /test.db "SELECT id, name, note FROM users ORDER BY id;"`,
    )
    assert.deepEqual(JSON.parse(jsonOut), [
      { id: 1, name: 'Alice', note: null },
      { id: 2, name: 'Bob, Jr.', note: 'ok' },
    ])

    const jsonDoubleDash = await runBash(
      bash,
      `sqlite3 --json /test.db "SELECT count(*) AS c FROM users;"`,
    )
    assert.deepEqual(JSON.parse(jsonDoubleDash), [{ c: 2 }])

    const csvOut = await runBash(
      bash,
      `sqlite3 -csv -header -newline '\n' -nullvalue 'N/A' /test.db "SELECT id, name, note FROM users ORDER BY id;"`,
    )
    assert.equal(csvOut, 'id,name,note\n1,Alice,N/A\n2,"Bob, Jr.",ok\n')

    const listOut = await runBash(
      bash,
      `sqlite3 -list -noheader -separator '::' /test.db "SELECT id, name FROM users ORDER BY id;"`,
    )
    assert.equal(listOut, '1::Alice\n2::Bob, Jr.\n')

    const lineOut = await runBash(
      bash,
      `sqlite3 -line -nullvalue '(null)' /test.db "SELECT id, note FROM users WHERE id = 1;"`,
    )
    assert.match(lineOut, /id = 1/)
    assert.match(lineOut, /note = \(null\)/)

    const colOut = await runBash(
      bash,
      `sqlite3 -column /test.db "SELECT id, name FROM users WHERE id = 1;"`,
    )
    assert.match(colOut, /id\s+name/)
    assert.match(colOut, /--\s+-----/)
    assert.match(colOut, /1\s+Alice/)

    const cmdOut = await runBash(
      bash,
      `sqlite3 -cmd ".mode json" /test.db "SELECT name FROM users WHERE id = 1;"`,
    )
    assert.deepEqual(JSON.parse(cmdOut), [{ name: 'Alice' }])

    const roMissing = await bash.exec(`sqlite3 -readonly /missing.db "SELECT 1;"`)
    assert.notEqual(roMissing.exitCode, 0)

    const roWrite = await bash.exec(
      `sqlite3 -readonly /test.db "INSERT INTO users VALUES(3, 'Eve', '');"`,
    )
    assert.notEqual(roWrite.exitCode, 0)
    assert.match(roWrite.stderr, /readonly/i)

    const bailRes = await bash.exec(`sqlite3 -bail /test.db "SELECT * FROM nope; SELECT 'AFTER';"`)
    assert.notEqual(bailRes.exitCode, 0)
    assert.equal(bailRes.stdout, '')

    await runBash(
      bash,
      `sqlite3 /test.db "WITH next_row(id, name, note) AS (VALUES(3, 'Cara', 'cte')) INSERT INTO users SELECT * FROM next_row;"`,
    )
    const afterCte = await runBash(
      bash,
      `sqlite3 -json /test.db "SELECT id, name FROM users WHERE id = 3;"`,
    )
    assert.deepEqual(JSON.parse(afterCte), [{ id: 3, name: 'Cara' }])
  })

  test('dot commands: .tables, .schema, .dump, .mode, .headers, .separator, .read, .import, .output, .quit/.exit', async () => {
    const fs = MemoryFileSystem.create()
    const bash = await Bash.create({ fs })

    await fs.write(
      '/seed.sql',
      new TextEncoder().encode(
        [
          '-- leading comment before dot command',
          '  .headers on',
          'CREATE TABLE items(id INTEGER PRIMARY KEY, label TEXT);',
          "INSERT INTO items VALUES(1, 'alpha'), (2, 'beta');",
          'CREATE TABLE logs(msg TEXT);',
        ].join('\n'),
      ),
    )

    await fs.write(
      '/people.csv',
      new TextEncoder().encode('name,role\n"Ada, Lovelace",eng\nGrace,ops\n'),
    )

    await runBash(bash, `sqlite3 /app.db ".read /seed.sql"`)
    assert.equal(await runBash(bash, `sqlite3 /app.db ".tables"`), 'items  logs\n')
    assert.match(
      await runBash(bash, `sqlite3 /app.db ".schema items"`),
      /CREATE TABLE items\(id INTEGER PRIMARY KEY, label TEXT\);/,
    )
    const dump = await runBash(bash, `sqlite3 /app.db ".dump items"`)
    assert.match(dump, /BEGIN TRANSACTION;/)
    assert.match(dump, /INSERT INTO "items" VALUES\(1,'alpha'\);/)
    assert.match(dump, /COMMIT;/)

    const scriptOut = await runBash(
      bash,
      [
        'sqlite3 /app.db <<EOF',
        '.mode list',
        '.headers on',
        '.separator ;',
        '.output /out.txt',
        'SELECT id, label FROM items ORDER BY id;',
        '.output stdout',
        '.headers off',
        'SELECT count(*) FROM items;',
        '.quit',
        'SELECT 999;',
        'EOF',
      ].join('\n'),
    )
    assert.equal(scriptOut, '2\n')
    assert.equal(new TextDecoder().decode(await fs.read('/out.txt')), 'id;label\n1;alpha\n2;beta\n')

    await runBash(
      bash,
      `sqlite3 /app.db <<'EOF'
.mode csv
.import /people.csv people
EOF`,
    )
    const imported = await runBash(
      bash,
      `sqlite3 -json /app.db "SELECT name, role FROM people ORDER BY name;"`,
    )
    assert.deepEqual(JSON.parse(imported), [
      { name: 'Ada, Lovelace', role: 'eng' },
      { name: 'Grace', role: 'ops' },
    ])
  })

  test('createNodeSqliteModule DatabaseSync persists changes to virtual FileSystem', async () => {
    const fs = MemoryFileSystem.create()
    const driver = await Sqlite.loadDriver()
    const { DatabaseSync } = Sqlite.createNodeSqliteModule(fs, driver)

    const db = new DatabaseSync('/data/app.sqlite')
    assert.equal(db.isOpen, true)
    db.exec('CREATE TABLE tasks(id INTEGER PRIMARY KEY AUTOINCREMENT, title TEXT, done INTEGER);')

    const insertPos = db.prepare('INSERT INTO tasks(title, done) VALUES(?, ?)')
    const r1 = insertPos.run('build virtual net', 1)
    assert.equal(r1.changes, 1)
    assert.equal(r1.lastInsertRowid, 1)

    const insertNamed = db.prepare('INSERT INTO tasks(title, done) VALUES(:title, :done)')
    const r2 = insertNamed.run({ done: 0, title: 'harden sqlite' })
    assert.equal(r2.changes, 1)
    assert.equal(r2.lastInsertRowid, 2)

    const getById = db.prepare('SELECT id, title, done FROM tasks WHERE id = ?')
    assert.deepEqual(getById.get(1), { done: 1, id: 1, title: 'build virtual net' })
    assert.equal(getById.get(999), undefined)

    const allStmt = db.prepare('SELECT id, title, done FROM tasks ORDER BY id')
    assert.deepEqual(allStmt.all(), [
      { done: 1, id: 1, title: 'build virtual net' },
      { done: 0, id: 2, title: 'harden sqlite' },
    ])
    assert.equal(Array.from(allStmt.iterate()).length, 2)
    db.close()
    assert.equal(db.isOpen, false)

    const db2 = new DatabaseSync('/data/app.sqlite', { readOnly: true })
    assert.deepEqual(db2.prepare('SELECT count(*) AS n FROM tasks').get(), { n: 2 })
    assert.throws(
      () => db2.exec("INSERT INTO tasks(title, done) VALUES('blocked', 0)"),
      /readonly/i,
    )
    db2.close()

    const bash = await Bash.create({ fs })
    const cliJson = await runBash(
      bash,
      `sqlite3 -json /data/app.sqlite "SELECT id, title FROM tasks ORDER BY id;"`,
    )
    assert.deepEqual(JSON.parse(cliJson), [
      { id: 1, title: 'build virtual net' },
      { id: 2, title: 'harden sqlite' },
    ])

    const memDb = new DatabaseSync(':memory:')
    memDb.exec('CREATE TABLE kv(k TEXT, v TEXT);')
    memDb.prepare('INSERT INTO kv VALUES($k, $v)').run({ $k: 'a', $v: '1' })
    assert.deepEqual(memDb.prepare('SELECT v FROM kv WHERE k = $k').get({ $k: 'a' }), { v: '1' })
    memDb.close()
  })
})
