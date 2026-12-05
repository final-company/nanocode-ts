import assert from 'node:assert/strict'
import * as Fs from 'node:fs/promises'
import * as Path from 'node:path'
import { describe, test } from 'node:test'
import { Bash, MemoryFileSystem, PythonWheels } from '../src/bash/index.ts'

async function makeShell() {
  const wasmPath = Path.resolve('dist/python.wasm')
  const dataPath = Path.resolve('dist/python.data')
  const wasmBytes = await Fs.readFile(wasmPath).catch(() => undefined)
  const dataBytes = await Fs.readFile(dataPath).catch(() => undefined)
  const fs = MemoryFileSystem.create()
  if (!wasmBytes || !dataBytes) return Bash.create({ fs })
  const mod = await WebAssembly.compile(new Uint8Array(wasmBytes))
  const data = new Uint8Array(dataBytes)
  return Bash.create({
    fs,
    python: {
      data: () => Promise.resolve(data),
      module: () => Promise.resolve(mod),
    },
  })
}

describe('python shims', () => {
  test('registers psutil and rtree in defaultProvidedPackages', () => {
    assert.equal(PythonWheels.defaultProvidedPackages.has('psutil'), true)
    assert.equal(PythonWheels.defaultProvidedPackages.has('rtree'), true)
  })

  test('exposes urllib3 ssl constants, psutil, and rtree', async () => {
    const shell = await makeShell()
    const result = await shell.exec(`python3 -c '
import ssl
from ssl import (
    CERT_REQUIRED,
    HAS_NEVER_CHECK_COMMON_NAME,
    OP_NO_COMPRESSION,
    OP_NO_TICKET,
    OPENSSL_VERSION,
    PROTOCOL_TLS,
    PROTOCOL_TLS_CLIENT,
    VERIFY_X509_PARTIAL_CHAIN,
    VERIFY_X509_STRICT,
    OP_NO_SSLv2,
    OP_NO_SSLv3,
    SSLContext,
    TLSVersion,
)
ctx = SSLContext(PROTOCOL_TLS_CLIENT)
assert hasattr(ctx, "hostname_checks_common_name")

import psutil
proc = psutil.Process()
assert proc.memory_info().rss > 0
assert proc.children(recursive=True) == []
assert psutil.virtual_memory().total > 0

import rtree
idx = rtree.index.Index()
idx.insert(1, (0, 0, 10, 10), obj="a")
idx.insert(2, (20, 20, 30, 30), obj="b")
assert list(idx.intersection((5, 5, 15, 15))) == [1]
assert list(idx.nearest((21, 21), 1)) == [2]
assert idx.count((0, 0, 25, 25)) == 2
idx.delete(1, (0, 0, 10, 10))
assert len(idx) == 1
print("OK")
'`)
    assert.equal(result.exitCode, 0, result.stderr)
    assert.match(result.stdout, /OK/)
  })

  test('pytest emits junitxml with classname.name and supports unittest.TestCase', async () => {
    const shell = await makeShell()
    const result = await shell.exec(`mkdir -p /app/tests && cat > /app/tests/test_calc.py << 'PY'
import pytest
import unittest

def test_add():
    assert 2 + 2 == 4

@pytest.mark.parametrize("x", [1, 2])
def test_param(x):
    assert x > 0

class TestMath(unittest.TestCase):
    def setUp(self):
        self.base = 10

    def test_mul(self):
        self.assertEqual(self.base * 3, 30)
PY
cd /app && pytest --junitxml=/tmp/junit.xml tests/test_calc.py && cat /tmp/junit.xml
`)
    assert.equal(result.exitCode, 0, result.stderr)
    assert.match(result.stdout, /4 passed, 0 failed, 0 skipped/)
    assert.match(result.stdout, /classname="tests\.test_calc" name="test_add"/)
    assert.match(result.stdout, /classname="tests\.test_calc" name="test_param\[0\]"/)
    assert.match(result.stdout, /classname="tests\.test_calc\.TestMath" name="test_mul"/)
  })

  test('pytest reads PYTEST_ADDOPTS and sitecustomize loads .pth entries', async () => {
    const shell = await makeShell()
    const result = await shell.exec(
      'mkdir -p /repo/mypkg /repo/tests /usr/local/lib/python3.14/site-packages && printf "VALUE = 7\\n" > /repo/mypkg/__init__.py && printf "/repo\\n" > /usr/local/lib/python3.14/site-packages/_editable.pth && printf "import mypkg\\ndef test_val():\\n    assert mypkg.VALUE == 7\\n" > /repo/tests/test_pth.py && cd /repo && PYTEST_ADDOPTS="--junitxml=/tmp/addopts.xml" pytest tests/test_pth.py && cat /tmp/addopts.xml',
    )
    assert.equal(result.exitCode, 0, result.stderr)
    assert.match(result.stdout, /classname="tests\.test_pth" name="test_val"/)
  })
})
