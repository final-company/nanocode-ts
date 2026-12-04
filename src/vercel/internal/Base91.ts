const alphabet = Array.from({ length: 94 }, (_, n) => String.fromCharCode(33 + n))
  .filter((char) => char !== '"' && char !== '<' && char !== '\\')
  .join('')

const values = new Int16Array(128).fill(-1)
for (let n = 0; n < alphabet.length; n++) values[alphabet.charCodeAt(n)] = n

export class InvalidCharacterError extends Error {
  readonly index: number
  override name = 'Base91.InvalidCharacterError'

  constructor(index: number) {
    super(`invalid base91 character at ${index}`)
    this.index = index
  }
}

export function decode(text: string): Uint8Array {
  const out = new Uint8Array(Math.ceil((text.length * 14) / 16))
  let bits = 0
  let count = 0
  let length = 0
  let value = -1
  for (let n = 0; n < text.length; n++) {
    const code = text.charCodeAt(n)
    const digit = code < 128 ? values[code]! : -1
    if (digit < 0) throw new InvalidCharacterError(n)
    if (value < 0) {
      value = digit
      continue
    }
    value += digit * 91
    bits |= value << count
    count += (value & 8191) > 88 ? 13 : 14
    do {
      out[length++] = bits & 255
      bits >>= 8
      count -= 8
    } while (count > 7)
    value = -1
  }
  if (value >= 0) out[length++] = (bits | (value << count)) & 255
  return out.subarray(0, length)
}

export function encode(data: Uint8Array): string {
  const out = new Uint8Array(Math.ceil((data.length * 16) / 13) + 2)
  let bits = 0
  let count = 0
  let length = 0
  for (const byte of data) {
    bits |= byte << count
    count += 8
    if (count <= 13) continue
    let value = bits & 8191
    if (value > 88) {
      bits >>= 13
      count -= 13
    } else {
      value = bits & 16383
      bits >>= 14
      count -= 14
    }
    out[length++] = alphabet.charCodeAt(value % 91)
    out[length++] = alphabet.charCodeAt((value / 91) | 0)
  }
  if (count) {
    out[length++] = alphabet.charCodeAt(bits % 91)
    if (count > 7 || bits > 90) out[length++] = alphabet.charCodeAt((bits / 91) | 0)
  }
  let text = ''
  for (let at = 0; at < length; at += 0x8000)
    text += String.fromCharCode(...out.subarray(at, Math.min(length, at + 0x8000)))
  return text
}
