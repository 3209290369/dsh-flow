import os
import hashlib
import json
import atexit
import re
import sys
import builtins
import time
import random


def _install():
    base = os.environ.get("DSH_FLOW_TRACE_BASE")
    if not base:
        return
    raw_roots = os.environ.get("DSH_FLOW_TRACE_ROOTS")
    candidates = []
    if raw_roots:
        try:
            parsed = json.loads(raw_roots)
            if isinstance(parsed, list):
                candidates.extend(item for item in parsed if isinstance(item, str) and item)
        except Exception:
            pass
    fallback = os.environ.get("DSH_FLOW_TRACE_ROOT") or os.getcwd()
    candidates.append(fallback)
    cwd_abs = os.path.abspath(os.getcwd())
    best_root = None
    for candidate in candidates:
        try:
            candidate_abs = os.path.abspath(candidate)
            common = os.path.commonpath([candidate_abs, cwd_abs])
        except Exception:
            continue
        if os.path.normcase(common) == os.path.normcase(candidate_abs) and (best_root is None or len(candidate_abs) > len(best_root)):
            best_root = candidate_abs
    root = best_root or os.path.abspath(fallback)
    excluded = re.compile(r"(?:^|/)(?:node_modules|vendor|dist|build|\.git|coverage)/", re.I)
    sensitive = re.compile(
        r"(?:^|/)(?:\.env(?:$|\.)|\.envrc$|env\.(?:local|dev|development|test|prod|production|staging)$|"
        r"\.?(?:credentials?|secrets?|passwords?|api[._-]?keys?|htpasswd|npmrc|pypirc|netrc|git-credentials)(?:\.[^/]+)?$|"
        r"\.?(?:auth|login|token|passwd|shadow)(?:\.(?:json|ya?ml|toml|ini|conf|config|properties|txt|env|xml|cfg|local|dev|prod|production|staging))?$|"
        r"(?:.*[-_.])?service[-_]?account(?:[-_.][^/]*)?\.json$|application_default_credentials\.json$|"
        r"id_(?:rsa|dsa|ecdsa|ed25519)(?:\.[^/]+)?$|"
        r".*\.(?:pem|key|p12|pfx|jks|keystore|truststore|ppk|kdbx|kdb|gpg|pgp|asc|age|p8)$|"
        r".*\.tfstate(?:\.backup)?$)",
        re.I,
    )
    template_name = re.compile(r"(?:^|[._-])(?:example|sample|template|dist|schema|defaults?)(?:\.[^.]+)?$|\.(?:example|sample|template|dist)$", re.I)
    extensions = re.compile(
        r"\.(?:txt|md|mdx|csv|tsv|json|jsonc|js|ts|py|pyi|jsx|tsx|mjs|cjs|vue|svelte|astro|css|scss|sass|less|html|xml|yaml|yml|toml|ini|log|go|rs|rb|php|java|kt|kts|scala|cs|swift|dart|c|h|cc|cpp|cxx|hpp|hh|lua|ex|exs|erl|hs|clj|sh|bash|sql|proto|graphql|gql)$",
        re.I,
    )
    normalized_root = root.replace("\\", "/")
    trace_dir = os.path.join(
        os.path.abspath(base),
        hashlib.sha256(normalized_root.encode("utf-8")).hexdigest(),
    )
    trace_file = os.path.join(
        trace_dir,
        f"{os.getpid()}-{int(time.time() * 1000)}-{random.randrange(1 << 30):x}.jsonl",
    )
    pending = set()
    closed = [False]
    written = [0]

    def normalize(file):
        if not root or not file or not isinstance(file, str):
            return None
        try:
            file_abs = os.path.abspath(file)
            rel = os.path.relpath(file_abs, root)
        except Exception:
            return None
        if not rel or rel == "." or rel.startswith(".."):
            return None
        rel = rel.replace("\\", "/")
        if excluded.search(rel):
            return None
        if not template_name.search(rel.rsplit("/", 1)[-1]) and sensitive.search(rel):
            return None
        if not extensions.search(rel):
            return None
        return rel

    def flush():
        if not pending:
            return
        lines = list(pending)
        pending.clear()
        written[0] += len(lines)
        try:
            os.makedirs(trace_dir, exist_ok=True)
            with open(trace_file, "a", encoding="utf-8") as handle:
                handle.write("\n".join(lines) + "\n")
        except Exception:
            pass

    def record(parent, child):
        if closed[0]:
            return
        try:
            p = normalize(parent)
            c = normalize(child)
            if not p or not c or p == c:
                return
            pending.add(json.dumps({"p": p, "c": c}, separators=(",", ":")))
            if len(pending) >= 50:
                flush()
            if written[0] + len(pending) >= 1000:
                closed[0] = True
        except Exception:
            pass

    atexit.register(flush)

    original_import = builtins.__import__
    state = {"busy": False}

    def traced_import(name, globals=None, locals=None, fromlist=(), level=0):
        if state["busy"]:
            return original_import(name, globals, locals, fromlist, level)
        state["busy"] = True
        parent = None
        try:
            frame = sys._getframe(1)
            parent = frame.f_code.co_filename
            if not parent and isinstance(globals, dict):
                parent = globals.get("__file__")
        except Exception:
            if isinstance(globals, dict):
                parent = globals.get("__file__")
        try:
            module = original_import(name, globals, locals, fromlist, level)
        finally:
            state["busy"] = False
        try:
            files = []
            module_file = getattr(module, "__file__", None)
            if module_file:
                files.append(module_file)
            if fromlist:
                for item in fromlist:
                    if item == "*":
                        continue
                    child = getattr(module, item, None)
                    child_file = getattr(child, "__file__", None)
                    if child_file:
                        files.append(child_file)
            for file in files:
                record(parent, file)
        except Exception:
            pass
        return module

    builtins.__import__ = traced_import


try:
    _install()
except Exception:
    pass