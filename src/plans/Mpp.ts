export function adaptiveMaxTokens(options: adaptiveMaxTokens.Options): number {
  const raw =
    typeof options.requested === 'number' &&
    Number.isFinite(options.requested) &&
    options.requested > 0
      ? Math.floor(options.requested)
      : options.defaultMaxTokens
  const capped = Math.min(raw, options.defaultMaxTokens)
  const available = options.availableMicro

  if (available === undefined) return capped
  if (available >= options.lowBalanceMicro) return capped
  if (available <= 0n) return options.minMaxTokens

  const span = capped - options.minMaxTokens
  if (span <= 0) return options.minMaxTokens

  const scaled = options.minMaxTokens + Number((BigInt(span) * available) / options.lowBalanceMicro)
  return Math.max(options.minMaxTokens, Math.min(capped, scaled))
}

export declare namespace adaptiveMaxTokens {
  type Options = {
    readonly availableMicro: bigint | undefined
    readonly defaultMaxTokens: number
    readonly lowBalanceMicro: bigint
    readonly minMaxTokens: number
    readonly requested: unknown
  }
}

export function isPaymentError(message: string): boolean {
  return /challenge|payment|402|insufficient|balance|funds|method found|maxDeposit|max.?deposit|deposit|voucher|channel/i.test(
    message,
  )
}

export function mergeChannel(existing: string | null, incoming: string): string {
  if (!existing) return incoming

  return (() => {
    try {
      const prev = JSON.parse(existing) as Record<string, unknown>
      const next = JSON.parse(incoming) as Record<string, unknown>
      if (!prev || !next || typeof prev !== 'object' || typeof next !== 'object') return incoming
      if (typeof prev['channelId'] !== 'string' || prev['channelId'] !== next['channelId'])
        return incoming

      const prevCum = parseBig(prev['cumulativeAmount'])
      const nextCum = parseBig(next['cumulativeAmount'])
      const prevDep = parseBig(prev['deposit'])
      const nextDep = parseBig(next['deposit'])
      const bestCum =
        prevCum !== null && nextCum !== null
          ? prevCum > nextCum
            ? prevCum
            : nextCum
          : (nextCum ?? prevCum)
      const bestDep =
        prevDep !== null && nextDep !== null
          ? prevDep > nextDep
            ? prevDep
            : nextDep
          : (nextDep ?? prevDep)

      return JSON.stringify({
        ...next,
        ...(bestCum !== null ? { cumulativeAmount: String(bestCum) } : {}),
        ...(bestDep !== null ? { deposit: String(bestDep) } : {}),
      })
    } catch {
      return incoming
    }
  })()
}

function parseBig(raw: unknown): bigint | null {
  if (typeof raw !== 'string' || !raw) return null
  try {
    return BigInt(raw)
  } catch {
    return null
  }
}
