const nonAscii = /[\u0080-\uffff]+/g

export function length(value: string): number {
  let total = value.length
  nonAscii.lastIndex = 0
  for (let match = nonAscii.exec(value); match; match = nonAscii.exec(value)) {
    const end = nonAscii.lastIndex
    for (let at = match.index; at < end; at++) {
      const code = value.charCodeAt(at)
      if (code < 0x800) {
        total += 1
        continue
      }
      if (code >= 0xd800 && code < 0xdc00 && at + 1 < end) {
        const next = value.charCodeAt(at + 1)
        if (next >= 0xdc00 && next < 0xe000) {
          total += 2
          at++
          continue
        }
      }
      total += 2
    }
  }
  return total
}

const anyNonAscii = /[\u0080-\uffff]/

export function ascii(value: string): boolean {
  return !anyNonAscii.test(value)
}
