import { installDstHooks } from './hooks.ts'

installDstHooks()

type SeamName = 'lease' | 'memory' | 'egress' | 'relay' | 'planvault' | 'workspace'

function parseArgs(argv: readonly string[]): {
  seeds: number
  singleSeed: number | undefined
  seam: SeamName | 'all'
  verbose: boolean
} {
  let seeds = 500
  let singleSeed: number | undefined
  let seam: SeamName | 'all' = 'all'
  let verbose = false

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
    }
  }
  return { seeds, singleSeed, seam, verbose }
}

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2))
  const [s1, s2, s3, s4, s5, s6] = await Promise.all([
    import('./seam1-lease.ts'),
    import('./seam2-memory.ts'),
    import('./seam3-egress.ts'),
    import('./seam4-relay.ts'),
    import('./seam5-planvault.ts'),
    import('./seam6-workspace.ts'),
  ])

  const seams: {
    name: SeamName
    run: (seed: number) => Promise<{ ops: number; invariants: string[] }>
  }[] = [
    { name: 'lease', run: s1.runSeam1 },
    { name: 'memory', run: s2.runSeam2 },
    { name: 'egress', run: s3.runSeam3 },
    { name: 'relay', run: s4.runSeam4 },
    { name: 'planvault', run: s5.runSeam5 },
    { name: 'workspace', run: s6.runSeam6 },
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

  try {
    for (const entry of selected) {
      const seamStart = performance.now()
      let seamOps = 0
      let invariants: string[] = []
      for (const seed of seedList) {
        try {
          const result = await entry.run(seed)
          seamOps += result.ops
          totalOps += result.ops
          totalRuns++
          if (invariants.length === 0) invariants = result.invariants
        } catch (error) {
          console.error(
            'DST FAILURE in seam=' + entry.name + ' seed=' + seed + ':',
            error instanceof Error ? (error.stack ?? error.message) : String(error),
          )
          console.error('Repro: npm run dst -- --seed ' + seed + ' --seam ' + entry.name)
          process.exitCode = 1
          return
        }
      }
      const elapsedMs = Math.round(performance.now() - seamStart)
      console.log(
        '[PASS] seam=' +
          entry.name.padEnd(10) +
          ' seeds=' +
          seedList.length +
          ' ops=' +
          seamOps +
          ' time=' +
          elapsedMs +
          'ms',
      )
      if (args.verbose) {
        for (const inv of invariants) console.log('       invariant: ' + inv)
      }
    }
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
        ' ops in ' +
        totalMs +
        'ms',
    )
  } finally {
    await s4.closeSeam4Fixture()
  }
}

await main()
