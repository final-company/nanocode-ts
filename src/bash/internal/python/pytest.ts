export const files: Record<string, string> = {
  'pytest/__init__.py': String.raw`import contextlib
import fnmatch
import importlib
import importlib.util
import inspect
import io
import json
import math
import os
import pathlib
import re
import shlex
import shutil
import sys
import tempfile
import time
import traceback
import warnings
import xml.etree.ElementTree as ET

__version__ = "9.1.1"


class Skipped(BaseException):
    pass


class Failed(AssertionError):
    pass


class Exit(BaseException):
    def __init__(self, msg="", returncode=0):
        super().__init__(msg)
        self.msg = msg
        self.returncode = returncode


class _Param:
    def __init__(self, *values, id=None, marks=()):
        self.values = values
        self.id = id
        self.marks = marks if isinstance(marks, (list, tuple)) else (marks,)


def param(*values, id=None, marks=()):
    return _Param(*values, id=id, marks=marks)


def importorskip(modname, minversion=None, reason=None):
    try:
        return importlib.import_module(modname)
    except ImportError:
        raise Skipped(reason or f"could not import {modname!r}")


class _Approx:
    def __init__(self, expected, rel=1e-6, abs=1e-12, nan_ok=False):
        self.expected = expected
        self.rel = rel
        self.abs = abs
        self.nan_ok = nan_ok

    def __eq__(self, actual):
        exp = self.expected
        if hasattr(exp, "tolist"):
            exp = exp.tolist()
        if hasattr(actual, "tolist"):
            actual = actual.tolist()
        if isinstance(exp, (list, tuple)) and isinstance(actual, (list, tuple)):
            return len(exp) == len(actual) and all(
                _Approx(a, self.rel, self.abs, self.nan_ok) == b for a, b in zip(exp, actual)
            )
        if isinstance(exp, dict) and isinstance(actual, dict):
            return set(exp) == set(actual) and all(
                _Approx(exp[k], self.rel, self.abs, self.nan_ok) == actual[k] for k in exp
            )
        try:
            fe = float(exp)
            fa = float(actual)
            if math.isnan(fe) and math.isnan(fa):
                return bool(self.nan_ok)
            if fe == fa:
                return True
            tol = max(self.abs, self.rel * abs(fe))
            return math.fabs(fa - fe) <= tol
        except Exception:
            return False

    def __repr__(self):
        return f"approx({self.expected!r})"


def approx(expected, rel=1e-6, abs=1e-12, nan_ok=False):
    return _Approx(expected, rel=rel, abs=abs, nan_ok=nan_ok)


def skip(reason=""):
    raise Skipped(reason)


def fail(reason=""):
    raise Failed(reason)


def xfail(reason=""):
    raise Skipped("xfail: " + str(reason))


def exit(reason="", returncode=0):
    raise Exit(reason, returncode=returncode)


class _ExcInfo:
    def __init__(self):
        self.type = None
        self.value = None
        self.tb = None

    def match(self, regexp):
        if self.value is None:
            return False
        if not re.search(regexp, str(self.value)):
            raise AssertionError(f"Regex {regexp!r} did not match {str(self.value)!r}")
        return True


@contextlib.contextmanager
def raises(expected, *, match=None):
    info = _ExcInfo()
    try:
        yield info
    except expected as err:
        info.type = type(err)
        info.value = err
        info.tb = err.__traceback__
        if match is not None and not re.search(match, str(err)):
            raise AssertionError(f"Regex {match!r} did not match {str(err)!r}")
        return
    raise AssertionError(f"DID NOT RAISE {expected}")


@contextlib.contextmanager
def warns(expected_warning=Warning, *, match=None):
    with warnings.catch_warnings(record=True) as record:
        warnings.simplefilter("always")
        yield record
    if expected_warning is None:
        return
    matched = [
        w for w in record
        if issubclass(w.category, expected_warning)
        and (match is None or re.search(match, str(w.message)))
    ]
    if not matched:
        raise AssertionError(f"DID NOT WARN {expected_warning}")


def fixture(fn=None, **kwargs):
    def wrap(f):
        f._pytest_fixture = True
        f._pytest_scope = kwargs.get("scope", "function")
        f._pytest_autouse = bool(kwargs.get("autouse", False))
        f._pytest_fixture_params = kwargs.get("params", None)
        f._pytest_fixture_name = kwargs.get("name", None)
        return f

    return wrap(fn) if callable(fn) else wrap


class _Mark:
    def parametrize(self, argnames, argvalues, ids=None, **kwargs):
        names = (
            [n.strip() for n in argnames.split(",") if n.strip()]
            if isinstance(argnames, str)
            else list(argnames)
        )

        def deco(fn):
            existing = list(getattr(fn, "_pytest_params", []))
            existing.append((names, list(argvalues), ids))
            fn._pytest_params = existing
            return fn

        return deco

    def skip(self, reason=""):
        def deco(fn):
            fn._pytest_skip = reason or "skipped"
            return fn

        return deco

    def skipif(self, condition, reason=""):
        def deco(fn):
            if condition:
                fn._pytest_skip = reason or "skipped"
            return fn

        return deco

    def xfail(self, condition=True, reason="", strict=False, **kwargs):
        def deco(fn):
            if callable(condition):
                condition._pytest_xfail = (True, reason, strict)
                return condition
            fn._pytest_xfail = (bool(condition), reason, strict)
            return fn

        return deco

    def usefixtures(self, *names):
        def deco(fn):
            existing = list(getattr(fn, "_pytest_usefixtures", []))
            existing.extend(names)
            fn._pytest_usefixtures = existing
            return fn

        return deco

    def __getattr__(self, name):
        def marker(*args, **kwargs):
            if len(args) == 1 and callable(args[0]) and not kwargs:
                return args[0]
            return lambda fn: fn

        return marker


mark = _Mark()


class _MonkeyPatch:
    def __init__(self):
        self._undo = []

    def setattr(self, target, name, value=..., raising=True):
        if value is ... and isinstance(target, str):
            mod_name, attr_name = target.rsplit(".", 1)
            target = importlib.import_module(mod_name)
            value = name
            name = attr_name
        had = hasattr(target, name)
        if not had and raising:
            raise AttributeError(f"{target!r} has no attribute {name!r}")
        old = getattr(target, name, None)
        setattr(target, name, value)
        self._undo.append(
            lambda: setattr(target, name, old) if had else delattr(target, name)
        )

    def delattr(self, target, name, raising=True):
        if not hasattr(target, name):
            if raising:
                raise AttributeError(name)
            return
        old = getattr(target, name)
        delattr(target, name)
        self._undo.append(lambda: setattr(target, name, old))

    def setitem(self, dic, name, value):
        had = name in dic
        old = dic.get(name)
        dic[name] = value
        self._undo.append(
            lambda: dic.__setitem__(name, old) if had else dic.pop(name, None)
        )

    def delitem(self, dic, name, raising=True):
        if name not in dic:
            if raising:
                raise KeyError(name)
            return
        old = dic.pop(name)
        self._undo.append(lambda: dic.__setitem__(name, old))

    def setenv(self, name, value, prepend=None):
        old = os.environ.get(name)
        if prepend and old:
            os.environ[name] = str(value) + prepend + old
        else:
            os.environ[name] = str(value)
        self._undo.append(
            lambda: os.environ.__setitem__(name, old)
            if old is not None
            else os.environ.pop(name, None)
        )

    def delenv(self, name, raising=True):
        old = os.environ.get(name)
        if old is None and raising:
            raise KeyError(name)
        os.environ.pop(name, None)
        self._undo.append(
            lambda: os.environ.__setitem__(name, old) if old is not None else None
        )

    def chdir(self, path):
        old = os.getcwd()
        os.chdir(str(path))
        self._undo.append(lambda: os.chdir(old))

    def syspath_prepend(self, path):
        old = list(sys.path)
        sys.path.insert(0, str(path))
        self._undo.append(lambda: sys.path.__setitem__(slice(None), old))

    def undo(self):
        for fn in reversed(self._undo):
            try:
                fn()
            except Exception:
                pass
        self._undo.clear()


class _Capsys:
    def __init__(self):
        self._orig_out = sys.stdout
        self._orig_err = sys.stderr
        self._out = io.StringIO()
        self._err = io.StringIO()
        sys.stdout = self._out
        sys.stderr = self._err

    def readouterr(self):
        out = self._out.getvalue()
        err = self._err.getvalue()
        self._out = io.StringIO()
        self._err = io.StringIO()
        sys.stdout = self._out
        sys.stderr = self._err
        return type("CaptureResult", (), {"out": out, "err": err})()

    def close(self):
        sys.stdout = self._orig_out
        sys.stderr = self._orig_err


def _discover_files(targets):
    found = []
    for target in targets or ["."]:
        node_filter = None
        if "::" in target:
            file_part, node_filter = target.split("::", 1)
            p = pathlib.Path(file_part)
            if p.is_file():
                found.append((p, node_filter))
            continue
        p = pathlib.Path(target)
        if p.is_file():
            found.append((p, None))
        elif p.is_dir():
            for root, dirs, files in os.walk(p):
                dirs[:] = sorted(d for d in dirs if d not in ("__pycache__", ".git", ".pytest_cache"))
                for name in sorted(files):
                    if fnmatch.fnmatch(name, "test_*.py") or fnmatch.fnmatch(name, "*_test.py"):
                        found.append((pathlib.Path(root) / name, None))
    return found


def _load_conftests(path):
    fixtures = {}
    hooks = []
    ancestors = list(reversed([path.resolve().parent, *path.resolve().parent.parents]))
    for folder in ancestors:
        cf = folder / "conftest.py"
        if not cf.is_file():
            continue
        mname = "pytest_conftest_" + str(abs(hash(str(cf))))
        if mname in sys.modules:
            mod = sys.modules[mname]
        else:
            spec = importlib.util.spec_from_file_location(mname, str(cf))
            mod = importlib.util.module_from_spec(spec)
            sys.modules[mname] = mod
            spec.loader.exec_module(mod)
        for n, o in vars(mod).items():
            if callable(o) and getattr(o, "_pytest_fixture", False):
                fixtures[getattr(o, "_pytest_fixture_name", None) or n] = o
        if hasattr(mod, "pytest_exception_interact"):
            hooks.append(mod.pytest_exception_interact)
    return fixtures, hooks


def _resolve_fixture(name, fixtures, scoped_cache, cleanups, mp, tmp, label, finalizers, cap_holder):
    if name in ("tmp_path", "tmpdir"):
        return pathlib.Path(tmp)
    if name == "monkeypatch":
        return mp
    if name in ("capsys", "capfd"):
        if cap_holder[0] is None:
            cap_holder[0] = _Capsys()
        return cap_holder[0]
    if name == "doctest_namespace":
        return {}
    if name == "request":
        return type(
            "Request",
            (),
            {
                "node": type("Node", (), {"name": label})(),
                "param": None,
                "fixturename": name,
                "addfinalizer": lambda self, fn: finalizers.append(fn),
            },
        )()
    fn = fixtures[name]
    scope = getattr(fn, "_pytest_scope", "function")
    if scope in ("module", "session", "class") and name in scoped_cache:
        return scoped_cache[name]
    sig = inspect.signature(fn)
    fkwargs = {}
    for p in sig.parameters:
        if p in fixtures or p in ("tmp_path", "tmpdir", "monkeypatch", "capsys", "capfd", "request", "doctest_namespace"):
            fkwargs[p] = _resolve_fixture(p, fixtures, scoped_cache, cleanups, mp, tmp, label, finalizers, cap_holder)
    res = fn(**fkwargs)
    if inspect.isgenerator(res):
        val = next(res)
        cleanups.append(res)
    else:
        val = res
    if scope in ("module", "session", "class"):
        scoped_cache[name] = val
    return val


def main(args=None):
    _cwd = os.getcwd()
    for _p in (os.path.join(_cwd, "src"), _cwd):
        if os.path.isdir(_p) and _p not in sys.path:
            sys.path.insert(0, _p)
    _addopts = shlex.split(os.environ.get("PYTEST_ADDOPTS", ""))
    argv = _addopts + list(sys.argv[1:] if args is None else args)
    targets = []
    ctrf_path = None
    junit_path = None
    keyword = None
    stop_first = False
    maxfail = None
    quiet = False
    i = 0
    while i < len(argv):
        a = argv[i]
        if a == "--ctrf" and i + 1 < len(argv):
            ctrf_path = argv[i + 1]
            i += 2
        elif a.startswith("--ctrf="):
            ctrf_path = a.split("=", 1)[1]
            i += 1
        elif a == "-k" and i + 1 < len(argv):
            keyword = argv[i + 1]
            i += 2
        elif a.startswith("-k"):
            keyword = a[2:]
            i += 1
        elif a == "--maxfail" and i + 1 < len(argv):
            maxfail = int(argv[i + 1])
            i += 2
        elif a.startswith("--maxfail="):
            maxfail = int(a.split("=", 1)[1])
            i += 1
        elif a == "--junitxml" and i + 1 < len(argv):
            junit_path = argv[i + 1]
            i += 2
        elif a.startswith("--junitxml="):
            junit_path = a.split("=", 1)[1]
            i += 1
        elif a in ("-p", "-o", "-c", "-m", "--tb", "--rootdir", "-W", "--ignore") and i + 1 < len(argv):
            i += 2
        elif a in ("-x", "--exitfirst"):
            stop_first = True
            i += 1
        elif a in ("-q", "--quiet"):
            quiet = True
            i += 1
        elif a == "--version":
            print(f"pytest {__version__}")
            return 0
        elif a.startswith("-"):
            i += 1
        else:
            targets.append(a)
            i += 1
    started = int(time.time() * 1000)
    results = []
    junit_cases = []
    failed = 0
    passed = 0
    skipped = 0
    exit_code = None
    session_cache = {}
    session_cleanups = []
    try:
        for path, node_filter in _discover_files(targets):
            parent = str(path.resolve().parent)
            if parent not in sys.path:
                sys.path.insert(0, parent)
            fixtures, hooks = _load_conftests(path)
            spec = importlib.util.spec_from_file_location("pytest_mod_" + path.stem + "_" + str(abs(hash(str(path)))), str(path))
            mod = importlib.util.module_from_spec(spec)
            sys.modules[spec.name] = mod
            try:
                spec.loader.exec_module(mod)
            except BaseException as err:
                failed += 1
                results.append({"name": path.name, "status": "failed", "duration": 0, "message": str(err)})
                junit_cases.append({"classname": path.stem, "name": "collection", "status": "failed", "duration": 0, "message": str(err)})
                if not quiet:
                    print(f"ERROR collecting {path.name}: {err}")
                continue
            for n, o in vars(mod).items():
                if callable(o) and getattr(o, "_pytest_fixture", False):
                    fixtures[getattr(o, "_pytest_fixture_name", None) or n] = o
            scoped_cache = dict(session_cache)
            module_cleanups = []
            try:
                rel_mod = os.path.relpath(str(path.resolve()), os.getcwd())
            except Exception:
                rel_mod = path.name
            rel_mod = rel_mod.replace("\\", "/").lstrip("./")
            if rel_mod.endswith(".py"):
                rel_mod = rel_mod[:-3]
            mod_classname = ".".join(p for p in rel_mod.split("/") if p and p != "..")
            cases = []
            for name, obj in vars(mod).items():
                if name.startswith("test_") and callable(obj):
                    cases.append((f"{path.name}::{name}", name, mod_classname, name, obj, None))
                elif inspect.isclass(obj) and (name.startswith("Test") or any(b.__name__ == "TestCase" for b in getattr(obj, "__mro__", ()))):
                    if obj.__module__ != mod.__name__:
                        continue
                    cls_name = f"{mod_classname}.{name}" if mod_classname else name
                    for mname in sorted(dir(obj)):
                        if mname.startswith("test_") and callable(getattr(obj, mname)):
                            inst = obj(mname) if any(b.__name__ == "TestCase" for b in getattr(obj, "__mro__", ())) else obj()
                            cases.append((f"{path.name}::{name}::{mname}", f"{name}::{mname}", cls_name, mname, getattr(inst, mname), inst))
            for base_name, short_name, cls_name, raw_name, fn, inst in cases:
                if node_filter and node_filter not in short_name and node_filter not in base_name:
                    continue
                invocations = [({}, base_name, raw_name)]
                for pnames, pvals, pids in getattr(fn, "_pytest_params", []):
                    next_inv = []
                    for bound, label, jname in invocations:
                        for idx, raw in enumerate(pvals):
                            custom_id = None
                            if isinstance(raw, _Param):
                                custom_id = raw.id
                                vals = raw.values if len(pnames) > 1 else [raw.values[0]]
                            else:
                                vals = raw if len(pnames) > 1 and isinstance(raw, (list, tuple)) else [raw]
                            merged = dict(bound)
                            for k, v in zip(pnames, vals):
                                merged[k] = v
                            def _fmt_id(pname, val, i):
                                if isinstance(val, (str, int, float, bool)): return str(val)
                                if val is None: return "None"
                                if hasattr(val, "name") and isinstance(getattr(val, "name", None), str) and hasattr(type(val), "__members__"): return f"{type(val).__name__}.{val.name}"
                                return f"{pname}{i}"
                            if custom_id is not None:
                                tag = custom_id
                            elif isinstance(pids, (list, tuple)) and idx < len(pids):
                                tag = pids[idx]
                            elif callable(pids):
                                tag = "-".join(str(pids(v)) for v in vals)
                            else:
                                tag = "-".join(_fmt_id(k, v, idx) for k, v in zip(pnames, vals))
                            next_inv.append((merged, f"{label}[{tag}]", f"{jname}[{tag}]"))
                    invocations = next_inv
                for bound, label, jname in invocations:
                    if keyword and keyword not in label:
                        continue
                    t0 = int(time.time() * 1000)
                    if getattr(fn, "_pytest_skip", None):
                        skipped += 1
                        results.append({"name": label, "status": "skipped", "duration": 0})
                        junit_cases.append({"classname": cls_name, "name": jname, "status": "skipped", "duration": 0, "message": str(getattr(fn, "_pytest_skip", "skipped"))})
                        if not quiet:
                            print(f"SKIPPED {label}")
                        continue
                    mp = _MonkeyPatch()
                    tmp = tempfile.mkdtemp(prefix="pytest-")
                    cleanups = []
                    finalizers = []
                    cap_holder = [None]
                    try:
                        if inst is not None and hasattr(inst, "setUp"):
                            inst.setUp()
                        elif inst is not None and hasattr(inst, "setup_method"):
                            inst.setup_method(fn)
                        for uname in getattr(fn, "_pytest_usefixtures", []):
                            if uname in fixtures:
                                _resolve_fixture(uname, fixtures, scoped_cache, cleanups, mp, tmp, label, finalizers, cap_holder)
                        for fname, ffn in fixtures.items():
                            if getattr(ffn, "_pytest_autouse", False):
                                t_clean = module_cleanups if getattr(ffn, "_pytest_scope", "function") in ("module", "session") else cleanups
                                _resolve_fixture(fname, fixtures, scoped_cache, t_clean, mp, tmp, label, finalizers, cap_holder)
                        sig = inspect.signature(fn)
                        kwargs = {}
                        for pname in sig.parameters:
                            if pname in bound:
                                kwargs[pname] = bound[pname]
                            elif pname in fixtures or pname in ("tmp_path", "tmpdir", "monkeypatch", "capsys", "capfd", "request", "doctest_namespace"):
                                fscope = getattr(fixtures[pname], "_pytest_scope", "function") if pname in fixtures else "function"
                                t_clean = session_cleanups if fscope == "session" else module_cleanups if fscope == "module" else cleanups
                                kwargs[pname] = _resolve_fixture(pname, fixtures, scoped_cache, t_clean, mp, tmp, label, finalizers, cap_holder)
                        ret = fn(**kwargs)
                        if inspect.iscoroutine(ret):
                            import asyncio as _asyncio
                            _asyncio.run(ret)
                        xf = getattr(fn, "_pytest_xfail", None)
                        if xf and xf[0] and xf[2]:
                            raise Failed("XPASS(strict)")
                        passed += 1
                        _dur = int(time.time() * 1000) - t0
                        results.append({"name": label, "status": "passed", "duration": _dur})
                        junit_cases.append({"classname": cls_name, "name": jname, "status": "passed", "duration": _dur})
                        if not quiet:
                            print(f"PASSED {label}")
                    except Skipped as s:
                        skipped += 1
                        _dur = int(time.time() * 1000) - t0
                        results.append({"name": label, "status": "skipped", "duration": _dur, "message": str(s)})
                        junit_cases.append({"classname": cls_name, "name": jname, "status": "skipped", "duration": _dur, "message": str(s)})
                        if not quiet:
                            print(f"SKIPPED {label}")
                    except Exit as ex:
                        exit_code = ex.returncode
                        if ex.msg:
                            print(ex.msg, file=sys.stderr)
                        break
                    except BaseException as err:
                        xf = getattr(fn, "_pytest_xfail", None)
                        if xf and xf[0]:
                            skipped += 1
                            _dur = int(time.time() * 1000) - t0
                            results.append({"name": label, "status": "skipped", "duration": _dur, "message": "xfail: " + str(err)})
                            junit_cases.append({"classname": cls_name, "name": jname, "status": "skipped", "duration": _dur, "message": "xfail: " + str(err)})
                            if not quiet:
                                print(f"XFAIL {label}")
                        else:
                            for hook in hooks:
                                exc_info = type("ExcInfo", (), {"type": type(err), "value": err, "tb": err.__traceback__})()
                                call_obj = type("CallInfo", (), {"excinfo": exc_info})()
                                hook(None, call_obj, None)
                            failed += 1
                            _dur = int(time.time() * 1000) - t0
                            _tb = traceback.format_exc()
                            results.append({"name": label, "status": "failed", "duration": _dur, "message": str(err), "trace": _tb})
                            junit_cases.append({"classname": cls_name, "name": jname, "status": "failed", "duration": _dur, "message": str(err), "trace": _tb})
                            print(f"FAILED {label}: {err}")
                            if stop_first or (maxfail is not None and failed >= maxfail):
                                break
                    finally:
                        if cap_holder[0] is not None:
                            cap_holder[0].close()
                        if inst is not None and hasattr(inst, "tearDown"):
                            try:
                                inst.tearDown()
                            except Exception:
                                pass
                        elif inst is not None and hasattr(inst, "teardown_method"):
                            try:
                                inst.teardown_method(fn)
                            except Exception:
                                pass
                        for fin in reversed(finalizers):
                            try:
                                fin()
                            except Exception:
                                pass
                        for gen in reversed(cleanups):
                            try:
                                next(gen)
                            except StopIteration:
                                pass
                        mp.undo()
                        shutil.rmtree(tmp, ignore_errors=True)
                if exit_code is not None or (stop_first and failed) or (maxfail is not None and failed >= maxfail):
                    break
            for gen in reversed(module_cleanups):
                try:
                    next(gen)
                except StopIteration:
                    pass
            if exit_code is not None or (stop_first and failed) or (maxfail is not None and failed >= maxfail):
                break
    except Exit as ex:
        exit_code = ex.returncode
        if ex.msg:
            print(ex.msg, file=sys.stderr)
    finally:
        for gen in reversed(session_cleanups):
            try:
                next(gen)
            except StopIteration:
                pass
    stopped = int(time.time() * 1000)
    if ctrf_path:
        parent = os.path.dirname(ctrf_path)
        if parent:
            os.makedirs(parent, exist_ok=True)
        with open(ctrf_path, "w", encoding="utf-8") as fh:
            json.dump(
                {
                    "results": {
                        "tool": {"name": "pytest"},
                        "summary": {
                            "tests": len(results),
                            "passed": passed,
                            "failed": failed,
                            "skipped": skipped,
                            "pending": 0,
                            "other": 0,
                            "start": started,
                            "stop": stopped,
                        },
                        "tests": results,
                    }
                },
                fh,
                indent=2,
            )
    if junit_path:
        jparent = os.path.dirname(junit_path)
        if jparent:
            os.makedirs(jparent, exist_ok=True)
        root_el = ET.Element("testsuites")
        suite_el = ET.SubElement(
            root_el,
            "testsuite",
            {
                "name": "pytest",
                "errors": "0",
                "failures": str(failed),
                "skipped": str(skipped),
                "tests": str(len(junit_cases)),
                "time": f"{max(0, stopped - started) / 1000.0:.3f}",
            },
        )
        for jc in junit_cases:
            tc = ET.SubElement(
                suite_el,
                "testcase",
                {
                    "classname": jc["classname"],
                    "name": jc["name"],
                    "time": f"{jc['duration'] / 1000.0:.3f}",
                },
            )
            if jc["status"] == "failed":
                fel = ET.SubElement(tc, "failure", {"message": jc.get("message", "")})
                fel.text = jc.get("trace", "")
            elif jc["status"] == "skipped":
                ET.SubElement(tc, "skipped", {"message": jc.get("message", "")})
        ET.ElementTree(root_el).write(junit_path, encoding="utf-8", xml_declaration=True)
    print(f"{passed} passed, {failed} failed, {skipped} skipped")
    if exit_code is not None:
        return exit_code
    return 1 if failed else 0
`,
  'pytest/__main__.py': String.raw`import sys
from pytest import main
sys.exit(main())
`,
}
