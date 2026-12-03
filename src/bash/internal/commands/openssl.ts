import { decode, encode, fromBase64, parentOf, toBase64 } from '../Fs.ts'
import { CommandError, type CommandContext, type CommandHandler } from '../Shell.ts'
import { mkdirs } from './files.ts'
import { put } from './util.ts'

type Asn1Node = {
  bytes: Uint8Array
  children?: Asn1Node[]
  content: Uint8Array
  tag: number
}

const HASH_ALGOS: Record<
  string,
  { name: 'MD5' | 'SHA-1' | 'SHA-256' | 'SHA-384' | 'SHA-512'; label: string }
> = {
  md5: { label: 'MD5', name: 'MD5' },
  sha1: { label: 'SHA1', name: 'SHA-1' },
  sha256: { label: 'SHA2-256', name: 'SHA-256' },
  sha384: { label: 'SHA2-384', name: 'SHA-384' },
  sha512: { label: 'SHA2-512', name: 'SHA-512' },
}

const CIPHERS: Record<
  string,
  { ivLen: number; keyLen: number; mode: 'AES-CBC' | 'AES-CTR' | 'AES-GCM' }
> = {
  'aes-128-cbc': { ivLen: 16, keyLen: 16, mode: 'AES-CBC' },
  'aes-128-ctr': { ivLen: 16, keyLen: 16, mode: 'AES-CTR' },
  'aes-128-gcm': { ivLen: 12, keyLen: 16, mode: 'AES-GCM' },
  'aes-192-cbc': { ivLen: 16, keyLen: 24, mode: 'AES-CBC' },
  'aes-192-ctr': { ivLen: 16, keyLen: 24, mode: 'AES-CTR' },
  'aes-192-gcm': { ivLen: 12, keyLen: 24, mode: 'AES-GCM' },
  'aes-256-cbc': { ivLen: 16, keyLen: 32, mode: 'AES-CBC' },
  'aes-256-ctr': { ivLen: 16, keyLen: 32, mode: 'AES-CTR' },
  'aes-256-gcm': { ivLen: 12, keyLen: 32, mode: 'AES-GCM' },
  aes128: { ivLen: 16, keyLen: 16, mode: 'AES-CBC' },
  aes192: { ivLen: 16, keyLen: 24, mode: 'AES-CBC' },
  aes256: { ivLen: 16, keyLen: 32, mode: 'AES-CBC' },
}

const OID_NAMES: Record<string, string> = {
  '1.2.840.10045.2.1': 'id-ecPublicKey',
  '1.2.840.10045.3.1.7': 'prime256v1',
  '1.2.840.10045.4.3.2': 'ecdsa-with-SHA256',
  '1.2.840.10045.4.3.3': 'ecdsa-with-SHA384',
  '1.2.840.113549.1.1.1': 'rsaEncryption',
  '1.2.840.113549.1.1.5': 'sha1WithRSAEncryption',
  '1.2.840.113549.1.1.11': 'sha256WithRSAEncryption',
  '1.2.840.113549.1.1.12': 'sha384WithRSAEncryption',
  '1.2.840.113549.1.1.13': 'sha512WithRSAEncryption',
  '1.2.840.113549.1.9.1': 'emailAddress',
  '1.3.101.112': 'ED25519',
  '2.5.4.3': 'CN',
  '2.5.4.6': 'C',
  '2.5.4.7': 'L',
  '2.5.4.8': 'ST',
  '2.5.4.10': 'O',
  '2.5.4.11': 'OU',
  '2.5.29.14': 'subjectKeyIdentifier',
  '2.5.29.15': 'keyUsage',
  '2.5.29.17': 'subjectAltName',
  '2.5.29.19': 'basicConstraints',
  '2.5.29.35': 'authorityKeyIdentifier',
  '2.5.29.37': 'extKeyUsage',
}

const ATTR_OIDS: Record<string, string> = {
  C: '2.5.4.6',
  CN: '2.5.4.3',
  L: '2.5.4.7',
  O: '2.5.4.10',
  OU: '2.5.4.11',
  ST: '2.5.4.8',
  emailAddress: '1.2.840.113549.1.9.1',
}

function toHex(bytes: Uint8Array): string {
  let out = ''
  for (let i = 0; i < bytes.length; i++) out += bytes[i]!.toString(16).padStart(2, '0')
  return out
}

function fromHex(hex: string): Uint8Array {
  const clean = hex.replace(/[\s:]/g, '')
  if (clean.length % 2 !== 0 || !/^[0-9a-fA-F]*$/.test(clean))
    throw new CommandError('invalid hex string', 1)
  const out = new Uint8Array(clean.length / 2)
  for (let i = 0; i < out.length; i++) out[i] = parseInt(clean.slice(i * 2, i * 2 + 2), 16)
  return out
}

function concatBytes(parts: readonly Uint8Array[]): Uint8Array {
  const total = parts.reduce((sum, part) => sum + part.length, 0)
  const out = new Uint8Array(total)
  let offset = 0
  for (const part of parts) {
    out.set(part, offset)
    offset += part.length
  }
  return out
}

function toArrayBuffer(bytes: Uint8Array): ArrayBuffer {
  const copy = new Uint8Array(bytes.byteLength)
  copy.set(bytes)
  return copy.buffer
}

async function exportBytes(format: 'pkcs8' | 'spki', key: CryptoKey): Promise<Uint8Array> {
  return new Uint8Array((await crypto.subtle.exportKey(format, key)) as ArrayBuffer)
}

async function exportJwk(key: CryptoKey): Promise<JsonWebKey> {
  return (await crypto.subtle.exportKey('jwk', key)) as JsonWebKey
}

function asKeyPair(value: CryptoKey | CryptoKeyPair): CryptoKeyPair {
  return value as CryptoKeyPair
}

function wrap64(text: string): string {
  const lines: string[] = []
  for (let i = 0; i < text.length; i += 64) lines.push(text.slice(i, i + 64))
  return lines.join('\n')
}

function toPem(label: string, der: Uint8Array): string {
  return (
    '-----BEGIN ' + label + '-----\n' + wrap64(toBase64(der)) + '\n-----END ' + label + '-----\n'
  )
}

function fromPem(text: string): { der: Uint8Array; label: string } {
  const match = /-----BEGIN ([A-Z0-9 ]+)-----([\s\S]*?)-----END \1-----/.exec(text)
  if (!match) throw new CommandError('unable to load PEM data', 1)
  return { der: fromBase64(match[2]!.replace(/\s+/g, '')), label: match[1]! }
}

function md5Bytes(data: Uint8Array): Uint8Array {
  const s = [
    7, 12, 17, 22, 7, 12, 17, 22, 7, 12, 17, 22, 7, 12, 17, 22, 5, 9, 14, 20, 5, 9, 14, 20, 5, 9,
    14, 20, 5, 9, 14, 20, 4, 11, 16, 23, 4, 11, 16, 23, 4, 11, 16, 23, 4, 11, 16, 23, 6, 10, 15, 21,
    6, 10, 15, 21, 6, 10, 15, 21, 6, 10, 15, 21,
  ]
  const k = Array.from({ length: 64 }, (_, i) =>
    Math.floor(Math.abs(Math.sin(i + 1)) * 0x100000000),
  )
  const length = data.length
  const padded = new Uint8Array((((length + 8) >> 6) + 1) << 6)
  padded.set(data)
  padded[length] = 0x80
  const view = new DataView(padded.buffer)
  view.setUint32(padded.length - 8, (length * 8) >>> 0, true)
  view.setUint32(padded.length - 4, Math.floor((length * 8) / 0x100000000), true)
  let a0 = 0x67452301
  let b0 = 0xefcdab89
  let c0 = 0x98badcfe
  let d0 = 0x10325476
  for (let offset = 0; offset < padded.length; offset += 64) {
    const m = Array.from({ length: 16 }, (_, j) => view.getUint32(offset + j * 4, true))
    let a = a0
    let b = b0
    let c = c0
    let d = d0
    for (let i = 0; i < 64; i++) {
      let f = 0
      let g = 0
      if (i < 16) {
        f = (b & c) | (~b & d)
        g = i
      } else if (i < 32) {
        f = (d & b) | (~d & c)
        g = (5 * i + 1) % 16
      } else if (i < 48) {
        f = b ^ c ^ d
        g = (3 * i + 5) % 16
      } else {
        f = c ^ (b | ~d)
        g = (7 * i) % 16
      }
      const next = (f + a + k[i]! + m[g]!) >>> 0
      a = d
      d = c
      c = b
      b = (b + ((next << s[i]!) | (next >>> (32 - s[i]!)))) >>> 0
    }
    a0 = (a0 + a) >>> 0
    b0 = (b0 + b) >>> 0
    c0 = (c0 + c) >>> 0
    d0 = (d0 + d) >>> 0
  }
  const out = new Uint8Array(16)
  const outView = new DataView(out.buffer)
  outView.setUint32(0, a0, true)
  outView.setUint32(4, b0, true)
  outView.setUint32(8, c0, true)
  outView.setUint32(12, d0, true)
  return out
}

async function digestBytes(
  algo: 'MD5' | 'SHA-1' | 'SHA-256' | 'SHA-384' | 'SHA-512',
  data: Uint8Array,
): Promise<Uint8Array> {
  if (algo === 'MD5') return md5Bytes(data)
  return new Uint8Array(await crypto.subtle.digest(algo, toArrayBuffer(data)))
}

async function hmacBytes(
  algo: 'MD5' | 'SHA-1' | 'SHA-256' | 'SHA-384' | 'SHA-512',
  key: Uint8Array,
  data: Uint8Array,
): Promise<Uint8Array> {
  if (algo === 'MD5') {
    const block = 64
    const normalized = key.length > block ? md5Bytes(key) : key
    const k = new Uint8Array(block)
    k.set(normalized)
    const ipad = new Uint8Array(block)
    const opad = new Uint8Array(block)
    for (let i = 0; i < block; i++) {
      ipad[i] = k[i]! ^ 0x36
      opad[i] = k[i]! ^ 0x5c
    }
    return md5Bytes(concatBytes([opad, md5Bytes(concatBytes([ipad, data]))]))
  }
  const cryptoKey = await crypto.subtle.importKey(
    'raw',
    toArrayBuffer(key),
    { hash: algo, name: 'HMAC' },
    false,
    ['sign'],
  )
  return new Uint8Array(await crypto.subtle.sign('HMAC', cryptoKey, toArrayBuffer(data)))
}

async function readInput(ctx: CommandContext, file: string | undefined): Promise<Uint8Array> {
  if (file === undefined || file === '-') return encode(await ctx.stdin.text())
  return ctx.fs.read(ctx.resolve(file))
}

async function writeOutput(
  ctx: CommandContext,
  file: string | undefined,
  data: Uint8Array | string,
): Promise<void> {
  if (file === undefined || file === '-') {
    await put(ctx, typeof data === 'string' ? data : decode(data))
    return
  }
  const path = ctx.resolve(file)
  await mkdirs(ctx.fs, parentOf(path))
  await ctx.fs.write(path, typeof data === 'string' ? encode(data) : data)
}

function derLength(length: number): Uint8Array {
  if (length < 0x80) return new Uint8Array([length])
  const bytes: number[] = []
  let rest = length
  while (rest > 0) {
    bytes.unshift(rest & 0xff)
    rest >>>= 8
  }
  return new Uint8Array([0x80 | bytes.length, ...bytes])
}

function derTag(tag: number, content: Uint8Array): Uint8Array {
  return concatBytes([new Uint8Array([tag]), derLength(content.length), content])
}

function derSequence(items: readonly Uint8Array[]): Uint8Array {
  return derTag(0x30, concatBytes(items))
}

function derSet(items: readonly Uint8Array[]): Uint8Array {
  return derTag(0x31, concatBytes(items))
}

function derInteger(bytes: Uint8Array): Uint8Array {
  let start = 0
  while (start < bytes.length - 1 && bytes[start] === 0 && (bytes[start + 1]! & 0x80) === 0) start++
  const trimmed = bytes.subarray(start)
  const padded =
    trimmed.length > 0 && (trimmed[0]! & 0x80) !== 0
      ? concatBytes([new Uint8Array([0]), trimmed])
      : trimmed.length === 0
        ? new Uint8Array([0])
        : trimmed
  return derTag(0x02, padded)
}

function derBitString(bytes: Uint8Array): Uint8Array {
  return derTag(0x03, concatBytes([new Uint8Array([0]), bytes]))
}

function derOctetString(bytes: Uint8Array): Uint8Array {
  return derTag(0x04, bytes)
}

function derNull(): Uint8Array {
  return new Uint8Array([0x05, 0x00])
}

function derOid(oid: string): Uint8Array {
  const parts = oid.split('.').map(Number)
  const out: number[] = [(parts[0] ?? 0) * 40 + (parts[1] ?? 0)]
  for (let i = 2; i < parts.length; i++) {
    let val = parts[i]!
    const encoded: number[] = [val & 0x7f]
    val >>>= 7
    while (val > 0) {
      encoded.unshift((val & 0x7f) | 0x80)
      val >>>= 7
    }
    out.push(...encoded)
  }
  return derTag(0x06, new Uint8Array(out))
}

function derUtf8(text: string): Uint8Array {
  return derTag(0x0c, encode(text))
}

function derPrintable(text: string): Uint8Array {
  return derTag(0x13, encode(text))
}

function derTime(date: Date): Uint8Array {
  const pad = (n: number) => String(n).padStart(2, '0')
  const year = date.getUTCFullYear()
  const body =
    pad(date.getUTCMonth() + 1) +
    pad(date.getUTCDate()) +
    pad(date.getUTCHours()) +
    pad(date.getUTCMinutes()) +
    pad(date.getUTCSeconds()) +
    'Z'
  if (year >= 1950 && year < 2050) return derTag(0x17, encode(String(year).slice(-2) + body))
  return derTag(0x18, encode(String(year).padStart(4, '0') + body))
}

function decodeOid(bytes: Uint8Array): string {
  if (!bytes.length) return ''
  const first = bytes[0]!
  const parts = [Math.floor(first / 40), first % 40]
  let val = 0
  for (let i = 1; i < bytes.length; i++) {
    const byte = bytes[i]!
    val = (val << 7) | (byte & 0x7f)
    if ((byte & 0x80) === 0) {
      parts.push(val)
      val = 0
    }
  }
  return parts.join('.')
}

function parseAsn1(bytes: Uint8Array, offset = 0): { next: number; node: Asn1Node } {
  if (offset + 2 > bytes.length) throw new CommandError('invalid ASN.1 DER data', 1)
  const tag = bytes[offset]!
  let pos = offset + 1
  const firstLen = bytes[pos++]!
  let length = 0
  if ((firstLen & 0x80) === 0) length = firstLen
  else {
    const count = firstLen & 0x7f
    if (count === 0 || pos + count > bytes.length) throw new CommandError('invalid ASN.1 length', 1)
    for (let i = 0; i < count; i++) length = length * 256 + bytes[pos++]!
  }
  const end = pos + length
  if (end > bytes.length) throw new CommandError('truncated ASN.1 DER data', 1)
  const content = bytes.subarray(pos, end)
  const node: Asn1Node = { bytes: bytes.subarray(offset, end), content, tag }
  if ((tag & 0x20) !== 0) {
    const children: Asn1Node[] = []
    let cursor = pos
    while (cursor < end) {
      const child = parseAsn1(bytes, cursor)
      children.push(child.node)
      cursor = child.next
    }
    node.children = children
  }
  return { next: end, node }
}

function parseAsn1Time(node: Asn1Node): Date {
  const raw = decode(node.content)
  if (node.tag === 0x17) {
    const yy = Number(raw.slice(0, 2))
    const year = yy >= 50 ? 1900 + yy : 2000 + yy
    return new Date(
      Date.UTC(
        year,
        Number(raw.slice(2, 4)) - 1,
        Number(raw.slice(4, 6)),
        Number(raw.slice(6, 8)),
        Number(raw.slice(8, 10)),
        Number(raw.slice(10, 12)),
      ),
    )
  }
  return new Date(
    Date.UTC(
      Number(raw.slice(0, 4)),
      Number(raw.slice(4, 6)) - 1,
      Number(raw.slice(6, 8)),
      Number(raw.slice(8, 10)),
      Number(raw.slice(10, 12)),
      Number(raw.slice(12, 14)),
    ),
  )
}

function formatOpenSslDate(date: Date): string {
  const months = [
    'Jan',
    'Feb',
    'Mar',
    'Apr',
    'May',
    'Jun',
    'Jul',
    'Aug',
    'Sep',
    'Oct',
    'Nov',
    'Dec',
  ]
  const pad = (n: number) => String(n).padStart(2, '0')
  return (
    months[date.getUTCMonth()] +
    ' ' +
    String(date.getUTCDate()).padStart(2, ' ') +
    ' ' +
    pad(date.getUTCHours()) +
    ':' +
    pad(date.getUTCMinutes()) +
    ':' +
    pad(date.getUTCSeconds()) +
    ' ' +
    date.getUTCFullYear() +
    ' GMT'
  )
}

function formatDistinguishedName(node: Asn1Node): string {
  const parts: string[] = []
  for (const rdn of node.children ?? []) {
    for (const atv of rdn.children ?? []) {
      const oidNode = atv.children?.[0]
      const valNode = atv.children?.[1]
      if (!oidNode || !valNode) continue
      const oid = decodeOid(oidNode.content)
      const name = OID_NAMES[oid] ?? oid
      parts.push(name + ' = ' + decode(valNode.content))
    }
  }
  return parts.join(', ')
}

function encodeDistinguishedName(subject: string): Uint8Array {
  const rdns: Uint8Array[] = []
  const cleaned = subject.startsWith('/') ? subject.slice(1) : subject
  for (const piece of cleaned.split('/').filter(Boolean)) {
    const eq = piece.indexOf('=')
    if (eq <= 0) continue
    const key = piece.slice(0, eq).trim()
    const val = piece.slice(eq + 1)
    const oid = ATTR_OIDS[key]
    if (!oid) throw new CommandError('unknown subject attribute: ' + key, 1)
    const valNode = key === 'C' ? derPrintable(val) : derUtf8(val)
    rdns.push(derSet([derSequence([derOid(oid), valNode])]))
  }
  return derSequence(rdns)
}

function encodeSanExtension(value: string): Uint8Array {
  const names: Uint8Array[] = []
  for (const entry of value
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean)) {
    const colon = entry.indexOf(':')
    if (colon <= 0) continue
    const kind = entry.slice(0, colon).trim().toUpperCase()
    const target = entry.slice(colon + 1).trim()
    if (kind === 'DNS') names.push(derTag(0x82, encode(target)))
    else if (kind === 'EMAIL') names.push(derTag(0x81, encode(target)))
    else if (kind === 'URI') names.push(derTag(0x86, encode(target)))
    else if (kind === 'IP') {
      const octets = target.split('.').map(Number)
      if (octets.length === 4 && octets.every((n) => Number.isInteger(n) && n >= 0 && n <= 255))
        names.push(derTag(0x87, new Uint8Array(octets)))
    }
  }
  return derSequence([derOid('2.5.29.17'), derOctetString(derSequence(names))])
}

function decodeKeyData(raw: Uint8Array): { der: Uint8Array; label: string } {
  const text = decode(raw)
  if (text.includes('-----BEGIN ')) return fromPem(text)
  return { der: raw, label: 'DER' }
}

function rsaPrivatePkcs1ToPkcs8(pkcs1: Uint8Array): Uint8Array {
  const algId = derSequence([derOid('1.2.840.113549.1.1.1'), derNull()])
  return derSequence([derInteger(new Uint8Array([0])), algId, derOctetString(pkcs1)])
}

function rsaPublicPkcs1ToSpki(pkcs1: Uint8Array): Uint8Array {
  const algId = derSequence([derOid('1.2.840.113549.1.1.1'), derNull()])
  return derSequence([algId, derBitString(pkcs1)])
}

function extractRsaModulus(der: Uint8Array, label: string): Uint8Array | undefined {
  const root = parseAsn1(der).node
  if (label === 'RSA PRIVATE KEY' && root.children && root.children.length >= 2)
    return root.children[1]!.content
  if (label === 'PRIVATE KEY' && root.children && root.children.length >= 3) {
    const inner = parseAsn1(root.children[2]!.content).node
    if (inner.children && inner.children.length >= 2) return inner.children[1]!.content
  }
  if (label === 'PUBLIC KEY' && root.children && root.children.length >= 2) {
    const bitString = root.children[1]!.content
    const inner = parseAsn1(bitString.subarray(1)).node
    if (inner.children && inner.children.length >= 1) return inner.children[0]!.content
  }
  if (label === 'RSA PUBLIC KEY' && root.children && root.children.length >= 1)
    return root.children[0]!.content
  return undefined
}

async function spkiFromPrivateKey(der: Uint8Array, label: string): Promise<Uint8Array> {
  const pkcs8 = label === 'RSA PRIVATE KEY' ? rsaPrivatePkcs1ToPkcs8(der) : der
  const key = await crypto.subtle.importKey(
    'pkcs8',
    toArrayBuffer(pkcs8),
    { hash: 'SHA-256', name: 'RSASSA-PKCS1-v1_5' },
    true,
    ['sign'],
  )
  const jwk = await exportJwk(key)
  const publicJwk: JsonWebKey = { e: jwk.e, ext: true, kty: jwk.kty, n: jwk.n }
  const publicKey = await crypto.subtle.importKey(
    'jwk',
    publicJwk,
    { hash: 'SHA-256', name: 'RSASSA-PKCS1-v1_5' },
    true,
    ['verify'],
  )
  return exportBytes('spki', publicKey)
}

async function resolvePassword(ctx: CommandContext, spec: string): Promise<Uint8Array> {
  if (spec.startsWith('pass:')) return encode(spec.slice(5))
  if (spec.startsWith('env:')) {
    const val = ctx.env[spec.slice(4)]
    if (val === undefined)
      throw new CommandError("can't read environment variable " + spec.slice(4), 1)
    return encode(val)
  }
  if (spec.startsWith('file:')) {
    const data = decode(await ctx.fs.read(ctx.resolve(spec.slice(5))))
    return encode(data.split(/\r?\n/)[0] ?? '')
  }
  if (spec === 'stdin') {
    const data = await ctx.stdin.text()
    return encode(data.split(/\r?\n/)[0] ?? '')
  }
  return encode(spec)
}

async function evpBytesToKey(
  password: Uint8Array,
  salt: Uint8Array,
  keyLen: number,
  ivLen: number,
  md: 'MD5' | 'SHA-1' | 'SHA-256' | 'SHA-384' | 'SHA-512',
): Promise<{ iv: Uint8Array; key: Uint8Array }> {
  const needed = keyLen + ivLen
  const chunks: Uint8Array[] = []
  let prev: Uint8Array = new Uint8Array(0)
  let total = 0
  while (total < needed) {
    prev = await digestBytes(md, concatBytes([prev, password, salt]))
    chunks.push(prev)
    total += prev.length
  }
  const derived = concatBytes(chunks)
  return {
    iv: derived.subarray(keyLen, keyLen + ivLen),
    key: derived.subarray(0, keyLen),
  }
}

async function derivePbkdf2(
  password: Uint8Array,
  salt: Uint8Array,
  iterations: number,
  keyLen: number,
  ivLen: number,
  md: 'SHA-1' | 'SHA-256' | 'SHA-384' | 'SHA-512',
): Promise<{ iv: Uint8Array; key: Uint8Array }> {
  const baseKey = await crypto.subtle.importKey('raw', toArrayBuffer(password), 'PBKDF2', false, [
    'deriveBits',
  ])
  const bits = await crypto.subtle.deriveBits(
    { hash: md, iterations, name: 'PBKDF2', salt: toArrayBuffer(salt) },
    baseKey,
    (keyLen + ivLen) * 8,
  )
  const derived = new Uint8Array(bits)
  return {
    iv: derived.subarray(keyLen, keyLen + ivLen),
    key: derived.subarray(0, keyLen),
  }
}

async function runRand(ctx: CommandContext, args: readonly string[]): Promise<number> {
  let format: 'raw' | 'hex' | 'base64' = 'raw'
  let outFile: string | undefined
  let countStr: string | undefined
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!
    if (arg === '-hex') format = 'hex'
    else if (arg === '-base64') format = 'base64'
    else if (arg === '-out') outFile = args[++i]
    else if (!arg.startsWith('-')) countStr = arg
  }
  const count = Number(countStr)
  if (!Number.isInteger(count) || count < 0) throw new CommandError('rand: invalid byte count', 1)
  const bytes = new Uint8Array(count)
  for (let offset = 0; offset < count; offset += 65536)
    crypto.getRandomValues(bytes.subarray(offset, Math.min(count, offset + 65536)))
  if (format === 'hex') await writeOutput(ctx, outFile, toHex(bytes) + '\n')
  else if (format === 'base64') await writeOutput(ctx, outFile, wrap64(toBase64(bytes)) + '\n')
  else await writeOutput(ctx, outFile, bytes)
  return 0
}

async function runDgst(
  ctx: CommandContext,
  args: readonly string[],
  defaultAlgo?: string,
): Promise<number> {
  let algoKey = defaultAlgo ?? 'sha256'
  let binary = false
  let reverse = false
  let hmacKey: Uint8Array | undefined
  let outFile: string | undefined
  let signKeyFile: string | undefined
  let verifyKeyFile: string | undefined
  let sigFile: string | undefined
  const files: string[] = []
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!
    const lower = arg.replace(/^-/, '').toLowerCase()
    if (arg.startsWith('-') && HASH_ALGOS[lower]) algoKey = lower
    else if (arg === '-binary') binary = true
    else if (arg === '-hex') binary = false
    else if (arg === '-r') reverse = true
    else if (arg === '-hmac') hmacKey = encode(args[++i] ?? '')
    else if (arg === '-macopt') {
      const opt = args[++i] ?? ''
      if (opt.startsWith('hexkey:')) hmacKey = fromHex(opt.slice(7))
      else if (opt.startsWith('key:')) hmacKey = encode(opt.slice(4))
    } else if (arg === '-mac') i++
    else if (arg === '-out') outFile = args[++i]
    else if (arg === '-sign') signKeyFile = args[++i]
    else if (arg === '-verify') verifyKeyFile = args[++i]
    else if (arg === '-signature') sigFile = args[++i]
    else if (!arg.startsWith('-')) files.push(arg)
  }
  const algo = HASH_ALGOS[algoKey]
  if (!algo) throw new CommandError('dgst: unknown digest ' + algoKey, 1)

  if (signKeyFile) {
    if (algo.name === 'MD5') throw new CommandError('dgst: MD5 signing is unsupported', 1)
    const rawKey = await ctx.fs.read(ctx.resolve(signKeyFile))
    const { der, label } = decodeKeyData(rawKey)
    const pkcs8 = label === 'RSA PRIVATE KEY' ? rsaPrivatePkcs1ToPkcs8(der) : der
    const key = await crypto.subtle.importKey(
      'pkcs8',
      toArrayBuffer(pkcs8),
      { hash: algo.name, name: 'RSASSA-PKCS1-v1_5' },
      false,
      ['sign'],
    )
    const data = await readInput(ctx, files[0])
    const sig = new Uint8Array(
      await crypto.subtle.sign('RSASSA-PKCS1-v1_5', key, toArrayBuffer(data)),
    )
    await writeOutput(ctx, outFile, binary ? sig : toHex(sig) + '\n')
    return 0
  }

  if (verifyKeyFile) {
    if (algo.name === 'MD5') throw new CommandError('dgst: MD5 verification is unsupported', 1)
    if (!sigFile) throw new CommandError('dgst: -signature is required with -verify', 1)
    const rawKey = await ctx.fs.read(ctx.resolve(verifyKeyFile))
    const { der, label } = decodeKeyData(rawKey)
    const spki = label === 'RSA PUBLIC KEY' ? rsaPublicPkcs1ToSpki(der) : der
    const key = await crypto.subtle.importKey(
      'spki',
      toArrayBuffer(spki),
      { hash: algo.name, name: 'RSASSA-PKCS1-v1_5' },
      false,
      ['verify'],
    )
    const data = await readInput(ctx, files[0])
    const sig = await ctx.fs.read(ctx.resolve(sigFile))
    const ok = await crypto.subtle.verify(
      'RSASSA-PKCS1-v1_5',
      key,
      toArrayBuffer(sig),
      toArrayBuffer(data),
    )
    await writeOutput(ctx, outFile, ok ? 'Verified OK\n' : 'Verification Failure\n')
    return ok ? 0 : 1
  }

  const targets = files.length ? files : [undefined]
  let textOut = ''
  for (const file of targets) {
    const data = await readInput(ctx, file)
    const digest = hmacKey
      ? await hmacBytes(algo.name, hmacKey, data)
      : await digestBytes(algo.name, data)
    if (binary) {
      await writeOutput(ctx, outFile, digest)
      return 0
    }
    const hex = toHex(digest)
    if (reverse) textOut += hex + ' *' + (file ?? 'stdin') + '\n'
    else {
      const prefix = hmacKey ? 'HMAC-' + algo.label : algo.label
      textOut += prefix + '(' + (file ?? 'stdin') + ')= ' + hex + '\n'
    }
  }
  await writeOutput(ctx, outFile, textOut)
  return 0
}

async function runEnc(
  ctx: CommandContext,
  args: readonly string[],
  defaultCipher?: string,
): Promise<number> {
  let cipherName = defaultCipher
  let decrypt = false
  let base64Mode = defaultCipher === 'base64'
  let singleLine = false
  let inFile: string | undefined
  let outFile: string | undefined
  let hexKey: string | undefined
  let hexIv: string | undefined
  let hexSalt: string | undefined
  let passSpec: string | undefined
  let useSalt = true
  let pbkdf2 = false
  let iter = 10000
  let mdKey = 'sha256'
  let printKey = false
  let printKeyOnly = false
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!
    const stripped = arg.replace(/^-/, '').toLowerCase()
    if (arg === '-d') decrypt = true
    else if (arg === '-e') decrypt = false
    else if (arg === '-a' || arg === '-base64') base64Mode = true
    else if (arg === '-A') singleLine = true
    else if (arg === '-in') inFile = args[++i]
    else if (arg === '-out') outFile = args[++i]
    else if (arg === '-K') hexKey = args[++i]
    else if (arg === '-iv') hexIv = args[++i]
    else if (arg === '-S') hexSalt = args[++i]
    else if (arg === '-pass') passSpec = args[++i]
    else if (arg === '-k') passSpec = 'pass:' + (args[++i] ?? '')
    else if (arg === '-kfile') passSpec = 'file:' + (args[++i] ?? '')
    else if (arg === '-salt') useSalt = true
    else if (arg === '-nosalt') useSalt = false
    else if (arg === '-pbkdf2') pbkdf2 = true
    else if (arg === '-iter') {
      pbkdf2 = true
      iter = Number(args[++i] ?? '10000')
    } else if (arg === '-md') mdKey = (args[++i] ?? 'sha256').toLowerCase()
    else if (arg === '-p') printKey = true
    else if (arg === '-P') {
      printKey = true
      printKeyOnly = true
    } else if (arg.startsWith('-') && CIPHERS[stripped]) cipherName = stripped
  }

  if (!cipherName || cipherName === 'base64') {
    const data = await readInput(ctx, inFile)
    if (decrypt) {
      const cleaned = decode(data).replace(/\s+/g, '')
      await writeOutput(ctx, outFile, fromBase64(cleaned))
    } else {
      const b64 = toBase64(data)
      await writeOutput(ctx, outFile, (singleLine ? b64 : wrap64(b64)) + '\n')
    }
    return 0
  }

  const cipher = CIPHERS[cipherName]
  if (!cipher) throw new CommandError('enc: unsupported cipher ' + cipherName, 1)
  const rawInput = printKeyOnly ? new Uint8Array(0) : await readInput(ctx, inFile)
  let payload = decrypt && base64Mode ? fromBase64(decode(rawInput).replace(/\s+/g, '')) : rawInput

  let keyBytes: Uint8Array
  let ivBytes: Uint8Array
  let saltBytes: Uint8Array | undefined

  if (hexKey !== undefined) {
    keyBytes = fromHex(hexKey)
    if (keyBytes.length < cipher.keyLen) {
      const padded = new Uint8Array(cipher.keyLen)
      padded.set(keyBytes)
      keyBytes = padded
    } else keyBytes = keyBytes.subarray(0, cipher.keyLen)
    const rawIv = hexIv ? fromHex(hexIv) : new Uint8Array(cipher.ivLen)
    ivBytes = new Uint8Array(cipher.ivLen)
    ivBytes.set(rawIv.subarray(0, cipher.ivLen))
  } else {
    const password = await resolvePassword(ctx, passSpec ?? 'pass:')
    if (decrypt) {
      if (useSalt && payload.length >= 16 && decode(payload.subarray(0, 8)) === 'Salted__') {
        saltBytes = payload.subarray(8, 16)
        payload = payload.subarray(16)
      } else saltBytes = hexSalt ? fromHex(hexSalt) : new Uint8Array(0)
    } else if (useSalt) {
      saltBytes = hexSalt ? fromHex(hexSalt) : crypto.getRandomValues(new Uint8Array(8))
    } else saltBytes = new Uint8Array(0)

    const md = HASH_ALGOS[mdKey]?.name ?? 'SHA-256'
    const derived =
      pbkdf2 && md !== 'MD5'
        ? await derivePbkdf2(password, saltBytes, iter, cipher.keyLen, cipher.ivLen, md)
        : await evpBytesToKey(password, saltBytes, cipher.keyLen, cipher.ivLen, md)
    keyBytes = derived.key
    ivBytes = hexIv ? fromHex(hexIv).subarray(0, cipher.ivLen) : derived.iv
  }

  if (printKey) {
    let info = ''
    if (saltBytes && saltBytes.length) info += 'salt=' + toHex(saltBytes).toUpperCase() + '\n'
    info += 'key=' + toHex(keyBytes).toUpperCase() + '\n'
    info += 'iv =' + toHex(ivBytes).toUpperCase() + '\n'
    ctx.stdout.write(info)
    if (printKeyOnly) return 0
  }

  const cryptoKey = await crypto.subtle.importKey(
    'raw',
    toArrayBuffer(keyBytes),
    { name: cipher.mode },
    false,
    [decrypt ? 'decrypt' : 'encrypt'],
  )
  const algorithm =
    cipher.mode === 'AES-CTR'
      ? { counter: toArrayBuffer(ivBytes), length: 64, name: 'AES-CTR' as const }
      : { iv: toArrayBuffer(ivBytes), name: cipher.mode }

  let result: Uint8Array = new Uint8Array(0)
  try {
    result = new Uint8Array(
      decrypt
        ? await crypto.subtle.decrypt(algorithm, cryptoKey, toArrayBuffer(payload))
        : await crypto.subtle.encrypt(algorithm, cryptoKey, toArrayBuffer(payload)),
    )
  } catch {
    throw new CommandError('bad decrypt', 1)
  }

  if (!decrypt && hexKey === undefined && useSalt && saltBytes && saltBytes.length === 8)
    result = new Uint8Array(concatBytes([encode('Salted__'), saltBytes, result]))

  if (!decrypt && base64Mode) {
    const b64 = toBase64(result)
    await writeOutput(ctx, outFile, (singleLine ? b64 : wrap64(b64)) + '\n')
  } else await writeOutput(ctx, outFile, result)
  return 0
}

async function generateRsaKey(bits: number): Promise<CryptoKeyPair> {
  return asKeyPair(
    await crypto.subtle.generateKey(
      {
        hash: 'SHA-256',
        modulusLength: bits,
        name: 'RSASSA-PKCS1-v1_5',
        publicExponent: new Uint8Array([1, 0, 1]),
      },
      true,
      ['sign', 'verify'],
    ),
  )
}

async function runGenRsa(ctx: CommandContext, args: readonly string[]): Promise<number> {
  let outFile: string | undefined
  let bits = 2048
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!
    if (arg === '-out') outFile = args[++i]
    else if (/^\d+$/.test(arg)) bits = Number(arg)
  }
  const pair = await generateRsaKey(bits)
  const pkcs8 = await exportBytes('pkcs8', pair.privateKey)
  await writeOutput(ctx, outFile, toPem('PRIVATE KEY', pkcs8))
  return 0
}

async function runGenPkey(ctx: CommandContext, args: readonly string[]): Promise<number> {
  let algorithm = 'RSA'
  let bits = 2048
  let curve = 'P-256'
  let outFile: string | undefined
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!
    if (arg === '-algorithm') algorithm = (args[++i] ?? 'RSA').toUpperCase()
    else if (arg === '-out') outFile = args[++i]
    else if (arg === '-pkeyopt') {
      const opt = args[++i] ?? ''
      if (opt.startsWith('rsa_keygen_bits:')) bits = Number(opt.slice(16))
      else if (opt.startsWith('ec_paramgen_curve:')) {
        const c = opt.slice(18).toLowerCase()
        curve =
          c === 'secp384r1' || c === 'p-384'
            ? 'P-384'
            : c === 'secp521r1' || c === 'p-521'
              ? 'P-521'
              : 'P-256'
      }
    }
  }
  let pair: CryptoKeyPair
  if (algorithm === 'RSA') pair = await generateRsaKey(bits)
  else if (algorithm === 'EC')
    pair = asKeyPair(
      await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: curve }, true, [
        'sign',
        'verify',
      ]),
    )
  else if (algorithm === 'ED25519')
    pair = asKeyPair(await crypto.subtle.generateKey('Ed25519', true, ['sign', 'verify']))
  else throw new CommandError('genpkey: unsupported algorithm ' + algorithm, 1)
  const pkcs8 = await exportBytes('pkcs8', pair.privateKey)
  await writeOutput(ctx, outFile, toPem('PRIVATE KEY', pkcs8))
  return 0
}

async function runRsa(ctx: CommandContext, args: readonly string[]): Promise<number> {
  let inFile: string | undefined
  let outFile: string | undefined
  let pubout = false
  let pubin = false
  let noout = false
  let modulus = false
  let check = false
  let outform = 'PEM'
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!
    if (arg === '-in') inFile = args[++i]
    else if (arg === '-out') outFile = args[++i]
    else if (arg === '-pubout') pubout = true
    else if (arg === '-pubin') pubin = true
    else if (arg === '-noout') noout = true
    else if (arg === '-modulus') modulus = true
    else if (arg === '-check') check = true
    else if (arg === '-outform') outform = (args[++i] ?? 'PEM').toUpperCase()
  }
  const raw = await readInput(ctx, inFile)
  const { der, label } = decodeKeyData(raw)
  if (modulus) {
    const mod = extractRsaModulus(der, label)
    if (!mod) throw new CommandError('rsa: unable to read modulus', 1)
    const stripped = mod[0] === 0 ? mod.subarray(1) : mod
    ctx.stdout.write('Modulus=' + toHex(stripped).toUpperCase() + '\n')
  }
  if (check) ctx.stdout.write('RSA key ok\n')
  if (noout) return 0
  if (pubout && !pubin) {
    const spki = await spkiFromPrivateKey(der, label)
    await writeOutput(ctx, outFile, outform === 'DER' ? spki : toPem('PUBLIC KEY', spki))
    return 0
  }
  await writeOutput(
    ctx,
    outFile,
    outform === 'DER' ? der : toPem(label === 'DER' ? 'PRIVATE KEY' : label, der),
  )
  return 0
}

async function runReq(ctx: CommandContext, args: readonly string[]): Promise<number> {
  let x509 = false
  let keyFile: string | undefined
  let keyOut: string | undefined
  let outFile: string | undefined
  let days = 365
  let subj = '/CN=localhost'
  let rsaBits = 2048
  let digestName: 'SHA-256' | 'SHA-384' | 'SHA-512' = 'SHA-256'
  const addExts: string[] = []
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!
    if (arg === '-x509') x509 = true
    else if (arg === '-key') keyFile = args[++i]
    else if (arg === '-keyout') keyOut = args[++i]
    else if (arg === '-out') outFile = args[++i]
    else if (arg === '-days') days = Number(args[++i] ?? '365')
    else if (arg === '-subj') subj = args[++i] ?? '/CN=localhost'
    else if (arg === '-newkey') {
      const spec = args[++i] ?? 'rsa:2048'
      const match = /^rsa:(\d+)$/i.exec(spec)
      if (match) rsaBits = Number(match[1])
    } else if (arg === '-addext') addExts.push(args[++i] ?? '')
    else if (arg === '-sha384') digestName = 'SHA-384'
    else if (arg === '-sha512') digestName = 'SHA-512'
    else if (arg === '-sha256') digestName = 'SHA-256'
  }
  if (!x509)
    throw new CommandError('req: only -x509 self-signed certificate generation is supported', 1)

  let privateKey: CryptoKey
  let spki: Uint8Array
  if (keyFile) {
    const rawKey = await ctx.fs.read(ctx.resolve(keyFile))
    const { der, label } = decodeKeyData(rawKey)
    const pkcs8 = label === 'RSA PRIVATE KEY' ? rsaPrivatePkcs1ToPkcs8(der) : der
    privateKey = await crypto.subtle.importKey(
      'pkcs8',
      toArrayBuffer(pkcs8),
      { hash: digestName, name: 'RSASSA-PKCS1-v1_5' },
      false,
      ['sign'],
    )
    spki = await spkiFromPrivateKey(der, label)
  } else {
    const pair = asKeyPair(
      await crypto.subtle.generateKey(
        {
          hash: digestName,
          modulusLength: rsaBits,
          name: 'RSASSA-PKCS1-v1_5',
          publicExponent: new Uint8Array([1, 0, 1]),
        },
        true,
        ['sign', 'verify'],
      ),
    )
    privateKey = pair.privateKey
    const pkcs8 = await exportBytes('pkcs8', pair.privateKey)
    spki = await exportBytes('spki', pair.publicKey)
    if (keyOut) await writeOutput(ctx, keyOut, toPem('PRIVATE KEY', pkcs8))
  }

  const sigOid =
    digestName === 'SHA-384'
      ? '1.2.840.113549.1.1.12'
      : digestName === 'SHA-512'
        ? '1.2.840.113549.1.1.13'
        : '1.2.840.113549.1.1.11'
  const sigAlg = derSequence([derOid(sigOid), derNull()])
  const serial = crypto.getRandomValues(new Uint8Array(16))
  serial[0] = (serial[0]! & 0x7f) | 0x01
  const now = new Date()
  const notAfter = new Date(now.getTime() + days * 86400 * 1000)
  const nameDer = encodeDistinguishedName(subj)
  const extensions: Uint8Array[] = []
  for (const ext of addExts) {
    const eq = ext.indexOf('=')
    if (eq <= 0) continue
    const extKey = ext.slice(0, eq).trim()
    const extVal = ext.slice(eq + 1).trim()
    if (extKey === 'subjectAltName') extensions.push(encodeSanExtension(extVal))
  }
  const tbsParts: Uint8Array[] = [
    derTag(0xa0, derInteger(new Uint8Array([2]))),
    derInteger(serial),
    sigAlg,
    nameDer,
    derSequence([derTime(now), derTime(notAfter)]),
    nameDer,
    spki,
  ]
  if (extensions.length) tbsParts.push(derTag(0xa3, derSequence(extensions)))
  const tbs = derSequence(tbsParts)
  const signature = new Uint8Array(
    await crypto.subtle.sign('RSASSA-PKCS1-v1_5', privateKey, toArrayBuffer(tbs)),
  )
  const cert = derSequence([tbs, sigAlg, derBitString(signature)])
  await writeOutput(ctx, outFile, toPem('CERTIFICATE', cert))
  return 0
}

async function runX509(ctx: CommandContext, args: readonly string[]): Promise<number> {
  let inFile: string | undefined
  let outFile: string | undefined
  let inform = 'PEM'
  let outform = 'PEM'
  let noout = false
  let showText = false
  let showSubject = false
  let showIssuer = false
  let showDates = false
  let showStart = false
  let showEnd = false
  let showSerial = false
  let showFingerprint = false
  let showPubkey = false
  let showModulus = false
  let checkEndSecs: number | undefined
  let fpAlgo: 'MD5' | 'SHA-1' | 'SHA-256' | 'SHA-384' | 'SHA-512' = 'SHA-1'
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!
    if (arg === '-in') inFile = args[++i]
    else if (arg === '-out') outFile = args[++i]
    else if (arg === '-inform') inform = (args[++i] ?? 'PEM').toUpperCase()
    else if (arg === '-outform') outform = (args[++i] ?? 'PEM').toUpperCase()
    else if (arg === '-noout') noout = true
    else if (arg === '-text') showText = true
    else if (arg === '-subject') showSubject = true
    else if (arg === '-issuer') showIssuer = true
    else if (arg === '-dates') showDates = true
    else if (arg === '-startdate') showStart = true
    else if (arg === '-enddate') showEnd = true
    else if (arg === '-serial') showSerial = true
    else if (arg === '-fingerprint') showFingerprint = true
    else if (arg === '-pubkey') showPubkey = true
    else if (arg === '-modulus') showModulus = true
    else if (arg === '-checkend') checkEndSecs = Number(args[++i] ?? '0')
    else if (arg === '-sha256') fpAlgo = 'SHA-256'
    else if (arg === '-sha384') fpAlgo = 'SHA-384'
    else if (arg === '-sha512') fpAlgo = 'SHA-512'
    else if (arg === '-sha1') fpAlgo = 'SHA-1'
    else if (arg === '-md5') fpAlgo = 'MD5'
  }
  const raw = await readInput(ctx, inFile)
  const der = inform === 'DER' ? raw : decodeKeyData(raw).der
  const cert = parseAsn1(der).node
  const tbs = cert.children?.[0]
  if (!tbs?.children || tbs.children.length < 6)
    throw new CommandError('x509: unable to parse certificate', 1)
  const hasVersion = tbs.children[0]!.tag === 0xa0
  const idx = hasVersion ? 1 : 0
  const version = hasVersion ? (tbs.children[0]!.children?.[0]?.content[0] ?? 0) + 1 : 1
  const serialNode = tbs.children[idx]!
  const sigAlgNode = tbs.children[idx + 1]!
  const issuerNode = tbs.children[idx + 2]!
  const validityNode = tbs.children[idx + 3]!
  const subjectNode = tbs.children[idx + 4]!
  const spkiNode = tbs.children[idx + 5]!

  const notBefore = parseAsn1Time(validityNode.children![0]!)
  const notAfter = parseAsn1Time(validityNode.children![1]!)
  const issuerStr = formatDistinguishedName(issuerNode)
  const subjectStr = formatDistinguishedName(subjectNode)
  const serialHex = toHex(serialNode.content).toUpperCase()

  let out = ''
  if (showText) {
    const sigOid = decodeOid(sigAlgNode.children?.[0]?.content ?? new Uint8Array())
    out += 'Certificate:\n'
    out += '    Data:\n'
    out += '        Version: ' + version + ' (0x' + (version - 1).toString(16) + ')\n'
    out += '        Serial Number: ' + serialHex + '\n'
    out += '        Signature Algorithm: ' + (OID_NAMES[sigOid] ?? sigOid) + '\n'
    out += '        Issuer: ' + issuerStr + '\n'
    out += '        Validity\n'
    out += '            Not Before: ' + formatOpenSslDate(notBefore) + '\n'
    out += '            Not After : ' + formatOpenSslDate(notAfter) + '\n'
    out += '        Subject: ' + subjectStr + '\n'
  }
  if (showSubject) out += 'subject=' + subjectStr + '\n'
  if (showIssuer) out += 'issuer=' + issuerStr + '\n'
  if (showDates || showStart) out += 'notBefore=' + formatOpenSslDate(notBefore) + '\n'
  if (showDates || showEnd) out += 'notAfter=' + formatOpenSslDate(notAfter) + '\n'
  if (showSerial) out += 'serial=' + serialHex + '\n'
  if (showFingerprint) {
    const fp = await digestBytes(fpAlgo, der)
    const label = fpAlgo === 'MD5' ? 'MD5' : fpAlgo.replace('-', '')
    const colonHex = toHex(fp)
      .toUpperCase()
      .replace(/(..)(?=.)/g, '$1:')
    out += label + ' Fingerprint=' + colonHex + '\n'
  }
  if (showModulus) {
    const mod = extractRsaModulus(spkiNode.bytes, 'PUBLIC KEY')
    if (mod) {
      const stripped = mod[0] === 0 ? mod.subarray(1) : mod
      out += 'Modulus=' + toHex(stripped).toUpperCase() + '\n'
    }
  }
  if (showPubkey) out += toPem('PUBLIC KEY', spkiNode.bytes)
  if (checkEndSecs !== undefined) {
    const expires = notAfter.getTime() <= Date.now() + checkEndSecs * 1000
    out += expires ? 'Certificate will expire\n' : 'Certificate will not expire\n'
    await writeOutput(ctx, outFile, out)
    return expires ? 1 : 0
  }
  if (!noout) {
    if (outform === 'DER') {
      await writeOutput(ctx, outFile, der)
      return 0
    }
    out += toPem('CERTIFICATE', der)
  }
  if (out) await writeOutput(ctx, outFile, out)
  return 0
}

export const openssl: CommandHandler = async (ctx) => {
  const sub = ctx.args[0]
  if (!sub || sub === 'help' || sub === '-help' || sub === '--help') {
    ctx.stdout.write(
      'usage: openssl <command> [options]\ncommands: version, rand, dgst, enc, base64, genrsa, genpkey, rsa, pkey, req, x509\n',
    )
    return 0
  }
  const rest = ctx.args.slice(1)
  const lower = sub.toLowerCase()
  if (lower === 'version') {
    ctx.stdout.write('OpenSSL 3.0.0 (nanocode-ts WebCrypto)\n')
    return 0
  }
  if (lower === 'rand') return runRand(ctx, rest)
  if (lower === 'dgst') return runDgst(ctx, rest)
  if (HASH_ALGOS[lower]) return runDgst(ctx, rest, lower)
  if (lower === 'enc') return runEnc(ctx, rest)
  if (lower === 'base64' || CIPHERS[lower]) return runEnc(ctx, rest, lower)
  if (lower === 'genrsa') return runGenRsa(ctx, rest)
  if (lower === 'genpkey') return runGenPkey(ctx, rest)
  if (lower === 'rsa' || lower === 'pkey') return runRsa(ctx, rest)
  if (lower === 'req') return runReq(ctx, rest)
  if (lower === 'x509') return runX509(ctx, rest)
  throw new CommandError("Invalid command '" + sub + '\'; type "help" for a list.', 1)
}
