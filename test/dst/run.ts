import * as crypto from 'node:crypto'
import { DeterministicEnv } from './sim.ts'
import { installDstHooks } from './hooks.ts'

installDstHooks()

type SeamName =
  | 'lease'
  | 'memory'
  | 'egress'
  | 'relay'
  | 'planvault'
  | 'workspace'
  | 'wire-egress'
  | 'wire-parity'
  | 'cross-provider'
  | 'isolate-oom'
  | 'pool-egress'

function parseArgs(argv: readonly string[]): {
  seeds: number
  singleSeed: number | undefined
  seam: SeamName | 'all'
  verbose: boolean
  timing: boolean
} {
  let seeds = 500
  let singleSeed: number | undefined
  let seam: SeamName | 'all' = 'all'
  let verbose = false
  let timing = false

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]
    if (arg === '--seeds' && argv[i + 1]) {
      seeds = Number(argv[++i])
    } else if (arg === '--seed' && argv[i + 1]) {
      singleSeed = Number(argv[++i])
    } else if (arg === '--seam' && argv[i + 1]) {
      seam = argv[++i] as SeamName | 'all'
    } else if (arg === '--verbose') {
      verbose = true
    } else if (arg === '--timing') {
      timing = true
    }
  }
  return { seeds, singleSeed, seam, verbose, timing }
}

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2))
  const [s1, s2, s3, s4, s5, s6, s7, s8, s9, s10, s11] = await Promise.all([
    import('./seam1-lease.ts'),
    import('./seam2-memory.ts'),
    import('./seam3-egress.ts'),
    import('./seam4-relay.ts'),
    import('./seam5-planvault.ts'),
    import('./seam6-workspace.ts'),
    import('./seam7-wire-egress.ts'),
    import('./seam8-wire-parity.ts'),
    import('./seam9-cross-provider.ts'),
    import('./seam10-isolate-oom.ts'),
    import('./seam11-pool-egress.ts'),
  ])

  const seams: {
    name: SeamName
    salt: number
    run: (seed: number) => Promise<{ ops: number; invariants: string[]; digest?: string }>
  }[] = [
    { name: 'lease', salt: 1, run: s1.runSeam1 },
    { name: 'memory', salt: 2, run: s2.runSeam2 },
    { name: 'egress', salt: 3, run: s3.runSeam3 },
    { name: 'relay', salt: 4, run: s4.runSeam4 },
    { name: 'planvault', salt: 5, run: s5.runSeam5 },
    { name: 'workspace', salt: 6, run: s6.runSeam6 },
    { name: 'wire-egress', salt: 7, run: s7.runSeam7 },
    { name: 'wire-parity', salt: 8, run: s8.runSeam8 },
    { name: 'cross-provider', salt: 9, run: s9.runSeam9 },
    { name: 'isolate-oom', salt: 10, run: s10.runSeam10 },
    { name: 'pool-egress', salt: 11, run: s11.runSeam11 },
  ]

  const selected = args.seam === 'all' ? seams : seams.filter((entry) => entry.name === args.seam)
  if (selected.length === 0) {
    console.error('Unknown seam:', args.seam)
    process.exit(1)
  }

  const seedList =
    args.singleSeed !== undefined
      ? [args.singleSeed]
      : Array.from({ length: args.seeds }, (_, idx) => idx + 1)

  const startedAt = performance.now()
  let totalOps = 0
  let totalRuns = 0
  const overallHash = crypto.createHash('sha256')

  try {
    for (const entry of selected) {
      const seamStart = performance.now()
      let seamOps = 0
      let invariants: string[] = []
      const seamHash = crypto.createHash('sha256')
      for (const seed of seedList) {
        const det = new DeterministicEnv(seed * 1009 + entry.salt * 31)
        det.install()
        try {
          const result = await entry.run(seed)
          seamOps += result.ops
          totalOps += result.ops
          totalRuns++
          seamHash.update(
            JSON.stringify({ seed, ops: result.ops, digest: result.digest ?? '' }) + '\n',
          )
          if (invariants.length === 0) invariants = result.invariants
        } catch (error) {
          console.error(
            'DST FAILURE in seam=' + entry.name + ' seed=' + seed + ':',
            error instanceof Error ? (error.stack ?? error.message) : String(error),
          )
          console.error('Repro: npm run dst -- --seed ' + seed + ' --seam ' + entry.name)
          process.exitCode = 1
          return
        } finally {
          det.restore()
        }
      }
      const seamTrace = seamHash.digest('hex').slice(0, 12)
      overallHash.update(entry.name + ':' + seamTrace + '\n')
      const elapsedMs = Math.round(performance.now() - seamStart)
      console.log(
        '[PASS] seam=' +
          entry.name.padEnd(10) +
          ' seeds=' +
          seedList.length +
          ' ops=' +
          seamOps +
          ' trace=' +
          seamTrace +
          (args.timing ? ' time=' + elapsedMs + 'ms' : ''),
      )
      if (args.verbose) {
        for (const inv of invariants) console.log('       invariant: ' + inv)
      }
    }
    const overallTrace = overallHash.digest('hex').slice(0, 12)
    const totalMs = Math.round(performance.now() - startedAt)
    console.log(
      'DST PASSED: ' +
        selected.length +
        ' seams x ' +
        seedList.length +
        ' seeds = ' +
        totalRuns +
        ' runs, ' +
        totalOps +
        ' ops trace=' +
        overallTrace +
        (args.timing ? ' in ' + totalMs + 'ms' : ''),
    )
  } finally {
    await s4.closeSeam4Fixture()
  }
}

await main()
