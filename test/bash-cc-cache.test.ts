import assert from 'node:assert/strict'
import { beforeEach, describe, test } from 'node:test'
import { Bash, Cc } from '../src/bash/index.ts'

describe('Cc compilation LRU cache and flags', () => {
  beforeEach(() => {
    Cc.clearCache()
    Cc.setCacheMaxBytes(Cc.DEFAULT_CACHE_MAX_BYTES)
  })

  test('cache hit returns identical bytes and exit code much faster than miss', async () => {
    const bash = await Bash.create()
    await bash.writeFile(
      '/work/main.cc',
      [
        '#include <iostream>',
        '#include <vector>',
        '#include <string>',
        'int main() {',
        '  std::vector<std::string> items{"cache", "works"};',
        '  std::cout << items[0] << "-" << items[1] << "\\n";',
        '  return 0;',
        '}',
        '',
      ].join('\n'),
    )

    // Warm up @yowasp/clang module once with a tiny compile, then clear cache so miss measures compilation.
    await bash.exec('g++ -c -x c++ - -o /work/warm.o <<< "int w(){return 0;}"')
    Cc.clearCache()

    const t0 = performance.now()
    const miss = await bash.exec(
      'g++ -std=c++20 -O2 -Wall -Wextra -Werror /work/main.cc -o /work/app1',
    )
    const missMs = performance.now() - t0
    assert.equal(miss.exitCode, 0, miss.stderr)
    const bytes1 = await bash.fs.read('/work/app1')

    // Re-run identical invocation (even with /work/app1 already on disk, in a fresh shell sharing the cache)
    const bash2 = await Bash.create({ fs: bash.fs })
    const t1 = performance.now()
    const hit = await bash2.exec(
      'g++ -std=c++20 -O2 -Wall -Wextra -Werror /work/main.cc -o /work/app1',
    )
    const hitMs = performance.now() - t1

    assert.equal(hit.exitCode, miss.exitCode)
    assert.equal(hit.stdout, miss.stdout)
    assert.equal(hit.stderr, miss.stderr)
    const bytes2 = await bash2.fs.read('/work/app1')
    assert.deepEqual(bytes2, bytes1)

    const stats = Cc.cacheStats()
    assert.ok(stats.hits >= 1, 'expected at least 1 cache hit, got ' + JSON.stringify(stats))
    assert.ok(
      hitMs < missMs / 5 && hitMs < 100,
      `expected hit (${hitMs.toFixed(2)}ms) to be much faster than miss (${missMs.toFixed(2)}ms)`,
    )

    const ran = await bash2.exec('/work/app1')
    assert.equal(ran.exitCode, 0, ran.stderr)
    assert.equal(ran.stdout, 'cache-works\n')
  })

  test('cache invalidates when source, included header, or flags change', async () => {
    const bash = await Bash.create()
    await bash.writeFile(
      '/work/inc/val.h',
      '#pragma once\n#ifndef BONUS\n#define BONUS 0\n#endif\nstatic inline int get_val() { return 10 + BONUS; }\n',
    )
    await bash.writeFile(
      '/work/prog.cc',
      '#include <cstdio>\n#include "val.h"\nint main() { std::printf("%d\\n", get_val()); return 0; }\n',
    )

    const r1 = await bash.exec('g++ -O2 -I/work/inc /work/prog.cc -o /work/prog && /work/prog')
    assert.equal(r1.exitCode, 0, r1.stderr)
    assert.equal(r1.stdout, '10\n')

    // Change header -> must invalidate and recompile
    await bash.writeFile(
      '/work/inc/val.h',
      '#pragma once\n#ifndef BONUS\n#define BONUS 0\n#endif\nstatic inline int get_val() { return 25 + BONUS; }\n',
    )
    const r2 = await bash.exec('g++ -O2 -I/work/inc /work/prog.cc -o /work/prog && /work/prog')
    assert.equal(r2.exitCode, 0, r2.stderr)
    assert.equal(r2.stdout, '25\n')

    // Change flags (-DBONUS=7) -> must invalidate and recompile
    const r3 = await bash.exec(
      'g++ -O2 -DBONUS=7 -I/work/inc /work/prog.cc -o /work/prog && /work/prog',
    )
    assert.equal(r3.exitCode, 0, r3.stderr)
    assert.equal(r3.stdout, '32\n')

    // Change source file -> must invalidate and recompile
    await bash.writeFile(
      '/work/prog.cc',
      '#include <cstdio>\n#include "val.h"\nint main() { std::printf("%d\\n", get_val() * 2); return 0; }\n',
    )
    const r4 = await bash.exec(
      'g++ -O2 -DBONUS=7 -I/work/inc /work/prog.cc -o /work/prog && /work/prog',
    )
    assert.equal(r4.exitCode, 0, r4.stderr)
    assert.equal(r4.stdout, '64\n')
  })

  test('cache respects memory cap and evicts LRU entries', async () => {
    let calls = 0
    const spyRunner: Cc.Runner = async (req) => {
      calls++
      const outIdx = req.args.indexOf('-o')
      const outPath = outIdx >= 0 ? req.args[outIdx + 1]!.replace(/^\/+/, '') : '__ws/out.o'
      // Return a deterministic 100-byte payload per invocation
      const payload = new Uint8Array(100)
      payload.fill(calls & 0xff)
      return {
        exitCode: 0,
        files: [[outPath, payload]],
        stderr: '',
        stdout: '',
      }
    }

    // Cap at 220 bytes: fits 2 entries (200 bytes), evicts LRU on the 3rd!
    const bash = await Bash.create({
      cc: { cache: { maxBytes: 220 }, run: spyRunner },
    })
    await bash.writeFile('/w/a.c', 'int a(){return 1;}\n')
    await bash.writeFile('/w/b.c', 'int b(){return 2;}\n')
    await bash.writeFile('/w/c.c', 'int c(){return 3;}\n')

    await bash.exec('gcc -c /w/a.c -o /w/a.o')
    await bash.exec('gcc -c /w/b.c -o /w/b.o')
    assert.equal(calls, 2)

    // Touch a.c so b.c becomes LRU
    await bash.exec('gcc -c /w/a.c -o /w/a.o')
    assert.equal(calls, 2, 'a.c should be a cache hit')

    // Insert c.c -> total 300 > 220 -> must evict b.c (LRU), keep a.c and c.c
    await bash.exec('gcc -c /w/c.c -o /w/c.o')
    assert.equal(calls, 3)

    // a.c and c.c must still hit
    await bash.exec('gcc -c /w/a.c -o /w/a.o')
    await bash.exec('gcc -c /w/c.c -o /w/c.o')
    assert.equal(calls, 3, 'a.c and c.c should still be cached')

    // b.c was evicted -> must miss
    await bash.exec('gcc -c /w/b.c -o /w/b.o')
    assert.equal(calls, 4, 'b.c should have been evicted as LRU')
  })

  test('options.cache === false disables caching', async () => {
    let calls = 0
    const spyRunner: Cc.Runner = async (req) => {
      calls++
      const outIdx = req.args.indexOf('-o')
      const outPath = outIdx >= 0 ? req.args[outIdx + 1]!.replace(/^\/+/, '') : '__ws/out.o'
      return { exitCode: 0, files: [[outPath, new Uint8Array([1, 2, 3])]], stderr: '', stdout: '' }
    }

    const bash = await Bash.create({ cc: { cache: false, run: spyRunner } })
    await bash.writeFile('/w/a.c', 'int a(){return 1;}\n')
    await bash.exec('gcc -c /w/a.c -o /w/a.o')
    await bash.exec('gcc -c /w/a.c -o /w/a.o')
    assert.equal(calls, 2)
  })

  test('multi-TU compile+link caches shared TUs across different harnesses and cwds', async () => {
    let calls = 0
    const seenSources: string[] = []
    const realRunner: Cc.Runner = async (req) => {
      calls++
      seenSources.push(req.args.join(' '))
      return Cc.runLocal(req, { cache: false })
    }

    const bash = await Bash.create({ cc: { run: realRunner } })
    await bash.writeFile('/w1/inc/lib.h', 'int lib_fn(int x);\n')
    await bash.writeFile(
      '/w1/src/lib.cc',
      '#include "lib.h"\nint lib_fn(int x) { return x + 10; }\n',
    )
    await bash.writeFile(
      '/w1/h1.cc',
      '#include <cstdio>\n#include "lib.h"\nint main(){ std::printf("%d\\n", lib_fn(1)); return 0; }\n',
    )

    const r1 = await bash.exec('cd /w1 && g++ -std=c++20 -O2 -I inc src/lib.cc h1.cc -o h1 && ./h1')
    assert.equal(r1.exitCode, 0, r1.stderr)
    assert.equal(r1.stdout, '11\n')
    const callsAfterFirst = calls

    // Different worker temp directory (/w2) with identical src/lib.cc + inc/lib.h, different harness h2.cc
    await bash.writeFile('/w2/inc/lib.h', 'int lib_fn(int x);\n')
    await bash.writeFile(
      '/w2/src/lib.cc',
      '#include "lib.h"\nint lib_fn(int x) { return x + 10; }\n',
    )
    await bash.writeFile(
      '/w2/h2.cc',
      '#include <cstdio>\n#include "lib.h"\nint main(){ std::printf("%d\\n", lib_fn(2)); return 0; }\n',
    )

    const r2 = await bash.exec('cd /w2 && g++ -std=c++20 -O2 -I inc src/lib.cc h2.cc -o h2 && ./h2')
    assert.equal(r2.exitCode, 0, r2.stderr)
    assert.equal(r2.stdout, '12\n')
    // Only h2.cc compile + link should invoke runner (src/lib.cc MUST hit the cache!)
    assert.equal(
      calls - callsAfterFirst,
      2,
      'expected only h2.cc compile + link (2 calls), got: ' +
        seenSources.slice(callsAfterFirst).join(' | '),
    )
  })

  test('handles common TB 4.1 C++ flags, depfiles, -Wl, and multi-file -c', async () => {
    const bash = await Bash.create()
    await bash.writeFile('/p/inc/hdr.h', '#pragma once\n#define VAL 42\n')
    await bash.writeFile('/p/a.cc', '#include "hdr.h"\nint a() { return VAL; }\n')
    await bash.writeFile(
      '/p/b.cc',
      '#include <cmath>\n#include <cstdio>\nint a();\nint main() { std::printf("%d\\n", a() + (int)std::sqrt(9.0)); return 0; }\n',
    )

    // -MMD -MP -MF (joined -MF/p/a.d) with -I inc, -D, -U, -g0, -O2, -Wall -Wextra -Werror
    const dep = await bash.exec(
      'cd /p && g++ -std=c++20 -O2 -g0 -Wall -Wextra -Werror -I inc -DFOO=1 -UFOO -MMD -MP -MF/p/a.d -c a.cc -o a.o',
    )
    assert.equal(dep.exitCode, 0, dep.stderr)
    const depText = new TextDecoder().decode(await bash.fs.read('/p/a.d'))
    assert.ok(!depText.includes('__ws'), 'depfile leaked __ws prefix: ' + depText)
    assert.ok(depText.includes('/p/a.cc') && depText.includes('/p/inc/hdr.h'), depText)

    // -isystem with -MD -MF (spaced) also works and emits clean paths
    const sysDep = await bash.exec(
      'cd /p && g++ -std=c++20 -O0 -isystem inc -MD -MP -MF /p/a_sys.d -c a.cc -o a_sys.o',
    )
    assert.equal(sysDep.exitCode, 0, sysDep.stderr)
    const sysDepText = new TextDecoder().decode(await bash.fs.read('/p/a_sys.d'))
    assert.ok(!sysDepText.includes('__ws'), 'sys depfile leaked __ws prefix: ' + sysDepText)
    assert.ok(sysDepText.includes('/p/inc/hdr.h'), sysDepText)

    // Multi-file -c without -o
    const multiC = await bash.exec(
      'cd /p && rm -f a.o b.o && g++ -std=c++20 -O1 -Iinc -c a.cc b.cc',
    )
    assert.equal(multiC.exitCode, 0, multiC.stderr)
    assert.ok(await bash.fs.stat('/p/a.o'))
    assert.ok(await bash.fs.stat('/p/b.o'))

    // Link with Linux-style flags: -pthread, -lm, -l dl, -lrt, -static, -Wl,--start-group/--end-group/--hash-style/--no-undefined
    const link = await bash.exec(
      'cd /p && g++ -O3 -pthread -static -Wl,--start-group -Wl,--hash-style=gnu -Wl,--no-undefined -Wl,--gc-sections a.o b.o -lm -l dl -lrt -Wl,--end-group -o app && ./app',
    )
    assert.equal(link.exitCode, 0, link.stderr)
    assert.equal(link.stdout, '45\n')
  })
})
