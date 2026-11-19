import { spawnSync } from 'node:child_process'
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  statSync,
} from 'node:fs'
import { createHash } from 'node:crypto'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fingerprint, outputs, repository, root, tag } from './wasm.mjs'

const growthLimit = 1.1
// The repository this fork follows (FORK.md).
const upstream = 'nanocodexyz/nanocode-ts'

const run = (command) => {
  const result = spawnSync(command[0], command.slice(1), { cwd: root, stdio: 'inherit' })
  if (result.error) throw result.error
  if (result.status !== 0) process.exit(result.status ?? 1)
}
const read = (command) =>
  spawnSync(command[0], command.slice(1), { cwd: root, encoding: 'utf8' }).stdout.trim()

if (spawnSync('git', ['diff', '--quiet', 'HEAD'], { cwd: root }).status !== 0) {
  console.error('the checkout has uncommitted changes: commit and push them, then release')
  process.exit(1)
}
// The final-company fork releases from final (RELEASE_BRANCH in .github/workflows/release.yml).
const branch = process.env.RELEASE_BRANCH ?? 'master'
run(['git', 'fetch', 'origin', branch])
const sha = read(['git', 'rev-parse', 'HEAD'])
if (sha !== read(['git', 'rev-parse', 'FETCH_HEAD'])) {
  console.error('release the current pushed ' + branch + ' commit')
  process.exit(1)
}
const short = sha.slice(0, 7)
const print = fingerprint()
const sdk = JSON.parse(readFileSync(join(root, 'sdk-revision.json'), 'utf8')).revision
const scratch = mkdtempSync(join(tmpdir(), 'nanocode-ts-'))

try {
  rmSync(join(root, 'dist'), { recursive: true, force: true })
  run(['npm', 'ci', '--ignore-scripts'])
  const published =
    spawnSync('gh', ['release', 'view', tag(print), '--repo', repository], { stdio: 'ignore' })
      .status === 0
  // Only a WASM build reads ../nanocodex; the workflow checks it out only then.
  if (!published) {
    const nanocode = join(root, '..', 'nanocodex')
    const held = read(['git', '-C', nanocode, 'rev-parse', 'HEAD'])
    // The fork builds the pinned SDK with patches/nanocode applied (FORK.md): take them off to
    // check that the checkout is otherwise clean, then put them back.
    const patches = readdirSync(join(root, 'patches', 'nanocode'))
      .filter((name) => name.endsWith('.patch'))
      .sort()
      .map((name) => join(root, 'patches', 'nanocode', name))
    const unpatched =
      held === sdk &&
      patches
        .toReversed()
        .every(
          (patch) =>
            spawnSync('git', ['-C', nanocode, 'apply', '-R', patch], { stdio: 'inherit' })
              .status === 0,
        )
    if (!unpatched || spawnSync('git', ['-C', nanocode, 'diff', '--quiet', 'HEAD']).status !== 0) {
      console.error(
        '../nanocodex must be a clean checkout of the pinned ' +
          sdk +
          ' with patches/nanocode applied, not ' +
          held,
      )
      process.exit(1)
    }
    for (const patch of patches) run(['git', '-C', nanocode, 'apply', patch])
    run(['node', 'scripts/build.mjs'])
  }
  run(['npm', 'run', 'prepare'])

  // The fork compares with its latest release built against the same SDK, or else upstream's:
  // after a rebase onto a newer SDK, the fork's latest release measures upstream's growth too.
  const against = 'against SDK ' + sdk + ' '
  const sameSdk = (repo) =>
    read([
      'gh',
      'api',
      'repos/' + repo + '/releases?per_page=100',
      '--jq',
      '[.[] | select(.tag_name | startswith("build-")) | select((.body // "") | contains("' +
        against +
        '"))][0].tag_name // ""',
    ])
  const baseline =
    [repository, upstream]
      .map((repo) => ({ repo, tag: sameSdk(repo) }))
      .find((candidate) => candidate.tag !== '') ?? null
  if (baseline == null) {
    console.error(
      'no release of ' +
        repository +
        ' or ' +
        upstream +
        ' built ' +
        against +
        'to compare WASM sizes with',
    )
    process.exit(1)
  }
  const previous = baseline.repo + ' ' + baseline.tag
  const before = join(scratch, baseline.tag)
  mkdirSync(before)
  run([
    'gh',
    'release',
    'download',
    baseline.tag,
    '--repo',
    baseline.repo,
    '--pattern',
    '*.tgz',
    '--dir',
    before,
  ])
  run(['tar', '-xzf', join(before, readdirSync(before)[0]), '-C', before])
  const grown = outputs
    .filter((name) => name.endsWith('.wasm'))
    .filter((name) => {
      const was = statSync(join(before, 'package', 'dist', name), { throwIfNoEntry: false })?.size
      const now = statSync(join(root, 'dist', name)).size
      console.log(
        name + ': ' + (was ?? 'absent') + ' bytes in ' + previous + ', ' + now + ' bytes now',
      )
      return was !== undefined && now > was * growthLimit
    })
  if (grown.length > 0) {
    console.error(
      grown.join(', ') +
        ' grew more than ' +
        Math.round((growthLimit - 1) * 100) +
        '% over ' +
        previous +
        ': find what grew before releasing',
    )
    process.exit(1)
  }

  run(['node', 'scripts/measure-reopen.ts'])
  run(['node', 'scripts/measure-reopen.ts', '--workload', 'uncompacted'])
  run(['node', 'scripts/drill.ts'])

  if (!published) run(['node', 'scripts/publish-wasm.mjs', '--upload'])
  run(['npm', 'run', 'check:types'])
  const tarball = join(scratch, 'nanocode-ts-' + short + '.tgz')
  renameSync(
    join(
      scratch,
      read(['npm', 'pack', '--ignore-scripts', '--silent', '--pack-destination', scratch])
        .split('\n')
        .pop(),
    ),
    tarball,
  )
  run([
    'gh',
    'release',
    'create',
    'build-' + short,
    tarball,
    '--repo',
    repository,
    '--target',
    sha,
    '--title',
    'nanocode-ts ' + short,
    '--notes',
    'Built from ' +
      sha +
      ' against SDK ' +
      sdk +
      ' with WASM build ' +
      print +
      '. Install with `npm install https://github.com/' +
      repository +
      '/releases/download/build-' +
      short +
      '/nanocode-ts-' +
      short +
      '.tgz` or `npm install github:' +
      repository +
      '#' +
      sha +
      '`.\n\n' +
      outputs
        .filter((name) => name.endsWith('.wasm'))
        .map(
          (name) =>
            '- `' +
            name +
            '` sha256 `' +
            createHash('sha256')
              .update(readFileSync(join(root, 'dist', name)))
              .digest('hex') +
            '`',
        )
        .join('\n'),
  ])
} finally {
  rmSync(scratch, { recursive: true, force: true })
}
