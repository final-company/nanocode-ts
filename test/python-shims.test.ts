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
    assert.match(result.stdout, /classname="tests\.test_calc" name="test_param\[1\]"/)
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

  test('lxml HTMLParser and XMLParser support feed/close target callbacks and ParserError', async () => {
    const shell = await makeShell()
    const result = await shell.exec(`python3 - << 'PY'
from lxml import etree
assert issubclass(etree.XMLSyntaxError, etree.ParserError)
events = []
class Target:
    def start(self, tag, attrib, nsmap={}): events.append(("start", tag, dict(attrib)))
    def end(self, tag): events.append(("end", tag))
    def data(self, text): events.append(("data", text))
    def comment(self, text): events.append(("comment", text))
    def close(self): return list(events)
hp = etree.HTMLParser(target=Target(), recover=True)
hp.feed(b'<div id="x"><br><p>hi</p><!--c--></div>')
out = hp.close()
assert ("start", "div", {"id": "x"}) in out
assert ("end", "br") in out
assert ("data", "hi") in out
assert ("comment", "c") in out
assert out[-1] == ("end", "div")
events.clear()
xp = etree.XMLParser(target=Target(), recover=True)
xp.feed('<root a="1"><child>ok</child></root>')
xout = xp.close()
assert ("start", "root", {"a": "1"}) in xout
assert ("data", "ok") in xout
assert xout[-1] == ("end", "root")
print("LXML_FEED_OK")
PY`)
    assert.equal(result.exitCode, 0, result.stderr)
    assert.match(result.stdout, /LXML_FEED_OK/)
  })
  test('scipy.stats supports ks_2samp mode alias and energy_distance', async () => {
    const shell = await makeShell()
    const result = await shell.exec(`python3 -c '
from scipy import stats
r1 = stats.ks_2samp([1, 2, 3, 4], [2, 3, 4, 5], mode="exact")
r2 = stats.ks_2samp([1, 2, 3, 4], [2, 3, 4, 5], method="exact")
assert abs(r1.statistic - r2.statistic) < 1e-12
assert abs(r1.pvalue - r2.pvalue) < 1e-12
d0 = stats.energy_distance([0, 1, 2], [0, 1, 2])
d1 = stats.energy_distance([0, 1], [2, 3])
assert abs(d0) < 1e-12 and d1 > 1.0
print("SCIPY_OK")
'`)
    assert.equal(result.exitCode, 0, result.stderr)
    assert.match(result.stdout, /SCIPY_OK/)
  })

  test('pytest awaits async tests, provides doctest_namespace, and continues past collection errors', async () => {
    const shell = await makeShell()
    const result =
      await shell.exec(`mkdir -p /app/tsuite && cat > /app/tsuite/test_broken.py << 'PY'
raise RuntimeError("missing optional submodule")
PY
cat > /app/tsuite/test_good.py << 'PY'
async def test_async_ok():
    assert 1 + 1 == 2
def test_doctest_ns(doctest_namespace):
    assert isinstance(doctest_namespace, dict)
PY
cd /app && pytest --junitxml=/tmp/suite.xml tsuite ; echo EXIT=$? ; cat /tmp/suite.xml`)
    assert.match(result.stdout, /2 passed, 1 failed, 0 skipped/)
    assert.match(result.stdout, /name="test_async_ok"/)
    assert.match(result.stdout, /name="test_doctest_ns"/)
  })
})
