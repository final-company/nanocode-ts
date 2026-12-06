import { decode, encode, fromBase64, toBase64 } from './internal/Fs.ts'

export type VirtualRequest = {
  body: Uint8Array
  headers: Record<string, string>
  host: string
  method: string
  path: string
  port: number
  url: string
}

export type VirtualResponse = {
  body: Uint8Array | string
  headers?: Record<string, string>
  status: number
  statusText?: string
}

export type Handler = (req: VirtualRequest) => Promise<VirtualResponse> | VirtualResponse

export type ListenHandle = {
  close(): void
  host: string
  port: number
}

export type ListenOptions = {
  handler: Handler
  host?: string
  persistent?: boolean
  port: number
}

export type ListenerInfo = {
  host: string
  persistent: boolean
  port: number
}

export type PythonExecResult = {
  status: number
  stderr: Uint8Array
  stdout: Uint8Array
}

export type PythonHttpOptions = {
  appExpr?: string
  cwd?: string
  env?: Record<string, string>
  execPython: (script: string, stdin: Uint8Array) => Promise<PythonExecResult>
  mode: 'asgi' | 'base_http' | 'wsgi'
  modulePath: string
}

export type VirtualNet = {
  canHandle(url: string): boolean
  clearAll(): void
  clearTransient(): void
  dispatch(input: RequestInfo | URL, init?: RequestInit): Promise<Response | undefined>
  list(): Array<ListenerInfo>
  listen(options: ListenOptions): ListenHandle
  registerAlias(hostname: string, targetHost: string, port?: number): void
  unlisten(port: number, host?: string): void
  wrapFetch(fallback?: typeof fetch): typeof fetch
}

type AliasEntry = {
  port?: number
  targetHost: string
}

type ListenerEntry = {
  handler: Handler
  host: string
  persistent: boolean
  port: number
}

const LOOPBACK_KEY = '127.0.0.1'

const LOOPBACK_HOSTS = new Set(['0.0.0.0', '127.0.0.1', '::', '::1', 'localhost'])

const NULL_BODY_STATUSES = new Set([101, 204, 205, 304])

const STATUS_TEXTS: Record<number, string> = {
  200: 'OK',
  201: 'Created',
  202: 'Accepted',
  204: 'No Content',
  301: 'Moved Permanently',
  302: 'Found',
  304: 'Not Modified',
  307: 'Temporary Redirect',
  308: 'Permanent Redirect',
  400: 'Bad Request',
  401: 'Unauthorized',
  403: 'Forbidden',
  404: 'Not Found',
  405: 'Method Not Allowed',
  409: 'Conflict',
  422: 'Unprocessable Entity',
  429: 'Too Many Requests',
  500: 'Internal Server Error',
  502: 'Bad Gateway',
  503: 'Service Unavailable',
  504: 'Gateway Timeout',
}

function stripBrackets(host: string): string {
  const trimmed = host.trim().toLowerCase()
  return trimmed.startsWith('[') && trimmed.endsWith(']') ? trimmed.slice(1, -1) : trimmed
}

function isLoopbackHost(host: string): boolean {
  return LOOPBACK_HOSTS.has(stripBrackets(host))
}

function normalizeHostKey(host: string): string {
  const stripped = stripBrackets(host)
  return LOOPBACK_HOSTS.has(stripped) ? LOOPBACK_KEY : stripped
}

function listenerKey(hostKey: string, port: number): string {
  return hostKey + ':' + port
}

function parseUrl(raw: string): { host: string; path: string; port: number; url: string } | null {
  try {
    const parsed = new URL(raw)
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null
    const port = parsed.port ? Number(parsed.port) : parsed.protocol === 'https:' ? 443 : 80
    return {
      host: parsed.hostname,
      path: parsed.pathname + parsed.search,
      port,
      url: parsed.href,
    }
  } catch {
    return null
  }
}

function extractUrlString(input: RequestInfo | URL): string {
  if (typeof input === 'string') return input
  if (input instanceof URL) return input.href
  return input.url
}

function toArrayBufferView(bytes: Uint8Array): Uint8Array<ArrayBuffer> {
  const copy = new Uint8Array(bytes.byteLength)
  copy.set(bytes)
  return copy
}

function connectionRefusedError(host: string, port: number): TypeError & { code: string } {
  const err = new TypeError(
    'fetch failed: connect ECONNREFUSED ' + host + ':' + port,
  ) as TypeError & {
    code: string
  }
  err.code = 'ECONNREFUSED'
  return err
}

async function readRequestBody(
  input: RequestInfo | URL,
  init: RequestInit | undefined,
  headers: Record<string, string>,
): Promise<Uint8Array> {
  if (init?.body !== undefined && init.body !== null) {
    const body = init.body
    if (typeof body === 'string') return encode(body)
    if (body instanceof Uint8Array) return toArrayBufferView(body)
    if (body instanceof ArrayBuffer) return new Uint8Array(body.slice(0))
    if (ArrayBuffer.isView(body))
      return toArrayBufferView(new Uint8Array(body.buffer, body.byteOffset, body.byteLength))
    const temp = new Response(body as BodyInit)
    if (!headers['content-type']) {
      const contentType = temp.headers.get('content-type')
      if (contentType) headers['content-type'] = contentType
    }
    return new Uint8Array(await temp.arrayBuffer())
  }
  if (input instanceof Request && input.body !== null) {
    try {
      return new Uint8Array(await input.clone().arrayBuffer())
    } catch {
      return new Uint8Array(await input.arrayBuffer())
    }
  }
  return new Uint8Array(0)
}

export function create(): VirtualNet {
  const listeners = new Map<string, ListenerEntry>()
  const hostAliases = new Map<string, AliasEntry>()
  const portAliases = new Map<string, AliasEntry>()
  let nextEphemeralPort = 18080

  function allocatePort(hostKey: string): number {
    while (listeners.has(listenerKey(hostKey, nextEphemeralPort))) nextEphemeralPort++
    return nextEphemeralPort++
  }

  function resolveTarget(
    host: string,
    port: number,
  ): { entry: ListenerEntry | undefined; resolvedHostKey: string; resolvedPort: number } {
    let curHost = normalizeHostKey(host)
    let curPort = port

    for (let depth = 0; depth < 8; depth++) {
      const direct = listeners.get(listenerKey(curHost, curPort))
      if (direct) return { entry: direct, resolvedHostKey: curHost, resolvedPort: curPort }

      const exactAlias = portAliases.get(listenerKey(curHost, curPort))
      if (exactAlias) {
        curHost = exactAlias.targetHost
        if (exactAlias.port !== undefined) curPort = exactAlias.port
        continue
      }

      const hostAlias = hostAliases.get(curHost)
      if (hostAlias) {
        const nextHost = hostAlias.targetHost
        if (hostAlias.port !== undefined) {
          const withAliasPort = listeners.get(listenerKey(nextHost, hostAlias.port))
          if (withAliasPort) {
            return {
              entry: withAliasPort,
              resolvedHostKey: nextHost,
              resolvedPort: hostAlias.port,
            }
          }
          const withReqPort = listeners.get(listenerKey(nextHost, curPort))
          if (withReqPort) {
            return { entry: withReqPort, resolvedHostKey: nextHost, resolvedPort: curPort }
          }
          curHost = nextHost
          curPort = hostAlias.port
          continue
        }
        curHost = nextHost
        continue
      }

      break
    }

    return {
      entry: listeners.get(listenerKey(curHost, curPort)),
      resolvedHostKey: curHost,
      resolvedPort: curPort,
    }
  }

  function listen(options: ListenOptions): ListenHandle {
    const rawHost = options.host ?? LOOPBACK_KEY
    const hostKey = normalizeHostKey(rawHost)
    const port = options.port === 0 ? allocatePort(hostKey) : options.port
    const key = listenerKey(hostKey, port)
    const entry: ListenerEntry = {
      handler: options.handler,
      host: rawHost,
      persistent: options.persistent ?? false,
      port,
    }
    listeners.set(key, entry)

    return {
      close() {
        if (listeners.get(key) === entry) listeners.delete(key)
      },
      host: rawHost,
      port,
    }
  }

  function unlisten(port: number, host?: string): void {
    const hostKey = normalizeHostKey(host ?? LOOPBACK_KEY)
    listeners.delete(listenerKey(hostKey, port))
  }

  function registerAlias(hostname: string, targetHost: string, port?: number): void {
    const normHost = normalizeHostKey(hostname)
    const normTarget = normalizeHostKey(targetHost)
    const entry: AliasEntry =
      port === undefined ? { targetHost: normTarget } : { port, targetHost: normTarget }
    if (port !== undefined) portAliases.set(listenerKey(normHost, port), entry)
    hostAliases.set(normHost, entry)
  }

  function canHandle(url: string): boolean {
    const parsed = parseUrl(url)
    if (!parsed) return false
    return resolveTarget(parsed.host, parsed.port).entry !== undefined
  }

  async function dispatch(
    input: RequestInfo | URL,
    init?: RequestInit,
  ): Promise<Response | undefined> {
    const urlStr = extractUrlString(input)
    const parsed = parseUrl(urlStr)
    if (!parsed) return undefined

    const resolved = resolveTarget(parsed.host, parsed.port)
    if (!resolved.entry) return undefined

    if (init?.signal?.aborted) {
      throw init.signal.reason ?? new Error('The operation was aborted.')
    }

    const method = (init?.method ?? (input instanceof Request ? input.method : 'GET')).toUpperCase()
    const headers: Record<string, string> = {}
    const rawHeaders = new Headers(
      init?.headers ?? (input instanceof Request ? input.headers : undefined),
    )
    rawHeaders.forEach((value, key) => {
      headers[key.toLowerCase()] = value
    })

    const body = await readRequestBody(input, init, headers)
    const req: VirtualRequest = {
      body,
      headers,
      host: parsed.host,
      method,
      path: parsed.path,
      port: parsed.port,
      url: parsed.url,
    }

    const res = await resolved.entry.handler(req)
    const status = res.status
    const statusText = res.statusText ?? STATUS_TEXTS[status] ?? ''
    const resHeaders = new Headers(res.headers)

    if (NULL_BODY_STATUSES.has(status)) {
      return new Response(null, { headers: resHeaders, status, statusText })
    }

    const resBody = typeof res.body === 'string' ? res.body : toArrayBufferView(res.body)
    return new Response(resBody, { headers: resHeaders, status, statusText })
  }

  function wrapFetch(fallback?: typeof fetch): typeof fetch {
    const wrapped: typeof fetch = async (input, init) => {
      const handled = await dispatch(input as RequestInfo | URL, init as RequestInit | undefined)
      if (handled !== undefined) return handled

      const urlStr = extractUrlString(input as RequestInfo | URL)
      const parsed = parseUrl(urlStr)
      if (parsed) {
        const resolved = resolveTarget(parsed.host, parsed.port)
        if (isLoopbackHost(parsed.host) || resolved.resolvedHostKey === LOOPBACK_KEY) {
          throw connectionRefusedError(parsed.host, resolved.resolvedPort)
        }
      }

      if (!fallback || fallback === globalThis.fetch) return globalThis.fetch(input, init)
      return fallback(input, init)
    }
    return wrapped
  }

  function list(): Array<ListenerInfo> {
    const out: Array<ListenerInfo> = []
    for (const entry of listeners.values()) {
      out.push({ host: entry.host, persistent: entry.persistent, port: entry.port })
    }
    return out
  }

  function clearTransient(): void {
    for (const [key, entry] of listeners) {
      if (!entry.persistent) listeners.delete(key)
    }
  }

  function clearAll(): void {
    listeners.clear()
    hostAliases.clear()
    portAliases.clear()
  }

  return {
    canHandle,
    clearAll,
    clearTransient,
    dispatch,
    list,
    listen,
    registerAlias,
    unlisten,
    wrapFetch,
  }
}

const PYTHON_PRELUDE = [
  'import base64, importlib.util, io, json, os, sys, urllib.parse',
  '_orig_stdout = sys.stdout',
  '_req = json.loads(sys.stdin.read())',
  'if _req.get("env"):',
  '    for _k, _v in _req["env"].items():',
  '        os.environ[str(_k)] = str(_v)',
  '_cwd = _req.get("cwd")',
  'if _cwd:',
  '    os.chdir(_cwd)',
  '    if _cwd not in sys.path:',
  '        sys.path.insert(0, _cwd)',
  '_mod_path = _req["module_path"]',
  '_mod_dir = os.path.dirname(os.path.abspath(_mod_path))',
  'if _mod_dir and _mod_dir not in sys.path:',
  '    sys.path.insert(0, _mod_dir)',
  'sys.stdout = sys.stderr',
  'def _load_module(path):',
  '    spec = importlib.util.spec_from_file_location("_vnet_target", path)',
  '    if spec is None or spec.loader is None:',
  '        raise RuntimeError("cannot load module: " + path)',
  '    mod = importlib.util.module_from_spec(spec)',
  '    sys.modules["_vnet_target"] = mod',
  '    spec.loader.exec_module(mod)',
  '    return mod',
  'def _emit(status, status_text, headers, body_bytes):',
  '    out = {',
  '        "status": int(status),',
  '        "status_text": str(status_text or ""),',
  '        "headers": [[str(k), str(v)] for k, v in headers],',
  '        "body_b64": base64.b64encode(body_bytes).decode("ascii"),',
  '    }',
  '    _orig_stdout.write(json.dumps(out))',
  '    _orig_stdout.flush()',
].join('\n')

const PYTHON_BASE_HTTP =
  PYTHON_PRELUDE +
  '\n' +
  [
    'import http.server',
    '_mod = _load_module(_mod_path)',
    '_expr = _req.get("app_expr")',
    'if _expr:',
    '    _cls = eval(_expr, vars(_mod))',
    'else:',
    '    _cls = None',
    '    for _val in vars(_mod).values():',
    '        if isinstance(_val, type) and issubclass(_val, http.server.BaseHTTPRequestHandler) and _val is not http.server.BaseHTTPRequestHandler:',
    '            _cls = _val',
    '            if getattr(_val, "__module__", None) == _mod.__name__:',
    '                break',
    '    if _cls is None:',
    '        raise RuntimeError("no BaseHTTPRequestHandler subclass found in " + _mod_path)',
    '_body = base64.b64decode(_req.get("body_b64", ""))',
    '_headers = dict(_req.get("headers") or {})',
    '_lower_keys = {k.lower() for k in _headers}',
    'if "host" not in _lower_keys:',
    '    _headers["Host"] = str(_req["host"]) + ":" + str(_req["port"])',
    'if _body and "content-length" not in _lower_keys:',
    '    _headers["Content-Length"] = str(len(_body))',
    'if "connection" not in _lower_keys:',
    '    _headers["Connection"] = "close"',
    '_lines = [_req["method"] + " " + _req["path"] + " HTTP/1.1"]',
    'for _k, _v in _headers.items():',
    '    _lines.append(str(_k) + ": " + str(_v))',
    '_raw_req = ("\\r\\n".join(_lines) + "\\r\\n\\r\\n").encode("latin-1") + _body',
    'class _KeepBytesIO(io.BytesIO):',
    '    def __init__(self, initial=b""):',
    '        super().__init__(initial)',
    '        self._saved = None',
    '    def close(self):',
    '        if self._saved is None:',
    '            self._saved = self.getvalue()',
    '        super().close()',
    '    def captured(self):',
    '        return self._saved if self._saved is not None else self.getvalue()',
    'class _FakeSocket:',
    '    def __init__(self, req_bytes):',
    '        self._rfile = io.BytesIO(req_bytes)',
    '        self._wfile = _KeepBytesIO()',
    '    def makefile(self, mode="r", *args, **kwargs):',
    '        return self._rfile if "r" in mode else self._wfile',
    '    def sendall(self, data):',
    '        self._wfile.write(data)',
    '    def send(self, data):',
    '        self._wfile.write(data)',
    '        return len(data)',
    '    def settimeout(self, t):',
    '        pass',
    '    def close(self):',
    '        pass',
    'class _FakeServer:',
    '    def __init__(self, host, port):',
    '        self.server_name = host',
    '        self.server_port = int(port)',
    '        self.server_address = (host, int(port))',
    '_sock = _FakeSocket(_raw_req)',
    '_srv = _FakeServer(_req["host"], _req["port"])',
    '_cls(_sock, ("127.0.0.1", 0), _srv)',
    '_raw_res = _sock._wfile.captured()',
    '_sep = b"\\r\\n\\r\\n"',
    '_idx = _raw_res.find(_sep)',
    'if _idx < 0:',
    '    _sep = b"\\n\\n"',
    '    _idx = _raw_res.find(_sep)',
    'if _idx < 0:',
    '    _emit(200, "OK", [], _raw_res)',
    'else:',
    '    _head = _raw_res[:_idx].decode("latin-1")',
    '    _res_body = _raw_res[_idx + len(_sep):]',
    '    _head_lines = _head.splitlines()',
    '    _status = 200',
    '    _reason = "OK"',
    '    if _head_lines:',
    '        _parts = _head_lines[0].split(" ", 2)',
    '        if len(_parts) >= 2 and _parts[1].isdigit():',
    '            _status = int(_parts[1])',
    '            _reason = _parts[2] if len(_parts) > 2 else ""',
    '    _res_headers = []',
    '    for _hl in _head_lines[1:]:',
    '        if ":" in _hl:',
    '            _hk, _hv = _hl.split(":", 1)',
    '            _res_headers.append((_hk.strip(), _hv.strip()))',
    '    _emit(_status, _reason, _res_headers, _res_body)',
  ].join('\n')

const PYTHON_WSGI =
  PYTHON_PRELUDE +
  '\n' +
  [
    '_mod = _load_module(_mod_path)',
    '_expr = _req.get("app_expr")',
    'if _expr:',
    '    _app = eval(_expr, vars(_mod))',
    'else:',
    '    _app = None',
    '    for _name in ("app", "application", "wsgi_app"):',
    '        if hasattr(_mod, _name) and callable(getattr(_mod, _name)):',
    '            _app = getattr(_mod, _name)',
    '            break',
    '    if _app is None:',
    '        raise RuntimeError("no WSGI callable found in " + _mod_path)',
    '_body = base64.b64decode(_req.get("body_b64", ""))',
    '_path_full = _req["path"]',
    'if "?" in _path_full:',
    '    _path_only, _qs = _path_full.split("?", 1)',
    'else:',
    '    _path_only, _qs = _path_full, ""',
    '_headers = dict(_req.get("headers") or {})',
    '_url = _req.get("url", "")',
    '_environ = {',
    '    "REQUEST_METHOD": _req["method"],',
    '    "SCRIPT_NAME": "",',
    '    "PATH_INFO": urllib.parse.unquote(_path_only),',
    '    "QUERY_STRING": _qs,',
    '    "CONTENT_TYPE": _headers.get("content-type", ""),',
    '    "CONTENT_LENGTH": _headers.get("content-length", str(len(_body)) if _body else ""),',
    '    "SERVER_NAME": _req["host"],',
    '    "SERVER_PORT": str(_req["port"]),',
    '    "SERVER_PROTOCOL": "HTTP/1.1",',
    '    "wsgi.version": (1, 0),',
    '    "wsgi.url_scheme": "https" if _url.startswith("https:") else "http",',
    '    "wsgi.input": io.BytesIO(_body),',
    '    "wsgi.errors": sys.stderr,',
    '    "wsgi.multithread": False,',
    '    "wsgi.multiprocess": False,',
    '    "wsgi.run_once": True,',
    '}',
    'for _k, _v in _headers.items():',
    '    _uk = _k.upper().replace("-", "_")',
    '    if _uk == "CONTENT_TYPE":',
    '        _environ["CONTENT_TYPE"] = _v',
    '    elif _uk == "CONTENT_LENGTH":',
    '        _environ["CONTENT_LENGTH"] = _v',
    '    else:',
    '        _environ["HTTP_" + _uk] = _v',
    '_environ.setdefault("HTTP_HOST", str(_req["host"]) + ":" + str(_req["port"]))',
    '_state = {"status": 200, "reason": "OK", "headers": []}',
    '_chunks = []',
    'def _start_response(status_str, response_headers, exc_info=None):',
    '    if exc_info:',
    '        try:',
    '            raise exc_info[1].with_traceback(exc_info[2])',
    '        finally:',
    '            exc_info = None',
    '    _parts = str(status_str).split(" ", 1)',
    '    _state["status"] = int(_parts[0])',
    '    _state["reason"] = _parts[1] if len(_parts) > 1 else ""',
    '    _state["headers"] = list(response_headers)',
    '    def _write(data):',
    '        _chunks.append(data if isinstance(data, (bytes, bytearray)) else bytes(data))',
    '    return _write',
    '_res_iter = _app(_environ, _start_response)',
    'try:',
    '    for _chunk in _res_iter:',
    '        if _chunk:',
    '            _chunks.append(_chunk if isinstance(_chunk, (bytes, bytearray)) else bytes(_chunk))',
    'finally:',
    '    if hasattr(_res_iter, "close"):',
    '        _res_iter.close()',
    '_emit(_state["status"], _state["reason"], _state["headers"], b"".join(_chunks))',
  ].join('\n')

const PYTHON_ASGI =
  PYTHON_PRELUDE +
  '\n' +
  [
    'import asyncio',
    '_mod = _load_module(_mod_path)',
    '_expr = _req.get("app_expr")',
    'if _expr:',
    '    _app = eval(_expr, vars(_mod))',
    'else:',
    '    _app = None',
    '    for _name in ("app", "application", "asgi_app"):',
    '        if hasattr(_mod, _name) and callable(getattr(_mod, _name)):',
    '            _app = getattr(_mod, _name)',
    '            break',
    '    if _app is None:',
    '        raise RuntimeError("no ASGI callable found in " + _mod_path)',
    '_body = base64.b64decode(_req.get("body_b64", ""))',
    '_path_full = _req["path"]',
    'if "?" in _path_full:',
    '    _path_only, _qs = _path_full.split("?", 1)',
    'else:',
    '    _path_only, _qs = _path_full, ""',
    '_headers = dict(_req.get("headers") or {})',
    '_asgi_headers = []',
    '_has_host = False',
    'for _k, _v in _headers.items():',
    '    _lk = _k.lower()',
    '    if _lk == "host":',
    '        _has_host = True',
    '    _asgi_headers.append((_lk.encode("latin-1"), str(_v).encode("latin-1")))',
    'if not _has_host:',
    '    _asgi_headers.append((b"host", (str(_req["host"]) + ":" + str(_req["port"])).encode("latin-1")))',
    '_url = _req.get("url", "")',
    '_scope = {',
    '    "type": "http",',
    '    "asgi": {"version": "3.0", "spec_version": "2.3"},',
    '    "http_version": "1.1",',
    '    "method": _req["method"],',
    '    "scheme": "https" if _url.startswith("https:") else "http",',
    '    "path": urllib.parse.unquote(_path_only),',
    '    "raw_path": _path_only.encode("latin-1"),',
    '    "query_string": _qs.encode("latin-1"),',
    '    "root_path": "",',
    '    "headers": _asgi_headers,',
    '    "client": ("127.0.0.1", 0),',
    '    "server": (_req["host"], int(_req["port"])),',
    '}',
    '_state = {"status": 200, "headers": [], "received": False}',
    '_chunks = []',
    'async def _receive():',
    '    if not _state["received"]:',
    '        _state["received"] = True',
    '        return {"type": "http.request", "body": _body, "more_body": False}',
    '    return {"type": "http.disconnect"}',
    'async def _send(message):',
    '    _t = message.get("type")',
    '    if _t == "http.response.start":',
    '        _state["status"] = int(message.get("status", 200))',
    '        _state["headers"] = [',
    '            (',
    '                k.decode("latin-1") if isinstance(k, (bytes, bytearray)) else str(k),',
    '                v.decode("latin-1") if isinstance(v, (bytes, bytearray)) else str(v),',
    '            )',
    '            for k, v in message.get("headers", [])',
    '        ]',
    '    elif _t == "http.response.body":',
    '        _b = message.get("body", b"")',
    '        if _b:',
    '            _chunks.append(_b if isinstance(_b, (bytes, bytearray)) else bytes(_b))',
    'asyncio.run(_app(_scope, _receive, _send))',
    '_emit(_state["status"], "", _state["headers"], b"".join(_chunks))',
  ].join('\n')

function pythonScriptForMode(mode: PythonHttpOptions['mode']): string {
  if (mode === 'base_http') return PYTHON_BASE_HTTP
  if (mode === 'wsgi') return PYTHON_WSGI
  return PYTHON_ASGI
}

export function createPythonHttpHandler(options: PythonHttpOptions): Handler {
  const script = pythonScriptForMode(options.mode)

  return async (req) => {
    const payload = {
      app_expr: options.appExpr,
      body_b64: toBase64(req.body),
      cwd: options.cwd,
      env: options.env,
      headers: req.headers,
      host: req.host,
      method: req.method,
      module_path: options.modulePath,
      path: req.path,
      port: req.port,
      url: req.url,
    }

    const result = await options.execPython(script, encode(JSON.stringify(payload)))
    if (result.status !== 0) {
      const errText =
        decode(result.stderr).trim() || 'Python HTTP handler exited with status ' + result.status
      return {
        body: errText,
        headers: { 'content-type': 'text/plain; charset=utf-8' },
        status: 500,
        statusText: 'Internal Server Error',
      }
    }

    const rawOut = decode(result.stdout).trim()
    if (!rawOut) {
      return {
        body: 'Python HTTP handler produced no output',
        headers: { 'content-type': 'text/plain; charset=utf-8' },
        status: 500,
        statusText: 'Internal Server Error',
      }
    }

    try {
      const parsed = JSON.parse(rawOut) as {
        body_b64?: string
        headers?: Array<[string, string]>
        status?: number
        status_text?: string
      }
      const headers: Record<string, string> = {}
      for (const pair of parsed.headers ?? []) {
        const key = pair[0].toLowerCase()
        const value = pair[1]
        headers[key] = key in headers ? headers[key] + ', ' + value : value
      }
      const response: VirtualResponse = {
        body: parsed.body_b64 ? fromBase64(parsed.body_b64) : new Uint8Array(0),
        headers,
        status: typeof parsed.status === 'number' ? parsed.status : 200,
      }
      if (parsed.status_text) response.statusText = parsed.status_text
      return response
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      return {
        body: 'Failed to decode Python HTTP response: ' + message,
        headers: { 'content-type': 'text/plain; charset=utf-8' },
        status: 500,
        statusText: 'Internal Server Error',
      }
    }
  }
}
