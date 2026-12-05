import testWorker, { nanocode } from './cloudflare-worker-runner.worker.ts'

export const SessionRunner = nanocode.SessionRunner

export default {
  fetch(request: Request, env: never, ctx: ExecutionContext) {
    if (new URL(request.url).pathname === '/test/requests')
      return testWorker.fetch(request, env, ctx)
    return nanocode.fetch(request, env, ctx)
  },
}
