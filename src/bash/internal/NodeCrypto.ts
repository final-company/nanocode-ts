import { decode, encode, fromBase64, toBase64 } from './Fs.ts'

export type Encoding =
  | 'ascii'
  | 'base64'
  | 'base64url'
  | 'binary'
  | 'hex'
  | 'latin1'
  | 'utf-8'
  | 'utf8'

function hexEncode(bytes: Uint8Array): string {
  let out = ''
  for (const b of bytes) out += b.toString(16).padStart(2, '0')
  return out
}

function hexDecode(text: string): Uint8Array {
  const clean = text.length % 2 === 0 ? text : text.slice(0, -1)
  const out = new Uint8Array(clean.length / 2)
  for (let i = 0; i < out.length; i++) out[i] = parseInt(clean.slice(i * 2, i * 2 + 2), 16) || 0
  return out
}

function latin1Encode(bytes: Uint8Array): string {
  let out = ''
  for (let i = 0; i < bytes.length; i += 0x8000)
    out += String.fromCharCode(...bytes.subarray(i, i + 0x8000))
  return out
}

function latin1Decode(text: string): Uint8Array {
  const out = new Uint8Array(text.length)
  for (let i = 0; i < text.length; i++) out[i] = text.charCodeAt(i) & 0xff
  return out
}

export function encodeString(text: string, encoding: string = 'utf8'): Uint8Array {
  const enc = encoding.toLowerCase()
  if (enc === 'hex') return hexDecode(text)
  if (enc === 'base64') return fromBase64(text)
  if (enc === 'base64url') {
    const padded =
      text.replaceAll('-', '+').replaceAll('_', '/') + '='.repeat((4 - (text.length % 4)) % 4)
    return fromBase64(padded)
  }
  if (enc === 'latin1' || enc === 'binary' || enc === 'ascii') return latin1Decode(text)
  return encode(text)
}

export function decodeBytes(bytes: Uint8Array, encoding: string = 'utf8'): string {
  const enc = encoding.toLowerCase()
  if (enc === 'hex') return hexEncode(bytes)
  if (enc === 'base64') return toBase64(bytes)
  if (enc === 'base64url')
    return toBase64(bytes).replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/, '')
  if (enc === 'latin1' || enc === 'binary' || enc === 'ascii') return latin1Encode(bytes)
  return decode(bytes)
}

const bufferTag = Symbol.for('nanocode.node.Buffer')

export type NodeBuffer = Uint8Array & {
  [bufferTag]: true
  compare(other: Uint8Array): number
  equals(other: Uint8Array): boolean
  readInt32BE(offset?: number): number
  readInt32LE(offset?: number): number
  readUInt16BE(offset?: number): number
  readUInt16LE(offset?: number): number
  readUInt32BE(offset?: number): number
  readUInt32LE(offset?: number): number
  readUInt8(offset?: number): number
  toJSON(): { data: number[]; type: 'Buffer' }
  toString(encoding?: string, start?: number, end?: number): string
  write(text: string, offset?: number, length?: number, encoding?: string): number
  writeUInt16BE(value: number, offset?: number): number
  writeUInt16LE(value: number, offset?: number): number
  writeUInt32BE(value: number, offset?: number): number
  writeUInt32LE(value: number, offset?: number): number
  writeUInt8(value: number, offset?: number): number
}

export function wrapBuffer(bytes: Uint8Array): NodeBuffer {
  const buf = bytes as NodeBuffer
  if (buf[bufferTag]) return buf
  Object.defineProperties(buf, {
    [bufferTag]: { value: true },
    compare: {
      value(other: Uint8Array): number {
        const len = Math.min(buf.length, other.length)
        for (let i = 0; i < len; i++) {
          if (buf[i]! !== other[i]!) return buf[i]! < other[i]! ? -1 : 1
        }
        return buf.length === other.length ? 0 : buf.length < other.length ? -1 : 1
      },
    },
    equals: {
      value(other: Uint8Array): boolean {
        if (buf.length !== other.length) return false
        for (let i = 0; i < buf.length; i++) if (buf[i] !== other[i]) return false
        return true
      },
    },
    readInt32BE: {
      value(offset = 0): number {
        return new DataView(buf.buffer, buf.byteOffset, buf.byteLength).getInt32(offset, false)
      },
    },
    readInt32LE: {
      value(offset = 0): number {
        return new DataView(buf.buffer, buf.byteOffset, buf.byteLength).getInt32(offset, true)
      },
    },
    readUInt16BE: {
      value(offset = 0): number {
        return new DataView(buf.buffer, buf.byteOffset, buf.byteLength).getUint16(offset, false)
      },
    },
    readUInt16LE: {
      value(offset = 0): number {
        return new DataView(buf.buffer, buf.byteOffset, buf.byteLength).getUint16(offset, true)
      },
    },
    readUInt32BE: {
      value(offset = 0): number {
        return new DataView(buf.buffer, buf.byteOffset, buf.byteLength).getUint32(offset, false)
      },
    },
    readUInt32LE: {
      value(offset = 0): number {
        return new DataView(buf.buffer, buf.byteOffset, buf.byteLength).getUint32(offset, true)
      },
    },
    readUInt8: {
      value(offset = 0): number {
        return buf[offset] ?? 0
      },
    },
    slice: {
      value(start?: number, end?: number): NodeBuffer {
        return wrapBuffer(Uint8Array.prototype.subarray.call(buf, start, end))
      },
    },
    subarray: {
      value(start?: number, end?: number): NodeBuffer {
        return wrapBuffer(Uint8Array.prototype.subarray.call(buf, start, end))
      },
    },
    toJSON: {
      value(): { data: number[]; type: 'Buffer' } {
        return { data: Array.from(buf), type: 'Buffer' }
      },
    },
    toString: {
      value(encoding = 'utf8', start = 0, end = buf.length): string {
        return decodeBytes(buf.subarray(start, end), encoding)
      },
    },
    write: {
      value(text: string, offset = 0, length?: number, encoding = 'utf8'): number {
        const enc = typeof offset === 'string' ? offset : encoding
        const off = typeof offset === 'number' ? offset : 0
        const data = encodeString(text, enc)
        const max = Math.min(data.length, length ?? buf.length - off, buf.length - off)
        buf.set(data.subarray(0, max), off)
        return max
      },
    },
    writeUInt16BE: {
      value(value: number, offset = 0): number {
        new DataView(buf.buffer, buf.byteOffset, buf.byteLength).setUint16(offset, value, false)
        return offset + 2
      },
    },
    writeUInt16LE: {
      value(value: number, offset = 0): number {
        new DataView(buf.buffer, buf.byteOffset, buf.byteLength).setUint16(offset, value, true)
        return offset + 2
      },
    },
    writeUInt32BE: {
      value(value: number, offset = 0): number {
        new DataView(buf.buffer, buf.byteOffset, buf.byteLength).setUint32(offset, value, false)
        return offset + 4
      },
    },
    writeUInt32LE: {
      value(value: number, offset = 0): number {
        new DataView(buf.buffer, buf.byteOffset, buf.byteLength).setUint32(offset, value, true)
        return offset + 4
      },
    },
    writeUInt8: {
      value(value: number, offset = 0): number {
        buf[offset] = value & 0xff
        return offset + 1
      },
    },
  })
  return buf
}

export const BufferCtor = Object.assign(
  function Buffer(
    input: number | string | Uint8Array | readonly number[],
    encoding?: string,
  ): NodeBuffer {
    if (typeof input === 'number') return wrapBuffer(new Uint8Array(input))
    return BufferCtor.from(input, encoding)
  },
  {
    alloc(size: number, fill?: number | string | Uint8Array, encoding = 'utf8'): NodeBuffer {
      const out = new Uint8Array(size)
      if (typeof fill === 'number') out.fill(fill & 0xff)
      else if (typeof fill === 'string' && fill.length) {
        const pat = encodeString(fill, encoding)
        for (let i = 0; i < size; i++) out[i] = pat[i % pat.length]!
      } else if (fill instanceof Uint8Array && fill.length) {
        for (let i = 0; i < size; i++) out[i] = fill[i % fill.length]!
      }
      return wrapBuffer(out)
    },
    allocUnsafe(size: number): NodeBuffer {
      return wrapBuffer(new Uint8Array(size))
    },
    byteLength(input: string | Uint8Array | ArrayBufferView, encoding = 'utf8'): number {
      if (typeof input === 'string') return encodeString(input, encoding).byteLength
      return input.byteLength
    },
    compare(a: Uint8Array, b: Uint8Array): number {
      return wrapBuffer(a).compare(b)
    },
    concat(list: readonly Uint8Array[], totalLength?: number): NodeBuffer {
      const total = totalLength ?? list.reduce((sum, item) => sum + item.byteLength, 0)
      const out = new Uint8Array(total)
      let at = 0
      for (const item of list) {
        const take = Math.min(item.byteLength, total - at)
        if (take <= 0) break
        out.set(item.subarray(0, take), at)
        at += take
      }
      return wrapBuffer(out)
    },
    from(
      value: ArrayBuffer | ArrayBufferView | readonly number[] | string,
      encodingOrOffset?: number | string,
      length?: number,
    ): NodeBuffer {
      if (typeof value === 'string')
        return wrapBuffer(
          encodeString(value, typeof encodingOrOffset === 'string' ? encodingOrOffset : 'utf8'),
        )
      if (value instanceof ArrayBuffer) {
        const off = typeof encodingOrOffset === 'number' ? encodingOrOffset : 0
        return wrapBuffer(new Uint8Array(value, off, length))
      }
      if (ArrayBuffer.isView(value))
        return wrapBuffer(
          new Uint8Array(value.buffer.slice(value.byteOffset, value.byteOffset + value.byteLength)),
        )
      return wrapBuffer(Uint8Array.from(value))
    },
    isBuffer(value: unknown): value is NodeBuffer {
      return value instanceof Uint8Array && Boolean((value as Partial<NodeBuffer>)[bufferTag])
    },
  },
)

const sha256K = new Uint32Array([
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
  0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
  0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
  0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
  0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
  0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
])

function rotr(x: number, n: number): number {
  return (x >>> n) | (x << (32 - n))
}

function rotl(x: number, n: number): number {
  return (x << n) | (x >>> (32 - n))
}

export function sha256(data: Uint8Array): Uint8Array {
  const bitLen = BigInt(data.length) * 8n
  const padLen = (data.length + 9 + 63) & ~63
  const msg = new Uint8Array(padLen)
  msg.set(data)
  msg[data.length] = 0x80
  const view = new DataView(msg.buffer)
  view.setBigUint64(padLen - 8, bitLen, false)

  let h0 = 0x6a09e667
  let h1 = 0xbb67ae85
  let h2 = 0x3c6ef372
  let h3 = 0xa54ff53a
  let h4 = 0x510e527f
  let h5 = 0x9b05688c
  let h6 = 0x1f83d9ab
  let h7 = 0x5be0cd19
  const w = new Uint32Array(64)

  for (let offset = 0; offset < padLen; offset += 64) {
    for (let i = 0; i < 16; i++) w[i] = view.getUint32(offset + i * 4, false)
    for (let i = 16; i < 64; i++) {
      const s0 = rotr(w[i - 15]!, 7) ^ rotr(w[i - 15]!, 18) ^ (w[i - 15]! >>> 3)
      const s1 = rotr(w[i - 2]!, 17) ^ rotr(w[i - 2]!, 19) ^ (w[i - 2]! >>> 10)
      w[i] = (w[i - 16]! + s0 + w[i - 7]! + s1) >>> 0
    }
    let a = h0
    let b = h1
    let c = h2
    let d = h3
    let e = h4
    let f = h5
    let g = h6
    let h = h7
    for (let i = 0; i < 64; i++) {
      const S1 = rotr(e, 6) ^ rotr(e, 11) ^ rotr(e, 25)
      const ch = (e & f) ^ (~e & g)
      const t1 = (h + S1 + ch + sha256K[i]! + w[i]!) >>> 0
      const S0 = rotr(a, 2) ^ rotr(a, 13) ^ rotr(a, 22)
      const maj = (a & b) ^ (a & c) ^ (b & c)
      const t2 = (S0 + maj) >>> 0
      h = g
      g = f
      f = e
      e = (d + t1) >>> 0
      d = c
      c = b
      b = a
      a = (t1 + t2) >>> 0
    }
    h0 = (h0 + a) >>> 0
    h1 = (h1 + b) >>> 0
    h2 = (h2 + c) >>> 0
    h3 = (h3 + d) >>> 0
    h4 = (h4 + e) >>> 0
    h5 = (h5 + f) >>> 0
    h6 = (h6 + g) >>> 0
    h7 = (h7 + h) >>> 0
  }

  const out = new Uint8Array(32)
  const ov = new DataView(out.buffer)
  ov.setUint32(0, h0, false)
  ov.setUint32(4, h1, false)
  ov.setUint32(8, h2, false)
  ov.setUint32(12, h3, false)
  ov.setUint32(16, h4, false)
  ov.setUint32(20, h5, false)
  ov.setUint32(24, h6, false)
  ov.setUint32(28, h7, false)
  return out
}

export function sha1(data: Uint8Array): Uint8Array {
  const bitLen = BigInt(data.length) * 8n
  const padLen = (data.length + 9 + 63) & ~63
  const msg = new Uint8Array(padLen)
  msg.set(data)
  msg[data.length] = 0x80
  const view = new DataView(msg.buffer)
  view.setBigUint64(padLen - 8, bitLen, false)

  let h0 = 0x67452301
  let h1 = 0xefcdab89
  let h2 = 0x98badcfe
  let h3 = 0x10325476
  let h4 = 0xc3d2e1f0
  const w = new Uint32Array(80)

  for (let offset = 0; offset < padLen; offset += 64) {
    for (let i = 0; i < 16; i++) w[i] = view.getUint32(offset + i * 4, false)
    for (let i = 16; i < 80; i++)
      w[i] = rotl(w[i - 3]! ^ w[i - 8]! ^ w[i - 14]! ^ w[i - 16]!, 1) >>> 0
    let a = h0
    let b = h1
    let c = h2
    let d = h3
    let e = h4
    for (let i = 0; i < 80; i++) {
      const [f, k] =
        i < 20
          ? [(b & c) | (~b & d), 0x5a827999]
          : i < 40
            ? [b ^ c ^ d, 0x6ed9eba1]
            : i < 60
              ? [(b & c) | (b & d) | (c & d), 0x8f1bbcdc]
              : [b ^ c ^ d, 0xca62c1d6]
      const temp = (rotl(a, 5) + f + e + k + w[i]!) >>> 0
      e = d
      d = c
      c = rotl(b, 30) >>> 0
      b = a
      a = temp
    }
    h0 = (h0 + a) >>> 0
    h1 = (h1 + b) >>> 0
    h2 = (h2 + c) >>> 0
    h3 = (h3 + d) >>> 0
    h4 = (h4 + e) >>> 0
  }

  const out = new Uint8Array(20)
  const ov = new DataView(out.buffer)
  ov.setUint32(0, h0, false)
  ov.setUint32(4, h1, false)
  ov.setUint32(8, h2, false)
  ov.setUint32(12, h3, false)
  ov.setUint32(16, h4, false)
  return out
}

const md5S = [
  7, 12, 17, 22, 7, 12, 17, 22, 7, 12, 17, 22, 7, 12, 17, 22, 5, 9, 14, 20, 5, 9, 14, 20, 5, 9, 14,
  20, 5, 9, 14, 20, 4, 11, 16, 23, 4, 11, 16, 23, 4, 11, 16, 23, 4, 11, 16, 23, 6, 10, 15, 21, 6,
  10, 15, 21, 6, 10, 15, 21, 6, 10, 15, 21,
]

const md5K = Uint32Array.from({ length: 64 }, (_, i) =>
  Math.floor(Math.abs(Math.sin(i + 1)) * 0x100000000),
)

export function md5(data: Uint8Array): Uint8Array {
  const bitLen = BigInt(data.length) * 8n
  const padLen = (data.length + 9 + 63) & ~63
  const msg = new Uint8Array(padLen)
  msg.set(data)
  msg[data.length] = 0x80
  const view = new DataView(msg.buffer)
  view.setBigUint64(padLen - 8, bitLen, true)

  let a0 = 0x67452301
  let b0 = 0xefcdab89
  let c0 = 0x98badcfe
  let d0 = 0x10325476

  for (let offset = 0; offset < padLen; offset += 64) {
    const m = new Uint32Array(16)
    for (let i = 0; i < 16; i++) m[i] = view.getUint32(offset + i * 4, true)
    let a = a0
    let b = b0
    let c = c0
    let d = d0
    for (let i = 0; i < 64; i++) {
      let f: number
      let g: number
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
      const nextF = (f + a + md5K[i]! + m[g]!) >>> 0
      a = d
      d = c
      c = b
      b = (b + rotl(nextF, md5S[i]!)) >>> 0
    }
    a0 = (a0 + a) >>> 0
    b0 = (b0 + b) >>> 0
    c0 = (c0 + c) >>> 0
    d0 = (d0 + d) >>> 0
  }

  const out = new Uint8Array(16)
  const ov = new DataView(out.buffer)
  ov.setUint32(0, a0, true)
  ov.setUint32(4, b0, true)
  ov.setUint32(8, c0, true)
  ov.setUint32(12, d0, true)
  return out
}

const hashFns: Record<string, (data: Uint8Array) => Uint8Array> = {
  md5,
  sha1,
  'sha-1': sha1,
  sha256,
  'sha-256': sha256,
}

export function createCrypto() {
  const hashOf = (alg: string): ((data: Uint8Array) => Uint8Array) => {
    const fn = hashFns[alg.toLowerCase()]
    if (!fn) throw new Error('Digest method not supported: ' + alg)
    return fn
  }

  const createHash = (alg: string) => {
    const fn = hashOf(alg)
    const chunks: Uint8Array[] = []
    const api = {
      digest(encoding?: string): NodeBuffer | string {
        const out = wrapBuffer(fn(BufferCtor.concat(chunks)))
        return encoding ? out.toString(encoding) : out
      },
      update(data: string | Uint8Array, inputEncoding = 'utf8') {
        chunks.push(typeof data === 'string' ? encodeString(data, inputEncoding) : data)
        return api
      },
    }
    return api
  }

  const createHmac = (alg: string, key: string | Uint8Array) => {
    const fn = hashOf(alg)
    const blockSize = 64
    let keyBytes = typeof key === 'string' ? encode(key) : key
    if (keyBytes.length > blockSize) keyBytes = fn(keyBytes)
    const padded = new Uint8Array(blockSize)
    padded.set(keyBytes)
    const oKey = new Uint8Array(blockSize)
    const iKey = new Uint8Array(blockSize)
    for (let i = 0; i < blockSize; i++) {
      oKey[i] = padded[i]! ^ 0x5c
      iKey[i] = padded[i]! ^ 0x36
    }
    const chunks: Uint8Array[] = [iKey]
    const api = {
      digest(encoding?: string): NodeBuffer | string {
        const inner = fn(BufferCtor.concat(chunks))
        const outer = wrapBuffer(fn(BufferCtor.concat([oKey, inner])))
        return encoding ? outer.toString(encoding) : outer
      },
      update(data: string | Uint8Array, inputEncoding = 'utf8') {
        chunks.push(typeof data === 'string' ? encodeString(data, inputEncoding) : data)
        return api
      },
    }
    return api
  }

  return {
    createHash,
    createHmac,
    randomBytes(size: number): NodeBuffer {
      const out = new Uint8Array(size)
      crypto.getRandomValues(out)
      return wrapBuffer(out)
    },
    randomFillSync(buf: Uint8Array, offset = 0, size = buf.length - offset): Uint8Array {
      const tmp = new Uint8Array(size)
      crypto.getRandomValues(tmp)
      buf.set(tmp, offset)
      return buf
    },
    randomInt(minOrMax: number, max?: number): number {
      const lo = max === undefined ? 0 : minOrMax
      const hi = max === undefined ? minOrMax : max
      const span = hi - lo
      if (span <= 0) throw new RangeError('max must be greater than min')
      const arr = new Uint32Array(1)
      crypto.getRandomValues(arr)
      return lo + (arr[0]! % span)
    },
    randomUUID: () => crypto.randomUUID(),
    subtle: crypto.subtle,
    timingSafeEqual(a: Uint8Array, b: Uint8Array): boolean {
      if (a.byteLength !== b.byteLength)
        throw new RangeError('Input buffers must have the same byte length')
      let diff = 0
      for (let i = 0; i < a.byteLength; i++) diff |= a[i]! ^ b[i]!
      return diff === 0
    },
    webcrypto: crypto,
  }
}
