# final-company/nanocode-ts

Final's fork of [nanocodexyz/nanocode-ts](https://github.com/nanocodexyz/nanocode-ts). The `final`
branch (the default) is upstream `master` with a few commits on top, rebased onto each new upstream
`master`. Final's agent-harness-workers install it from this repository's `build-<short sha>`
releases.

Until 2026-11-13 this fork dropped upstream's `6cbf34b` ("run every session in code mode only") and
cherry-picked every other upstream commit onto `1bffe70`. Upstream's `01232e8` (2026-11-04) made
`config.code_mode` an opt-out again (`code_mode: config.code_mode ?? !state.remote`), and Final's
sessions pass `code_mode: false`, so `final` now follows upstream. The old branch is kept as
`final-cherry-picked`.

## What differs from upstream

- `RuntimeOptions.tools.recover` lets the host answer a host-tool call a runtime reset
  interrupted, with `{ result }`, `{ error }` or `null` to keep the SDK's unknown-outcome answer.
  `src/wasm/tools.rs` implements the Rust SDK's `ToolRecovery` through a `tool_recover` bridge op
  for every non-wire host tool, `src/wasm.rs` installs it on the session's tool sets, and
  `src/AgentRuntime.ts` and `src/Contracts.ts` carry the callback. The SDK sets no timeout on it;
  the host bounds its own wait. `DECISIONS.md` describes it. Final uses it to re-attach exec calls
  across a Durable Object reset, to recover MCP calls, and to ask an interrupted approval again.
- `patches/nanocode/` holds SDK changes this fork applies to the checkout of `sdk-revision.json`
  until upstream takes them. `0001-claude-shutdown-leaves-calls-to-tool-recovery.patch`
  ([nanocodexyz/nanocode#1250](https://github.com/nanocodexyz/nanocode/pull/1250), closed
  unmerged; re-exported for nanocode 4434efa): since nanocode
  9708674f4 made `Runtime::shutdown` durable, a Claude host tool call stopped by a graceful shutdown
  kept an `outcome unknown` receipt and never reached `tools.recover`; with a `ToolRecovery`
  installed, the call now stays admitted for the next runtime.
  `0002-gates-reconcile-recovers-calls-through-the-host.patch` adds `Tools::recover_call`, which
  passes the call id: the gate log resolves the calls it finds unresolved when it opens, before a
  backend could reach `ToolRecovery`, so without it such a call read as `outcome unknown`.
  `src/wasm/gates.rs` answers it through the same `tool_recover` bridge op (`HostTools`, set up by
  `src/wasm.rs` before the session's log opens). The release workflow applies every
  patch, and `scripts/wasm.mjs` fingerprints them. Before a local `node scripts/build.mjs`, apply
  them in `../nanocodex` with `git apply ../nanocode-ts/patches/nanocode/*.patch`.
- `scripts/wasm.mjs` publishes and downloads WASM builds from this repository, and
  `.github/workflows/release.yml` runs `scripts/release.mjs` on every push to `final` (upstream
  releases by hand). Its WASM size check compares with the fork's latest release built against
  the same SDK revision, or else upstream's, so a rebase onto a newer SDK measures only the fork's
  own growth.

Apart from `patches/nanocode/`, the Rust SDK is not patched: the bridge only uses its public
`ToolRecovery` hook and the `tool_recovery` tool-set builder. If an upstream SDK change removes
either, or upstream makes Code Mode mandatory again, the fork no longer works by rebasing alone;
stop and decide what to do.

## Syncing with upstream

```sh
git remote add upstream https://github.com/nanocodexyz/nanocode-ts.git  # once
git fetch upstream
git checkout final && git pull
git log --oneline --reverse final..upstream/master   # what will come in
git rebase upstream/master
```

Conflicts are in the commits above: keep the `tools.recover` bridge and the release settings, and
take upstream's change otherwise. Read `DECISIONS.md` for what came in, especially entries that say
"Breaks": the SDK migrates session storage forward only, and some changes (the `OneLog` turn log of
2026-11-12) leave sessions stored before them empty.

The `style: format with vite-plus 1.9` commit only reformats upstream files for the formatter of
the newer vite-plus the fork pins (its own alerts): drop it when rebasing, and run
`npx vp check --fix` and commit the result again if `vp check` still fails.

Check that every patch in `patches/nanocode/` still applies to the new `sdk-revision.json`
(`git -C ../nanocodex apply --check ../nanocode-ts/patches/nanocode/*.patch`). Delete a patch
once the pinned SDK includes its upstream change; re-export one that no longer applies.

Then run `npm ci --ignore-scripts`, `npm run check:types`, and push with `--force-with-lease`. The
release workflow publishes `build-<short sha>` with `nanocode-ts-<short sha>.tgz`, building the WASM
first when its sources changed (up to an hour). Every release stays installable after later
force-pushes, because its tag keeps its commit.
