import { WorkerEntrypoint } from 'cloudflare:workers'
import { PythonSci } from '../src/bash/index.ts'
import type { SciRequest, Spawn } from '../src/bash/Python.ts'
import image from '../dist/python.data'
import python from '../dist/python.wasm'

// python3 for another Worker: run takes the request and the caller's spawn, a function stub that
// runs the commands the script starts back in the caller.
export class Python extends WorkerEntrypoint {
  run(request: SciRequest, spawn?: Spawn) {
    return PythonSci.run(request, { data: new Uint8Array(image), module: python, spawn })
  }
}

export default { fetch: () => new Response('python') }
