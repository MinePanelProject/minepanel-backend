#!/usr/bin/env bash
# gates.sh — gate harness, pipeline contract v3.3. Single self-contained file.
# bash gates.sh --mode <selftest|unit|rust|e2e|witness> ... ; bash gates.sh paircheck <red.json> <green.json>
# Chair-owned preflight entry (documented exact command line; wrapper lives outside the repo, Aether-owned):
#   bash /home/debian/hermes-workspace/scripts/pipeline/preflight-entry.sh "<repo_dir>" "<full-40-hex-base-sha>" -- \
#        --target <unit|rust|e2e|witness> --expect "<full-sha>" [--red "<full-sha>"] \
#        --tier <light|standard|critical> --workdir "<worktree>" [--evidence-dir <dir>] [--inc <seg>] \
#        [--file <rel> --expect-failure <regex> --witness-side red|green] [--json]
#   (the wrapper supplies --mode preflight and --dispatch-base <base> itself).
#   The wrapper materialises the dispatch-base raw scripts/gates.sh blob and runs it; the receipt carries
#   the immutable invocation tuple (base SHA, side/red/expect full SHAs, both verified base pins, entry hash).
#   Direct `bash scripts/gates.sh --mode preflight` is refused 70 entry_not_dispatch_base when the entry
#   bytes are not the dispatch-base harness blob.
# Witness execution harness is the --red raw blob on both sides; missing bytes are a structured 70, never local execution.
set -uo pipefail
GATES_SELF="$0"
_tmp="$(mktemp "${TMPDIR:-/tmp}/gates-py.XXXXXX")" || { echo '{"outcome":"harness_error","refusal_reason":"tmp_failed"}'; exit 70; }
awk 'BEGIN{on=0} /^: <<.__GATES_PY__.$/{on=1;next} /^__GATES_PY__$/{on=0} on{print}' "$0" > "$_tmp" || exit 70
: <<'__GATES_PY__'
import os, sys, json, subprocess, fnmatch, datetime, hashlib, glob, shutil, tempfile, shlex, posixpath, atexit, re, errno

GATE_MODES = ("unit", "rust", "e2e")
FLAG_KEYS = ("mode", "target", "dispatch-base", "expect", "red", "tier", "workdir", "file",
             "expect-failure", "witness-side", "evidence-dir", "inc")
STRIP_ENV = ("DATABASE_URL", "MIGRATION_DATABASE_URL", "TEST_DATABASE_URL")
_PY_TMP = os.environ.get("GATES_PY_TMP")
if _PY_TMP:
    atexit.register(lambda p=_PY_TMP: os.path.exists(p) and os.unlink(p))


class Refusal(Exception):
    def __init__(self, code, reason):
        self.code, self.reason = code, reason


def git(repo, *args):
    p = subprocess.run(["git", "-C", repo, *args], capture_output=True, text=True)
    return p.returncode, p.stdout.strip(), p.stderr.strip()


def git_bytes(repo, *args):
    p = subprocess.run(["git", "-C", repo, *args], capture_output=True)
    return p.returncode, p.stdout, p.stderr.decode("utf-8", "replace")


def sha256_bytes(b):
    return hashlib.sha256(b).hexdigest()


def parse_args(argv):
    flags, json_out, rest = {}, False, []
    i = 0
    while i < len(argv):
        a = argv[i]
        if a == "--json":
            if json_out:
                raise Refusal(84, "duplicate_flag")
            json_out = True
        elif a.startswith("--"):
            key = a[2:]
            if key not in FLAG_KEYS:
                raise Refusal(84, "unexpected_flag")
            if key in flags:
                raise Refusal(84, "duplicate_flag")
            if i + 1 >= len(argv):
                raise Refusal(84, "missing_flag")
            flags[key] = argv[i + 1]
            i += 1
        else:
            rest.append(a)
        i += 1
    if rest:
        raise Refusal(84, "unexpected_positional")
    return flags, json_out, rest


def validate(flags):
    mode = flags.get("mode")
    if mode is None:
        raise Refusal(84, "missing_flag")
    if mode == "selftest":
        if set(flags) - {"mode"}:
            raise Refusal(84, "unexpected_flag")
        return
    if mode == "preflight":
        target = flags.get("target")
        if target not in GATE_MODES + ("witness",):
            raise Refusal(84, "missing_flag")
        eff = target
    else:
        if mode not in GATE_MODES + ("witness",):
            raise Refusal(84, "missing_flag")
        eff = mode
    base = {"mode", "dispatch-base", "tier", "workdir", "evidence-dir", "inc"}
    if mode == "preflight":
        base = base | {"target"}
    if eff in GATE_MODES:
        extra = set(flags) - (base | {"expect"})
        if extra:
            raise Refusal(84, "unexpected_flag")
        need = ["dispatch-base", "expect", "tier", "workdir"]
    else:
        extra = set(flags) - (base | {"expect", "red", "file", "expect-failure", "witness-side"})
        if extra:
            raise Refusal(84, "unexpected_flag")
        if flags.get("witness-side") not in ("red", "green"):
            raise Refusal(84, "missing_flag")
        need = ["dispatch-base", "tier", "workdir", "red", "file", "expect-failure", "witness-side"]
        if flags.get("witness-side") == "green":
            need.append("expect")
    for k in need:
        if not flags.get(k):
            raise Refusal(84, "missing_flag")
    if flags.get("tier") not in ("light", "standard", "critical"):
        raise Refusal(84, "missing_flag")
    if "inc" in flags and not safe_segment(flags["inc"]):
        raise Refusal(84, "invalid_path")
    if eff == "witness":
        f = flags["file"]
        if (not f or f.startswith("/") or ".." in f.split("/") or f != posixpath.normpath(f)
                or f == "." or "\x00" in f or "\n" in f):
            raise Refusal(84, "invalid_path")
        if normalize_expect_failure(flags["expect-failure"]) is None:
            raise Refusal(84, "invalid_pattern")


SHA_RE = re.compile(r"^[0-9a-f]{40}$")
HEX64_RE = re.compile(r"^[0-9a-f]{64}$")
SEG_RE = re.compile(r"^[A-Za-z0-9_.-]+$")
WITNESS_LITERAL_RE = re.compile(r"^\^Error: WITNESS:[A-Za-z0-9_.-]+: .+$")


def normalize_expect_failure(pat):
    """Single-line normalized witness failure literal, or None when invalid."""
    if not isinstance(pat, str) or "\n" in pat or "\r" in pat or not WITNESS_LITERAL_RE.match(pat):
        return None
    return pat


def safe_segment(s):
    return isinstance(s, str) and s not in ("", ".", "..") and SEG_RE.match(s) is not None


def boundary_covers(boundaries, path):
    for g in boundaries or []:
        if not isinstance(g, str) or not g:
            continue
        if g == path or fnmatch.fnmatch(path, g) or fnmatch.fnmatch(path + "/x", g):
            return True
    return False


def valid_bare_name(s):
    return isinstance(s, str) and re.match(r"^[A-Za-z0-9_.-]+$", s) is not None


def witness_argv_check(conf, tc):
    """Constrained typed argv schema for a witness recipe: frozen runner prefix, declared flags
    only, placeholders only, declared helpers only, no shell objects or absolute operands."""
    runner = tc["runner"]
    bins = set(tc["bins"])
    flags = set(tc.get("flags") or [])
    helpers = set(tc.get("helpers") or [])
    cfg = tc.get("config")

    def check_lifecycle(argv, label):
        if not isinstance(argv, list) or not argv or not all(isinstance(x, str) and x for x in argv):
            return "witness_%s_argv" % label
        if argv[0] not in bins:
            return "witness_%s_bin:%s" % (label, argv[0])
        for t in argv[1:]:
            if t in ("start", "stop") or re.match(r"^\{[a-z_]+\}$", t):
                continue
            if t.startswith("/") or t.startswith("-") or not valid_rel_path(t):
                return "witness_%s_arg:%s" % (label, t)
            if t not in helpers:
                return "witness_%s_undeclared:%s" % (label, t)
        return None

    cmd = conf.get("command")
    if isinstance(cmd, dict) or not isinstance(cmd, list) or not cmd or not all(isinstance(x, str) and x for x in cmd):
        return "witness_command_argv"
    if cmd[:len(runner)] != runner:
        return "witness_command_runner"
    i = len(runner)
    while i < len(cmd):
        t = cmd[i]
        if t in ("{file}", "{json}"):
            i += 1
            continue
        if t.startswith("--"):
            if t not in flags:
                return "witness_command_flag:" + t
            if t == "--config":
                if i + 1 >= len(cmd):
                    return "witness_command_arg:" + t
                v = cmd[i + 1]
                norm = v[2:] if v.startswith("./") else v
                if cfg is None or norm != cfg:
                    return "witness_command_config:" + v
                i += 2
                continue
            if t == "--outputFile":
                if i + 1 >= len(cmd) or cmd[i + 1] != "{json}":
                    return "witness_command_arg:" + t
                i += 2
                continue
            i += 1
            continue
        return "witness_command_arg:" + t
    for key in ("setup", "teardown"):
        for argv in conf.get(key) or []:
            err = check_lifecycle(argv, key)
            if err:
                return err
    return None


def validate_witness_toolchain(doc):
    tc = doc.get("witness_toolchain")
    if not isinstance(tc, dict):
        return "witness_toolchain"
    if set(tc) - {"bins", "runner", "lockfiles", "config", "helpers", "flags"} or not {"bins", "runner", "lockfiles"} <= set(tc):
        return "witness_toolchain_keys"
    bins, runner, lockfiles = tc.get("bins"), tc.get("runner"), tc.get("lockfiles")
    if not isinstance(bins, list) or not bins or not all(valid_bare_name(b) for b in bins):
        return "witness_toolchain_bins"
    if (not isinstance(runner, list) or not runner or not all(isinstance(x, str) and x for x in runner)
            or runner[0] not in bins):
        return "witness_toolchain_runner"
    if not isinstance(lockfiles, list) or not lockfiles or not all(valid_rel_path(x) for x in lockfiles):
        return "witness_toolchain_lockfiles"
    fep = doc.get("witness_exec_paths") or []
    if not set(lockfiles) <= set(fep):
        return "witness_toolchain_lockfiles_not_pinned"
    if not all(isinstance(x, str) and x for x in (tc.get("helpers") or [])):
        return "witness_toolchain_helpers"
    for h in tc.get("helpers") or []:
        if not valid_rel_path(h) or h not in fep:
            return "witness_toolchain_helpers"
    cfg = tc.get("config")
    if cfg is not None and (not valid_rel_path(cfg) or cfg not in lockfiles):
        return "witness_toolchain_config"
    for f in tc.get("flags") or []:
        if not isinstance(f, str) or not re.match(r"^--[A-Za-z0-9][A-Za-z0-9_-]*$", f):
            return "witness_toolchain_flags"
    modes = doc.get("modes") if isinstance(doc.get("modes"), dict) else {}
    wc = modes.get("witness")
    if not isinstance(wc, dict):
        return "witness_mode_missing"
    return witness_argv_check(wc, tc)


def validate_adapter(doc):
    if not isinstance(doc, dict):
        return "adapter_not_object"
    bp = doc.get("boundary_paths")
    if not isinstance(bp, list) or not all(isinstance(x, str) and x for x in bp):
        return "boundary_paths"
    for req in ("scripts/gates.sh", "pipeline.adapter.json"):
        if req not in bp:
            return "boundary_paths_incomplete"
    wsp = doc.get("witness_side_paths")
    if (not isinstance(wsp, list) or not wsp
            or not all(valid_rel_path(x) and not any(c in x for c in "*?[") for x in wsp)):
        return "witness_side_paths"
    for p in wsp:
        if not boundary_covers(bp, p):
            return "witness_side_paths_not_boundary:" + p
    fep = doc.get("witness_exec_paths")
    if not isinstance(fep, list) or not fep or not all(valid_rel_path(x) for x in fep):
        return "witness_exec_paths"
    for req in ("scripts/gates.sh", "pipeline.adapter.json"):
        if req not in fep:
            return "witness_exec_paths_incomplete"
    werr = validate_witness_toolchain(doc)
    if werr:
        return werr
    # single immutable image: every docker_image pin and the mem probe must agree on one digest ref
    modes = doc.get("modes") if isinstance(doc.get("modes"), dict) else {}
    images = set()
    for mname in ("e2e", "witness", "unit", "rust"):
        mc = modes.get(mname)
        if not isinstance(mc, dict):
            continue
        for r in mc.get("requires") or []:
            if isinstance(r, str) and r.startswith("docker_image:"):
                images.add(r.split(":", 1)[1])
    if images:
        if len(images) != 1:
            return "image_split"
        ref = next(iter(images))
        if not re.match(r"^[A-Za-z0-9._:/-]+@sha256:[0-9a-f]{64}$", ref):
            return "image_not_immutable"
        mpi = doc.get("mem_probe_image")
        if mpi is not None and mpi != ref:
            return "image_split"
    return None


def valid_rel_path(p):
    return (isinstance(p, str) and bool(p) and not p.startswith("/") and p != "."
            and ".." not in p.split("/") and "\\" not in p and "\x00" not in p and "\n" not in p
            and p == posixpath.normpath(p))


def tree_entry(repo, sha, path):
    """Literal git tree lookup for one exact pathname. Returns (mode, type, oid) or None."""
    rc, out, _ = git(repo, "ls-tree", "-z", sha, "--", ":(literal)" + path)
    if rc != 0 or not out:
        return None
    for ent in out.split("\0"):
        if "\t" not in ent:
            continue
        meta, name = ent.split("\t", 1)
        if name != path:
            continue
        parts = meta.split()
        if len(parts) != 3:
            return None
        return parts[0], parts[1], parts[2]
    return None


def tree_entry_mode(repo, sha, path):
    ent = tree_entry(repo, sha, path)
    if not ent or ent[1] != "blob":
        return None
    return ent[0]


def load_adapter_at(repo, sha, rel, reason):
    rc, raw, _ = git_bytes(repo, "cat-file", "blob", f"{sha}:{rel}")
    if rc != 0:
        raise Refusal(70, reason)
    try:
        doc = json.loads(raw.decode("utf-8"))
    except Exception:
        raise Refusal(70, reason)
    err = validate_adapter(doc)
    if err:
        raise Refusal(70, "adapter_invalid:" + err)
    return doc, raw


def evidence_dir(flags, adapter):
    d = flags.get("evidence-dir") or adapter.get("evidence_dir") or os.environ.get("GATES_EVIDENCE_DIR")
    if not d:
        d = os.path.expanduser("~/.local/state/gates-evidence")
    return d


def run_id():
    if os.environ.get("GATES_SELFTEST") == "1" and os.environ.get("GATES_RUN_ID"):
        return os.environ["GATES_RUN_ID"], "env"
    now = datetime.datetime.now(datetime.timezone.utc).strftime("%Y%m%dT%H%M%S%fZ")
    tag = "chair" if os.environ.get("GATES_ACTOR") == "chair" else "writer"
    return f"{now}-{os.getpid()}-{tag}", "generated"


def side_sha(flags, mode):
    if mode == "witness" and flags.get("witness-side") == "red":
        return flags["red"]
    return flags["expect"]


def git_blob_sha1(data):
    return hashlib.sha1(b"blob %d\0" % len(data) + data).hexdigest()


def rewrite_sha_args(argv, mapping):
    out = []
    i = 0
    while i < len(argv):
        a = argv[i]
        if a in mapping and i + 1 < len(argv):
            out += [a, mapping[a]]
            i += 2
            continue
        out.append(a)
        i += 1
    return out


def resolve_invocation(flags, argv):
    """Resolve dispatch-base/expect/red mutable refs to full SHAs once, before any phase."""
    wd, db = flags.get("workdir"), flags.get("dispatch-base")
    if not wd or not db:
        return argv, 83
    rc, repo, _ = git(wd, "rev-parse", "--show-toplevel")
    if rc != 0:
        return argv, 83
    repo = repo or os.path.abspath(wd)
    if SHA_RE.match(db):
        rc, _, _ = git(repo, "cat-file", "-e", f"{db}^{{commit}}")
        db_full = db if rc == 0 else ""
    else:
        rc, db_full, _ = git(repo, "rev-parse", "--verify", f"{db}^{{commit}}")
        if rc != 0 or not SHA_RE.match(db_full or ""):
            db_full = ""
    if not db_full:
        return argv, 83
    mapping = {"--dispatch-base": db_full}
    flags["dispatch-base"] = db_full
    for k, flag in (("expect", "--expect"), ("red", "--red")):
        v = flags.get(k)
        if v:
            if SHA_RE.match(v):
                rc2, _, _ = git(repo, "cat-file", "-e", f"{v}^{{commit}}")
                full = v if rc2 == 0 else None
            else:
                rc2, full, _ = git(repo, "rev-parse", "--verify", f"{v}^{{commit}}")
                if rc2 != 0 or not SHA_RE.match(full or ""):
                    full = None
            if full:
                flags[k] = full
                mapping[flag] = full
    return rewrite_sha_args(argv, mapping), None


WITNESS_CONFIG_CHAIN_KEYS = ("globalSetup", "globalTeardown", "testEnvironment", "setupFiles",
                             "setupFilesAfterEnv", "transform", "testRunner", "resolver",
                             "snapshotResolver")


def config_chain_values(cdoc, base):
    """Yield (kind, value) for every file/module reachable from a jest config: 'path' for an
    explicit file path, 'module' for a bare module specifier (resolved + hashed by runner identity)."""
    for key in WITNESS_CONFIG_CHAIN_KEYS:
        v = cdoc.get(key)
        if isinstance(v, str):
            v = [v]
        elif isinstance(v, dict):
            v = list(v.values())
        elif not isinstance(v, list):
            continue
        for item in v:
            if not isinstance(item, str) or not item:
                continue
            if "<rootDir>" in item:
                item = item.replace("<rootDir>/", "").replace("<rootDir>", ".")
                item = posixpath.normpath(posixpath.join(base, item)) if base else posixpath.normpath(item)
            if "/" in item or item.startswith(".") or item.endswith((".js", ".cjs", ".mjs", ".ts", ".json")):
                yield "path", item
            else:
                yield "module", item


def witness_recipe_check(repo, red_sha, adapter):
    """Bind witness comparability to the actual resolved red recipe and declared toolchain:
    declared exec paths and lockfiles are tracked at red; every path operand of the typed witness
    argv, every config-chain file and every helper is a declared tracked file; unknown, absolute
    or undeclared operands are refused before any child runs."""
    tc = adapter.get("witness_toolchain") or {}
    declared = list(adapter.get("witness_exec_paths") or []) + list(adapter.get("witness_side_paths") or [])
    allowed = list(declared) + list(tc.get("helpers") or [])
    if tc.get("config"):
        allowed.append(tc["config"])
    runner_tokens = {t[2:] if t.startswith("./") else t for t in (tc.get("runner") or []) if "/" in t}
    bin_tokens = set(tc.get("bins") or [])

    def covered(path):
        return path in runner_tokens or any(path == d or path.startswith(d + "/") for d in allowed)

    def tracked(path):
        rc, _, _ = git(repo, "cat-file", "-e", f"{red_sha}:{path}")
        return rc == 0

    for p in list(adapter.get("witness_exec_paths") or []) + list(tc.get("lockfiles") or []):
        if not tracked(p):
            return "witness_exec_missing_at_red:" + p
    m = (adapter.get("modes") or {}).get("witness") or {}
    tokens = []

    def collect(c):
        if isinstance(c, dict):
            collect(c.get("cmd"))
        elif isinstance(c, str):
            tokens.extend(shlex.split(c))
        elif isinstance(c, list):
            for x in c:
                if isinstance(x, str):
                    tokens.append(x)
                elif isinstance(x, list):
                    collect(x)
    for key in ("setup", "teardown"):
        for c in m.get(key) or []:
            collect(c)
    if m.get("command") is not None:
        collect(m.get("command"))
    for t in tokens:
        if t.startswith("{") or t.startswith("-") or t in ("start", "stop"):
            continue
        cand = t[2:] if t.startswith("./") else t
        if not cand or cand in runner_tokens:
            continue
        if cand.startswith("/"):
            return "witness_recipe_absolute:" + cand
        path_like = "/" in cand or cand.endswith((".sh", ".json", ".mjs", ".cjs", ".js", ".ts", ".py"))
        if not path_like:
            if cand in bin_tokens:
                continue
            return "witness_recipe_unresolved:" + cand
        if covered(cand):
            if not tracked(cand):
                return "witness_recipe_unresolved:" + cand
            continue
        if tracked(cand):
            return "witness_recipe_undeclared:" + cand
        return "witness_recipe_unresolved:" + cand
    cfg = tc.get("config")
    if cfg:
        rc, raw, _ = git_bytes(repo, "cat-file", "blob", f"{red_sha}:{cfg}")
        if rc != 0:
            return "witness_exec_missing_at_red:" + cfg
        try:
            cdoc = json.loads(raw.decode("utf-8"))
        except Exception:
            return "witness_config_unreadable:" + cfg
        base = posixpath.dirname(cfg)
        for kind, val in config_chain_values(cdoc, base):
            if kind == "module":
                continue
            if not valid_rel_path(val):
                return "witness_config_path:" + str(val)
            if not covered(val):
                return "witness_recipe_undeclared:" + val
            if not tracked(val):
                return "witness_recipe_unresolved:" + val
    return None


def compute_runner_identity(wt, adapter):
    """Actual installed runner/transform identity for one side: hashes the real runner file bytes
    under the worktree, the toolchain binary version, and every configured transform module. Two
    sides with identical lockfiles but different installed runners yield different identities."""
    tc = adapter.get("witness_toolchain") or {}
    wt_real = os.path.realpath(wt)
    ident = {"runner": list(tc.get("runner") or [])}
    for tok in tc.get("runner") or []:
        if "/" in tok:
            p = os.path.join(wt, tok)
            rp = os.path.realpath(p)
            if not rp.startswith(wt_real + os.sep):
                raise Refusal(70, "witness_runner_outside_worktree")
            if not os.path.isfile(rp):
                raise Refusal(70, "witness_runner_absent:" + tok)
            with open(rp, "rb") as fh:
                data = fh.read()
            ident["runner_path"] = tok
            ident["runner_sha256"] = sha256_bytes(data)
    if not ident.get("runner_sha256"):
        raise Refusal(70, "witness_runner_unidentified")
    version = None
    d = os.path.dirname(os.path.join(wt, ident["runner_path"]))
    while d and os.path.realpath(d) != wt_real and os.path.realpath(d).startswith(wt_real + os.sep):
        pj = os.path.join(d, "package.json")
        if os.path.isfile(pj):
            try:
                version = json.load(open(pj)).get("version")
            except Exception:
                version = None
            break
        d = os.path.dirname(d)
    ident["runner_version"] = version
    ident["node_version"] = None
    if tc.get("runner") and tc["runner"][0] == "node":
        try:
            p = subprocess.run(["node", "--version"], capture_output=True, text=True, timeout=20)
        except Exception:
            raise Refusal(70, "witness_node_unavailable")
        if p.returncode != 0:
            raise Refusal(70, "witness_node_unavailable")
        ident["node_version"] = p.stdout.strip()
    transforms = {}
    cfg = tc.get("config")
    if cfg:
        try:
            cdoc = json.loads(open(os.path.join(wt, cfg)).read())
        except Exception:
            raise Refusal(70, "witness_config_unreadable:" + cfg)
        tr = cdoc.get("transform")
        if isinstance(tr, dict):
            for pat, spec in tr.items():
                if not isinstance(spec, str) or not spec:
                    raise Refusal(70, "witness_transform_unresolved:" + str(spec))
                name = spec[2:] if spec.startswith("./") else spec
                if name.startswith("<rootDir>/"):
                    name = name[len("<rootDir>/"):]
                if "/" in name or name.endswith((".js", ".cjs", ".mjs", ".ts")):
                    fp = os.path.realpath(os.path.join(wt, name))
                    if not fp.startswith(wt_real + os.sep) or not os.path.isfile(fp):
                        raise Refusal(70, "witness_transform_unresolved:" + spec)
                    transforms[name] = {"path": name, "sha256": sha256_bytes(open(fp, "rb").read())}
                    continue
                mod_dir = os.path.realpath(os.path.join(wt, "node_modules", name))
                pj = os.path.join(mod_dir, "package.json")
                if not mod_dir.startswith(wt_real + os.sep) or not os.path.isfile(pj):
                    raise Refusal(70, "witness_transform_unresolved:" + spec)
                try:
                    pd = json.load(open(pj))
                except Exception:
                    raise Refusal(70, "witness_transform_unresolved:" + spec)
                main = pd.get("main") or "index.js"
                cands = [os.path.join(mod_dir, main), os.path.join(mod_dir, main) + ".js",
                         os.path.join(mod_dir, main, "index.js"), pj]
                target = next((c for c in cands if os.path.isfile(c)), None)
                if target is None:
                    raise Refusal(70, "witness_transform_unresolved:" + spec)
                transforms[name] = {"version": pd.get("version"),
                                   "sha256": sha256_bytes(open(target, "rb").read())}
    ident["transforms"] = transforms
    return ident


def preflight(flags):
    """Raises Refusal for 70/83-86. Returns dict of resolved context. Requires full 40-hex SHAs:
    refs are resolved once by resolve_invocation before any phase and never re-resolved here."""
    mode = flags["mode"]
    validate(flags)
    for k in ("dispatch-base", "expect", "red"):
        v = flags.get(k)
        if v is not None and not SHA_RE.match(v):
            raise Refusal(84, "invalid_sha")
    wt = os.path.abspath(flags["workdir"])
    rc, top, _ = git(wt, "rev-parse", "--show-toplevel")
    if rc != 0:
        raise Refusal(83, "oracle_absent_at_base")
    repo = top or wt
    _, common, _ = git(wt, "rev-parse", "--git-common-dir")
    common = os.path.abspath(os.path.join(wt, common)) if common and not os.path.isabs(common) else common
    repo_name = os.path.basename(os.path.dirname(common)) if os.path.basename(common) == ".git" else os.path.basename(common)
    if not safe_segment(repo_name):
        raise Refusal(70, "repo_name_invalid")
    db = flags["dispatch-base"]
    rc, db_chk, _ = git(repo, "rev-parse", "--verify", f"{db}^{{commit}}")
    if rc != 0 or db_chk != db:
        raise Refusal(83, "oracle_absent_at_base")
    side = side_sha(flags, mode)
    rc, side_full, _ = git(repo, "rev-parse", "--verify", f"{side}^{{commit}}")
    side_invalid = rc != 0 or side_full != side
    if side_invalid:
        side_full = side
    expect_full = flags.get("expect") if flags.get("expect") else None
    red_full = flags.get("red") if flags.get("red") else None

    # evidence root and private run namespace: safe segments, containment, no symlink traversal,
    # outside every worktree registered in the common repository
    inc = flags.get("inc") or "adhoc"
    if not safe_segment(inc):
        raise Refusal(84, "invalid_path")
    rid, rid_src = run_id()
    if not safe_segment(rid):
        raise Refusal(84, "invalid_path")
    ev_root = os.path.abspath(flags.get("evidence-dir") or os.environ.get("GATES_EVIDENCE_DIR")
                              or os.path.expanduser("~/.local/state/gates-evidence"))
    guards = {os.path.realpath(repo), os.path.realpath(wt)}
    if os.path.basename(common) == ".git":
        guards.add(os.path.realpath(os.path.dirname(common)))
    rc, wtl_z, _ = git_bytes(repo, "worktree", "list", "--porcelain", "-z")
    if rc != 0:
        raise Refusal(70, "worktree_list_failed")
    wt_seen = 0
    for ent in wtl_z.split(b"\0"):
        if ent.startswith(b"worktree "):
            wp = ent[len(b"worktree "):].decode("utf-8", "surrogateescape")
            if not wp:
                raise Refusal(70, "worktree_list_failed")
            wt_seen += 1
            guards.add(os.path.realpath(wp))
    if wt_seen == 0:
        raise Refusal(70, "worktree_list_failed")
    ev_root_real = os.path.realpath(ev_root)
    for g in guards:
        if ev_root_real == g or ev_root_real.startswith(g + os.sep):
            raise Refusal(70, "evidence_root_in_checkout")
    run_dir = ev_root_real
    for comp in (repo_name, inc, side_full, rid):
        run_dir = os.path.join(run_dir, comp)
        if os.path.islink(run_dir):
            raise Refusal(70, "evidence_path_symlink")
        if os.path.exists(run_dir) and not os.path.isdir(run_dir):
            raise Refusal(70, "evidence_path_symlink")
    if os.path.commonpath([ev_root_real, run_dir]) != ev_root_real:
        raise Refusal(70, "evidence_path_unsafe")
    for g in guards:
        if run_dir == g or run_dir.startswith(g + os.sep):
            raise Refusal(70, "evidence_root_in_checkout")
    if os.path.exists(run_dir):
        raise Refusal(85, "evidence_exists")

    # 83 oracle present at dispatch base, both raw pins independently verified from cat-file bytes,
    # git status available, oracle clean
    pins = {}
    for label, rel in (("harness", "scripts/gates.sh"), ("adapter", "pipeline.adapter.json")):
        rc, data, _ = git_bytes(repo, "cat-file", "blob", f"{db}:{rel}")
        if rc != 0:
            raise Refusal(83, "oracle_absent_at_base")
        rc, blob, _ = git(repo, "rev-parse", f"{db}:{rel}")
        if rc != 0 or not SHA_RE.match(blob or "") or git_blob_sha1(data) != blob:
            raise Refusal(70, "base_pin_mismatch")
        pins[label] = (blob, data)
    rc, dirty_oracle, _ = git(repo, "status", "--porcelain", "--", "scripts/gates.sh", "pipeline.adapter.json")
    if rc != 0:
        raise Refusal(70, "git_status_failed")
    if dirty_oracle.strip():
        raise Refusal(83, "oracle_dirty")

    # 82 ancestry and literal regular-file witness path (verified blob stored, no second lookup)
    if side_invalid:
        raise Refusal(82, "base_not_ancestor")
    witness_blob = None
    red_harness_blob = None
    red_harness_sha256 = None
    if mode == "witness":
        rc, red_chk, _ = git(repo, "rev-parse", "--verify", f"{red_full}^{{commit}}")
        if rc != 0 or red_chk != red_full:
            raise Refusal(82, "base_not_ancestor")
        # the red harness must be a real regular-file blob whose raw bytes match its recorded id
        rent = tree_entry(repo, red_full, "scripts/gates.sh")
        if not rent or rent[1] != "blob" or rent[0] not in ("100644", "100755"):
            raise Refusal(70, "missing_red_harness")
        rh_tmp, rh_blob, rh_sha = materialize_blob(repo, f"{red_full}:scripts/gates.sh")
        if rh_tmp is None:
            raise Refusal(70, "missing_red_harness" if rh_blob == "missing" else "red_harness_blob_mismatch")
        try:
            os.unlink(rh_tmp)
        except OSError:
            pass
        red_harness_blob, red_harness_sha256 = rh_blob, rh_sha
        check_shas = [(side_full, True)]
        if flags.get("witness-side") == "green":
            check_shas.append((red_full, False))
        for shaf, is_side in check_shas:
            ent = tree_entry(repo, shaf, flags["file"])
            if not ent or ent[1] != "blob" or ent[0] not in ("100644", "100755"):
                raise Refusal(84, "invalid_path")
            if is_side:
                witness_blob = ent[2]
    rc, _, _ = git(repo, "merge-base", "--is-ancestor", db, side_full)
    if rc != 0:
        raise Refusal(82, "base_not_ancestor")
    if mode == "witness" and flags.get("witness-side") == "green":
        rc, _, _ = git(repo, "merge-base", "--is-ancestor", red_full, side_full)
        if rc != 0:
            raise Refusal(82, "red_not_ancestor_of_expect")

    # 81 dirty tree (status exit code is evidence)
    rc, st, _ = git(wt, "status", "--porcelain")
    if rc != 0:
        raise Refusal(70, "git_status_failed")
    if st.strip():
        raise Refusal(81, "worktree_dirty")

    # 80 HEAD vs side sha (verified HEAD reused by the execution phase)
    rc, head, _ = git(wt, "rev-parse", "HEAD")
    if rc != 0:
        raise Refusal(83, "oracle_absent_at_base")
    if head != side_full:
        raise Refusal(80, "expect_mismatch")

    # trusted tier policy: dispatch-base adapter raw blob
    try:
        base_adapter = json.loads(pins["adapter"][1].decode("utf-8"))
    except Exception:
        raise Refusal(83, "oracle_absent_at_base")
    err = validate_adapter(base_adapter)
    if err:
        raise Refusal(70, "adapter_invalid:" + err)
    base_harness_b = pins["harness"][1]

    # 86 tier underclassified, decided from dispatch-base adapter raw blob
    if flags["tier"] in ("light", "standard"):
        rc, diff_b, _ = git_bytes(repo, "diff", "-z", "--name-only", "--no-renames", db, side_full)
        if rc != 0:
            raise Refusal(70, "git_diff_failed")
        names = [n.decode("utf-8", "surrogateescape") for n in diff_b.split(b"\0") if n]
        bp = base_adapter.get("boundary_paths", [])
        for name in names:
            if any(fnmatch.fnmatch(name, g) for g in bp):
                raise Refusal(86, "tier_underclassified")
        for p in ("scripts/gates.sh", "pipeline.adapter.json"):
            _, b_side, _ = git(repo, "rev-parse", f"{side_full}:{p}")
            _, b_db, _ = git(repo, "rev-parse", f"{db}:{p}")
            if b_side != b_db:
                raise Refusal(86, "tier_underclassified")

    # execution recipe: reviewed side adapter for gates, red adapter for both witness sides
    if mode == "witness":
        exec_sha, exec_reason = red_full, "missing_red_adapter"
    else:
        exec_sha, exec_reason = side_full, "missing_side_adapter"
    exec_adapter, exec_adapter_b = load_adapter_at(repo, exec_sha, "pipeline.adapter.json", exec_reason)
    if mode == "witness":
        werr = witness_recipe_check(repo, red_full, exec_adapter)
        if werr:
            raise Refusal(70, werr)

    return {"repo": repo, "repo_name": repo_name, "wt": wt, "db": db, "side": side_full,
            "expect": expect_full, "red": red_full, "head": head, "tier": flags["tier"],
            "witness_blob": witness_blob,
            "red_harness_blob": red_harness_blob, "red_harness_sha256": red_harness_sha256,
            "run_comps": (repo_name, inc, side_full, rid),
            "base_adapter": base_adapter, "adapter": exec_adapter,
            "base_adapter_bytes": pins["adapter"][1], "base_harness_bytes": base_harness_b,
            "base_harness_blob": pins["harness"][0], "base_harness_sha256": sha256_bytes(base_harness_b),
            "base_adapter_blob": pins["adapter"][0], "base_adapter_sha256": sha256_bytes(pins["adapter"][1]),
            "adapter_bytes": exec_adapter_b,
            "rid": rid, "rid_src": rid_src, "inc": inc, "ev_root": ev_root_real, "run_dir": run_dir,
            "mode": mode}


def classify_child(rc):
    if rc < 0:
        return {"child_rc": rc, "signal": -rc, "outcome": "signal_or_host"}
    if rc == 0:
        return {"child_rc": 0, "signal": None, "outcome": "passed"}
    return {"child_rc": rc, "signal": None, "outcome": "failed"}


def glob_files(wt, patterns):
    out = []
    for pat in patterns or []:
        out += glob.glob(os.path.join(wt, pat), recursive=True)
    return [p for p in out if os.path.isfile(p)]


def glob_matched_at(repo, sha, patterns):
    rc, out, _ = git(repo, "ls-tree", "-r", "--name-only", sha)
    names = out.splitlines() if rc == 0 else []
    return any(any(fnmatch.fnmatch(n, pat) for n in names) for pat in (patterns or []))


def normalize_cmd(cmd):
    """argv list by default; a shell is opt-in via {"cmd": ..., "shell": true}. No punctuation guessing."""
    if isinstance(cmd, dict):
        inner = cmd.get("cmd")
        shell = bool(cmd.get("shell"))
    else:
        inner, shell = cmd, False
    if isinstance(inner, str):
        if shell:
            return inner, True
        return shlex.split(inner), False
    return list(inner), shell


def run_child(cmd, cwd, logf, report_path=None, extra_env=None):
    argv, shell = normalize_cmd(cmd)
    logf.write(f"\n$ {argv}\n")
    env = {k: v for k, v in os.environ.items() if k not in STRIP_ENV and k != "GATES_STAGE"}
    if report_path:
        env["GATES_JSON_REPORT"] = report_path
    if extra_env:
        env.update({k: str(v) for k, v in extra_env.items()})
    p = subprocess.run(argv, shell=shell, cwd=cwd, stdout=subprocess.PIPE, stderr=subprocess.STDOUT, env=env)
    logf.write(p.stdout.decode("utf-8", "replace"))
    return p.returncode


def subst_cmd(cmd, **kw):
    def sub(x):
        for k, v in kw.items():
            x = x.replace("{" + k + "}", "" if v is None else str(v))
        return x
    if isinstance(cmd, dict):
        d = dict(cmd)
        d["cmd"] = subst_cmd(d["cmd"], **kw)
        return d
    if isinstance(cmd, str):
        return sub(cmd)
    return [sub(x) for x in cmd]


def load_jest_json(path):
    if not os.path.isfile(path):
        return None
    try:
        with open(path) as fh:
            return json.load(fh)
    except Exception:
        return None


def probe_mem_cgroup(adapter):
    """A controller in cgroup.controllers is an advertisement, not enforcement (Item 14: Docker discarded --memory).
    Probe the same Docker context: start a disposable container with a known limit and read the effective limit
    from inside. Enforced only when the limit is numeric and <= requested; otherwise unverified."""
    image = (adapter or {}).get("mem_probe_image") or "alpine"
    limit = 64 * 1024 * 1024
    if shutil.which("docker") is None:
        return False, "unverified:no_docker"
    try:
        p = subprocess.run(
            ["docker", "run", "--rm", "--pull=never", "--memory=64m", "--memory-swap=64m",
             "--entrypoint", "/bin/sh", image, "-c", "cat /sys/fs/cgroup/memory.max 2>/dev/null || cat /sys/fs/cgroup/memory/memory.limit_in_bytes 2>/dev/null"],
            capture_output=True, text=True, timeout=40)
    except Exception as e:
        return False, f"unverified:probe_error:{type(e).__name__}"
    if p.returncode != 0:
        return False, "unverified:container_failed"
    raw = (p.stdout or "").strip().splitlines()
    val = raw[-1].strip() if raw else ""
    if not val.isdigit():
        return False, f"unverified:limit={val or 'empty'}"
    n = int(val)
    if n <= 0 or n > limit:
        return False, f"unverified:limit={n}"
    return True, f"enforced:{n}"


def host_caps(adapter=None):
    caps = {}
    for t in ("bun", "node", "cargo", "docker"):
        caps[t] = shutil.which(t) is not None
    enforced, probe = probe_mem_cgroup(adapter)
    caps["mem_cgroup"] = enforced
    caps["mem_cgroup_probe"] = probe
    return caps


def check_requires(ctx, mconf):
    caps = ctx.setdefault("caps", host_caps(ctx.get("adapter")))
    missing = []
    for r in mconf.get("requires") or []:
        if r.startswith("docker_image:"):
            ref = r.split(":", 1)[1]
            if not caps.get("docker"):
                missing.append(r)
                continue
            try:
                p = subprocess.run(["docker", "image", "inspect", ref], capture_output=True, timeout=30)
            except Exception:
                missing.append(r)
                continue
            if p.returncode != 0:
                missing.append(r)
        elif not caps.get(r, False):
            missing.append(r)
    return missing


def free_port():
    import socket
    s = socket.socket()
    s.bind(("127.0.0.1", 0))
    port = s.getsockname()[1]
    s.close()
    return port


def run_lifecycle(flags, ctx, logf, record, mconf, body):
    """requires (pre-allocation) -> setup -> body -> teardown in finally. Cleanup failure is never green."""
    missing = check_requires(ctx, mconf)
    record["capabilities"] = {k: v for k, v in ctx["caps"].items()}
    record["mem_cgroup_probe"] = ctx["caps"].get("mem_cgroup_probe")
    pins = [r.split(":", 1)[1] for r in (mconf.get("requires") or [])
            if isinstance(r, str) and r.startswith("docker_image:")]
    record["capability_probe"] = {
        "mem_cgroup_image": (ctx.get("adapter") or {}).get("mem_probe_image"),
        "mem_cgroup_limit_bytes": 64 * 1024 * 1024,
        "mem_cgroup_result": ctx["caps"].get("mem_cgroup_probe"),
        "docker_image_pins": pins,
    }
    if missing:
        record["outcome"] = "harness_error"
        record["refusal_reason"] = "missing_capability:" + ",".join(missing)
        record["harness_rc"] = 70
        return 70
    port = free_port()
    env = {k: str(v).replace("{db_port}", str(port)) for k, v in (mconf.get("env") or {}).items()}
    env["GATES_OWNER"] = ctx["rid"]
    env["GATES_RUN_ID"] = ctx["rid"]
    env["GATES_STATE_FILE"] = ctx.get("state_path", "")
    if pins:
        env["GATES_PG_IMAGE_PIN"] = pins[0]
    ctx["mode_env"] = env
    lifecycle = {"port": port, "owner": ctx["rid"], "setup_rc": None, "teardown_rc": None}
    record["lifecycle"] = lifecycle
    setup_ok = False
    rc_out = 70
    teardown_rc = 0
    exc = None
    try:
        setup_ok = True
        for raw in mconf.get("setup") or []:
            cmd = subst_cmd(raw, db_port=port, owner=ctx["rid"], json=ctx.get("report_path") or "")
            rc = run_child(cmd, ctx["wt"], logf, ctx.get("report_path"), extra_env=env)
            if rc != 0:
                setup_ok = False
                lifecycle["setup_rc"] = rc
                break
        if setup_ok:
            lifecycle["setup_rc"] = 0
            try:
                if ctx.get("state_path") and os.path.isfile(ctx["state_path"]):
                    with open(ctx["state_path"]) as sfh:
                        lifecycle["state"] = json.load(sfh)
                    lifecycle["container_id"] = lifecycle["state"].get("container_id")
            except Exception as e:
                lifecycle["state_error"] = type(e).__name__
            record["lifecycle"] = lifecycle
            rc_out = body(flags, ctx, logf, record)
            record["result_outcome"] = record.get("outcome")
        else:
            record["outcome"] = "harness_error"
            record["refusal_reason"] = "setup_failed"
    except Exception as e:
        exc = e
    finally:
        try:
            for raw in mconf.get("teardown") or []:
                cmd = subst_cmd(raw, db_port=port, owner=ctx["rid"], json=ctx.get("report_path") or "")
                rc = run_child(cmd, ctx["wt"], logf, None, extra_env=env)
                if rc != 0:
                    teardown_rc = rc
                    lifecycle["teardown_rc"] = rc
                    break
        except Exception as e:
            teardown_rc = 70
            lifecycle["teardown_rc"] = 70
            lifecycle["teardown_error"] = type(e).__name__
    if teardown_rc != 0:
        record["outcome"] = "harness_error"
        record["refusal_reason"] = "teardown_failed"
        record["harness_rc"] = 70
        return 70
    if exc is not None:
        record["outcome"] = "harness_error"
        record["refusal_reason"] = f"exception:{type(exc).__name__}"
        record["harness_rc"] = 70
        return 70
    record["harness_rc"] = rc_out
    return rc_out


def is_int(v):
    return isinstance(v, int) and not isinstance(v, bool)


def do_gate_run(flags, ctx, logf, record):
    adapter = ctx["adapter"]
    m = flags["mode"]
    modes = adapter.get("modes") or {}
    mconf = modes.get(m)
    if not isinstance(mconf, dict) or not isinstance(mconf.get("commands"), list) or not mconf["commands"]:
        record["outcome"], record["refusal_reason"] = "harness_error", "missing_mode_config"
        record["harness_rc"] = 70
        return 70
    patterns = mconf.get("spec_glob")
    if patterns:
        if not glob_files(ctx["wt"], patterns):
            if glob_matched_at(ctx["repo"], ctx["db"], patterns):
                record["outcome"], record["refusal_reason"] = "failed", "writer_deleted_spec"
                return 1
            record["outcome"], record["refusal_reason"] = "harness_error", "empty_glob_from_adapter"
            return 70
    jpath = ctx["report_path"] if mconf.get("json_report") else None
    if jpath and os.path.exists(jpath):
        os.remove(jpath)
    steps = record.get("steps", [])
    outcome = "passed"
    for raw in mconf.get("commands", []):
        cmd = subst_cmd(raw, json=jpath or "")
        rc = run_child(cmd, ctx["wt"], logf, jpath, extra_env=ctx.get("mode_env"))
        c = classify_child(rc)
        steps.append({"command": cmd, **c})
        if c["outcome"] == "signal_or_host":
            outcome = "signal_or_host"
            break
        if c["outcome"] == "failed":
            outcome = "failed"
            break
    record["steps"] = steps
    if not steps:
        record["outcome"], record["refusal_reason"] = "harness_error", "missing_mode_config"
        return 70
    bad = [s for s in steps if s["outcome"] != "passed"]
    pick = bad[0] if bad else steps[-1]
    record["child_rc"] = pick["child_rc"]
    record["signal"] = pick.get("signal")
    # preserve a known child failure/signal before validating success evidence
    if outcome == "signal_or_host":
        record["outcome"] = "signal_or_host"
        return 1
    if outcome == "failed":
        record["outcome"] = "failed"
        return 1
    if jpath:
        j = load_jest_json(jpath)
        if j is None:
            record["outcome"], record["refusal_reason"] = "harness_error", "missing_json_report"
            return 70
        if not isinstance(j, dict):
            record["outcome"], record["refusal_reason"] = "harness_error", "invalid_json_report"
            return 70
        total, pending = j.get("numTotalTests"), j.get("numPendingTests")
        passed_n, failed_n = j.get("numPassedTests"), j.get("numFailedTests")
        record.update({"numTotalTests": total, "numPendingTests": pending,
                       "numPassedTests": passed_n, "numFailedTests": failed_n})
        if (not all(is_int(v) for v in (total, pending, passed_n, failed_n))
                or total <= 0 or pending != 0 or passed_n <= 0 or failed_n != 0
                or passed_n + failed_n != total):
            record["outcome"] = "failed"
            return 1
    record["outcome"] = "passed"
    return 0


def witness_result(j, wt, requested_file):
    """Require the exact canonical suite file under wt and internally consistent native statuses."""
    if not isinstance(j, dict):
        return None, "report_not_object"
    success = j.get("success")
    if not isinstance(success, bool):
        return None, "success_flag"
    tr = j.get("testResults")
    if not isinstance(tr, list) or len(tr) != 1 or not isinstance(tr[0], dict):
        return None, "test_results_shape"
    suite_status = tr[0].get("status")
    if suite_status not in ("passed", "failed"):
        return None, "suite_status"
    name = tr[0].get("name")
    expected = os.path.realpath(os.path.join(wt, requested_file))
    if not isinstance(name, str) or not name or os.path.realpath(name) != expected:
        return None, "suite_name"
    ar = tr[0].get("assertionResults")
    if not isinstance(ar, list) or len(ar) != 1 or not isinstance(ar[0], dict):
        return None, "assertions_shape"
    res = ar[0]
    full = res.get("fullName")
    if not isinstance(full, str) or not full.strip():
        return None, "fullname"
    status = res.get("status")
    if status not in ("passed", "failed"):
        return None, "assertion_status"
    if status != suite_status or success != (status == "passed"):
        return None, "status_conflict"
    msgs = res.get("failureMessages")
    if not isinstance(msgs, list) or not all(isinstance(m, str) for m in msgs):
        return None, "failure_messages"
    return res, None


def do_witness(flags, ctx, logf, record):
    adapter = ctx["adapter"]
    mconf = (adapter.get("modes") or {}).get("witness")
    if not isinstance(mconf, dict) or not mconf.get("command"):
        record["outcome"], record["refusal_reason"] = "harness_error", "missing_mode_config"
        record["harness_rc"] = 70
        return 70
    jpath = ctx["report_path"]
    if os.path.exists(jpath):
        os.remove(jpath)
    cmd = subst_cmd(mconf.get("command"), file="./" + flags["file"], json=jpath)
    rc = run_child(cmd, ctx["wt"], logf, jpath, extra_env=ctx.get("mode_env"))
    c = classify_child(rc)
    steps = record.get("steps", [])
    steps.append({"command": cmd, **c})
    record["steps"] = steps
    record["child_rc"] = c["child_rc"]
    record["signal"] = c["signal"]
    record["witness_path"] = flags["file"]
    record["expect_failure"] = normalize_expect_failure(flags["expect-failure"])
    if c["outcome"] == "signal_or_host":
        record["outcome"] = "signal_or_host"
        return 1
    j = load_jest_json(jpath)
    if j is None or not isinstance(j, dict):
        record["outcome"], record["refusal_reason"] = "not_run", "no_json_report"
        return 1
    total, pending = j.get("numTotalTests"), j.get("numPendingTests")
    passed_n, failed_n = j.get("numPassedTests"), j.get("numFailedTests")
    record.update({"numTotalTests": total, "numPendingTests": pending,
                   "numPassedTests": passed_n, "numFailedTests": failed_n})
    if not all(is_int(v) for v in (total, pending, passed_n, failed_n)):
        record["outcome"], record["refusal_reason"] = "not_run", "invalid_counts"
        return 1
    if total != 1 or pending != 0 or passed_n + failed_n != 1:
        record["outcome"], record["refusal_reason"] = "not_run", "invalid_counts"
        return 1
    res, err = witness_result(j, ctx["wt"], flags["file"])
    if err:
        record["outcome"], record["refusal_reason"] = "not_run", "invalid_report:" + err
        return 1
    full = res.get("fullName")
    status = res.get("status")
    msgs = res.get("failureMessages")
    first = msgs[0].splitlines()[0] if msgs and msgs[0].splitlines() else ""
    record["fullName"] = full
    record["witness_first_line"] = first
    prefix = record["expect_failure"][1:]
    side = flags["witness-side"]
    if side == "red":
        if (c["child_rc"] == 1 and status == "failed" and passed_n == 0 and failed_n == 1
                and msgs and first.startswith(prefix)):
            record["outcome"] = "passed"
            return 0
        record["outcome"], record["refusal_reason"] = "not_run", "red_witness_invalid"
        return 1
    if (c["child_rc"] == 0 and status == "passed" and passed_n == 1 and failed_n == 0
            and msgs == []):
        record["outcome"] = "passed"
        return 0
    if (c["child_rc"] == 1 and status == "failed" and passed_n == 0 and failed_n == 1
            and msgs and first.startswith(prefix)):
        record["outcome"] = "failed"
        return 1
    record["outcome"], record["refusal_reason"] = "not_run", "green_witness_invalid"
    return 1


def witness_blobs(repo, sha, adapter):
    out = {}
    for p in adapter.get("witness_side_paths", []):
        rc, v, _ = git(repo, "rev-parse", f"{sha}:{p}")
        out[p] = v if rc == 0 else "missing"
    return out


def witness_evidence(repo, sha, adapter):
    """Returns (side_blobs, recipe_blobs, err). Lookup errors are never masked as 'missing'."""
    blobs = witness_blobs(repo, sha, adapter)
    bad = [k for k, v in blobs.items() if not SHA_RE.match(v or "")]
    if bad:
        return None, None, "oracle_lookup_failed:" + ",".join(sorted(bad))
    recipe = {}
    for p in adapter.get("witness_exec_paths", []):
        rc, v, _ = git(repo, "rev-parse", f"{sha}:{p}")
        if rc != 0 or not SHA_RE.match(v):
            return None, None, "oracle_lookup_failed:" + p
        recipe[p] = v
    return blobs, recipe, None


def git_blob_id(repo, data):
    p = subprocess.run(["git", "-C", repo, "hash-object", "-t", "blob", "--stdin"], input=data, capture_output=True)
    return p.stdout.decode().strip() if p.returncode == 0 else ""


def materialize_blob(repo, ref):
    """Raw blob bytes for ref; returns (path, blob_id, sha256) or (None, 'missing'|'blob_mismatch', None)."""
    rc, data, _ = git_bytes(repo, "cat-file", "blob", ref)
    if rc != 0:
        return None, "missing", None
    blob_id = git_blob_id(repo, data)
    _, ref_blob, _ = git(repo, "rev-parse", ref)
    if not blob_id or blob_id != ref_blob:
        return None, "blob_mismatch", None
    fd, tmp = tempfile.mkstemp(prefix="gates-blob-", suffix=".sh")
    with os.fdopen(fd, "wb") as fh:
        fh.write(data)
    return tmp, blob_id, sha256_bytes(data)


def preflight_doc(outcome, reason, code, mode=None):
    doc = {"outcome": outcome, "refusal_reason": reason, "harness_rc": code, "stage": "preflight"}
    if mode:
        doc["mode"] = mode
    return doc


def measure_entry():
    p = os.environ.get("GATES_SELF") or ""
    if not p:
        return None, None
    try:
        with open(p, "rb") as fh:
            data = fh.read()
    except OSError:
        return None, None
    return data, sha256_bytes(data)


def with_exec(doc):
    data, sha = measure_entry()
    if data is not None:
        doc["harness_blob"] = git_blob_sha1(data)
        doc["harness_sha256"] = sha
        doc["executed_from"] = "entry-bytes"
    return doc


def run_preflight_entry(argv, flags):
    """Chair-owned preflight entry: preflight only from the pinned dispatch-base raw blob.
    No candidate code, no children, no fallback. Entry bytes must equal the base harness blob."""
    wd = flags["workdir"]
    rc, repo, _ = git(wd, "rev-parse", "--show-toplevel")
    repo = repo or os.path.abspath(wd)
    if rc != 0:
        print(json.dumps(preflight_doc("refused", "oracle_absent_at_base", 83, flags.get("target"))))
        return 83
    db = flags["dispatch-base"]
    if not SHA_RE.match(db):
        print(json.dumps(preflight_doc("refused", "invalid_sha", 84, flags.get("target"))))
        return 84
    rc, base_b, _ = git_bytes(repo, "cat-file", "blob", f"{db}:scripts/gates.sh")
    if rc != 0:
        print(json.dumps(preflight_doc("refused", "oracle_absent_at_base", 83, flags.get("target"))))
        return 83
    data, _ = measure_entry()
    if data is None or data != base_b:
        print(json.dumps(with_exec(preflight_doc("harness_error", "entry_not_dispatch_base", 70, flags.get("target")))))
        return 70
    tmp, blob_id, sha = materialize_blob(repo, f"{db}:scripts/gates.sh")
    if tmp is None:
        if blob_id == "missing":
            print(json.dumps(preflight_doc("refused", "oracle_absent_at_base", 83, flags.get("target"))))
            return 83
        print(json.dumps(preflight_doc("harness_error", "base_harness_blob_mismatch", 70, flags.get("target"))))
        return 70
    target = flags["target"]
    target_argv = []
    i = 0
    while i < len(argv):
        a = argv[i]
        if a == "--mode":
            target_argv += ["--mode", target]
            i += 2
            continue
        if a == "--target":
            i += 2
            continue
        if a == "--json":
            target_argv.append(a)
            i += 1
            continue
        if a.startswith("--"):
            target_argv += [a, argv[i + 1]]
            i += 2
            continue
        target_argv.append(a)
        i += 1
    env = dict(os.environ)
    env["GATES_STAGE"] = "preflight"
    env.pop("GATES_SELF", None)
    try:
        p = subprocess.run(["bash", tmp, *target_argv], env=env)
        return p.returncode
    finally:
        try:
            os.unlink(tmp)
        except OSError:
            pass


def run_base_preflight(argv, flags):
    """Normal first stage: preflight only from pinned dispatch-base raw harness blob.
    argv carries the full SHAs resolved once by resolve_invocation."""
    db, wd = flags.get("dispatch-base"), flags.get("workdir")
    if not db or not wd or not SHA_RE.match(db):
        return None
    rc, repo, _ = git(wd, "rev-parse", "--show-toplevel")
    repo = repo or os.path.abspath(wd)
    if rc != 0:
        return None
    tmp, blob_id, sha = materialize_blob(repo, f"{db}:scripts/gates.sh")
    if tmp is None:
        if blob_id == "missing":
            print(json.dumps(preflight_doc("refused", "oracle_absent_at_base", 83)))
            return 83
        print(json.dumps(preflight_doc("harness_error", "base_harness_blob_mismatch", 70)))
        return 70
    env = dict(os.environ)
    env["GATES_STAGE"] = "preflight"
    env.pop("GATES_SELF", None)
    try:
        p = subprocess.run(["bash", tmp, *argv], env=env, capture_output=True, text=True)
        if p.returncode != 0:
            sys.stdout.write(p.stdout)
            sys.stderr.write(p.stderr)
            return p.returncode
        return None
    finally:
        try:
            os.unlink(tmp)
        except OSError:
            pass


def run_red_harness(argv, flags):
    """Witness execution harness is the --red raw blob on both sides; no local fallback."""
    if flags.get("mode") != "witness":
        return None
    wd = flags["workdir"]
    rc, repo, _ = git(wd, "rev-parse", "--show-toplevel")
    repo = repo or os.path.abspath(wd)
    if rc != 0:
        return None
    red_full = flags.get("red") or ""
    if not SHA_RE.match(red_full):
        return None  # preflight classifies
    tmp, blob_id, sha = materialize_blob(repo, f"{red_full}:scripts/gates.sh")
    if tmp is None:
        if blob_id == "missing":
            print(json.dumps(preflight_doc("harness_error", "missing_red_harness", 70)))
            return 70
        print(json.dumps(preflight_doc("harness_error", "red_harness_blob_mismatch", 70)))
        return 70
    env = dict(os.environ)
    env["GATES_STAGE"] = "execute"
    env.pop("GATES_SELF", None)
    try:
        p = subprocess.run(["bash", tmp, *argv], env=env)
        return p.returncode
    finally:
        try:
            os.unlink(tmp)
        except OSError:
            pass


def reserve_run_dir(ctx):
    """Reserve the per-run evidence directory with exclusive mkdir while holding OS directory
    handles: every component is opened or created via dir_fd with O_NOFOLLOW, so a parent replaced
    by a symlink after validation cannot redirect a later write outside the checked root.
    Returns (code, fds): 85 = already exists, 70 = structural failure (ctx['reserve_reason'])."""
    comps = list(ctx["run_comps"])
    fds = []

    def close_all():
        for f in fds:
            try:
                os.close(f)
            except OSError:
                pass

    try:
        root = ctx["ev_root"]
        try:
            fd = os.open(root, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
        except FileNotFoundError:
            parent = os.path.dirname(root)
            if parent:
                os.makedirs(parent, exist_ok=True)
            os.mkdir(root, 0o755)
            fd = os.open(root, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
        except OSError as e:
            ctx["reserve_reason"] = "evidence_path_symlink" if e.errno in (errno.ELOOP, errno.ENOTDIR) else "evidence_io_failed"
            return 70, []
        fds.append(fd)
        for i, comp in enumerate(comps):
            last = i == len(comps) - 1
            try:
                nfd = os.open(comp, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW, dir_fd=fd)
                if last:
                    close_all()
                    return 85, []
            except FileNotFoundError:
                try:
                    os.mkdir(comp, 0o755, dir_fd=fd)
                except FileExistsError:
                    if last:
                        close_all()
                        return 85, []
                except OSError:
                    close_all()
                    ctx["reserve_reason"] = "evidence_io_failed"
                    return 70, []
                try:
                    nfd = os.open(comp, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW, dir_fd=fd)
                except OSError as e:
                    close_all()
                    ctx["reserve_reason"] = "evidence_path_symlink" if e.errno in (errno.ELOOP, errno.ENOTDIR) else "evidence_io_failed"
                    return 70, []
            except OSError as e:
                close_all()
                ctx["reserve_reason"] = "evidence_path_symlink" if e.errno in (errno.ELOOP, errno.ENOTDIR) else "evidence_io_failed"
                return 70, []
            fds.append(nfd)
            fd = nfd
        ctx["run_fds"] = fds
        return 0, fds
    except OSError:
        close_all()
        ctx["reserve_reason"] = "evidence_io_failed"
        return 70, []


def open_run_file(ctx, name):
    """Exclusive, no-symlink file creation inside the held run directory handle."""
    return os.open(name, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, 0o644,
                   dir_fd=ctx["run_fds"][-1])


def run_harness(flags, json_out, rest):
    mode = flags["mode"]
    record = {"outcome": None, "harness_rc": None, "stage": "preflight", "mode": mode,
              "tier": flags.get("tier"), "run_id_source": None}
    try:
        validate(flags)
        ctx = preflight(flags)
    except Refusal as r:
        record["outcome"] = "harness_error" if r.code == 70 else "refused"
        record["refusal_reason"] = r.reason
        record["harness_rc"] = r.code
        record["stage"] = "preflight"
        print(json.dumps(record))
        return r.code

    rc_dir, run_fds = reserve_run_dir(ctx)
    if rc_dir == 85:
        record["outcome"], record["harness_rc"], record["refusal_reason"] = "refused", 85, "evidence_exists"
        print(json.dumps(record))
        return 85
    if rc_dir != 0:
        record["outcome"], record["harness_rc"], record["refusal_reason"] = "harness_error", 70, ctx.get("reserve_reason") or "evidence_io_failed"
        print(json.dumps(record))
        return 70
    run_dir = ctx["run_dir"]
    ev_path = os.path.join(run_dir, f"{mode}.json")
    log_path = os.path.join(run_dir, f"{mode}.log")
    report_path = os.path.join(run_dir, f"{mode}.report.json")
    ctx["ev_path"], ctx["log_path"], ctx["report_path"] = ev_path, log_path, report_path
    ctx["state_path"] = os.path.join(run_dir, "lifecycle.json")
    repo, db, wt, side = ctx["repo"], ctx["db"], ctx["wt"], ctx["side"]

    def fail_record(code, reason, outcome=None):
        record["outcome"] = outcome or ("harness_error" if code == 70 else "refused")
        record["harness_rc"] = code
        record["refusal_reason"] = reason
        try:
            fd = open_run_file(ctx, f"{mode}.json")
            with os.fdopen(fd, "w") as fh:
                json.dump(record, fh, indent=2, sort_keys=True)
        except OSError:
            pass
        print(json.dumps(record))
        return code

    # executing harness identity measured from the bytes actually run (wrapper pins GATES_SELF=$0)
    self_path = os.environ.get("GATES_SELF") or ""
    try:
        with open(self_path, "rb") as fh:
            cur_bytes = fh.read()
    except OSError:
        cur_bytes = None
    expected_ref = f"{ctx['red']}:scripts/gates.sh" if mode == "witness" else f"{side}:scripts/gates.sh"
    _, expected_blob, _ = git(repo, "rev-parse", expected_ref)
    exec_blob = git_blob_id(repo, cur_bytes) if cur_bytes is not None else ""
    if cur_bytes is None or not exec_blob or exec_blob != expected_blob:
        record["stage"] = "run"
        record["expected_harness_blob"] = expected_blob
        record["executing_harness_blob"] = exec_blob
        return fail_record(70, "harness_blob_mismatch")

    # execution-boundary cleanliness re-check is enforced before any gate child; verified HEAD reused
    rc_st, st_out, _ = git(wt, "status", "--porcelain")
    if rc_st != 0:
        return fail_record(70, "git_status_failed")
    if st_out.strip():
        return fail_record(81, "worktree_dirty")
    record.update({
        "stage": "run", "repo": ctx["repo_name"], "repo_path": repo,
        "json_report_path": report_path,
        "witness_path": flags.get("file"),
        "head": ctx["head"],
        "expect": ctx.get("expect"),
        "red": ctx.get("red"),
        "dispatch_base": ctx["db"],
        "side": side,
        "tier": ctx.get("tier"),
        "porcelain_empty": True,
        "run_id": ctx["rid"], "run_id_source": ctx["rid_src"],
        "harness_blob": exec_blob,
        "harness_sha256": sha256_bytes(cur_bytes),
        "adapter_sha256": sha256_bytes(ctx["adapter_bytes"]),
        "dispatch_base_harness_blob": ctx["base_harness_blob"],
        "dispatch_base_adapter_blob": ctx["base_adapter_blob"],
        "dispatch_base_harness_sha256": ctx["base_harness_sha256"],
        "dispatch_base_adapter_sha256": ctx["base_adapter_sha256"],
    })
    if mode == "witness":
        record["witness_side"] = flags["witness-side"]
        record["witness_blob"] = ctx.get("witness_blob")
        record["red_harness_blob"] = ctx.get("red_harness_blob")
        record["red_harness_sha256"] = ctx.get("red_harness_sha256")
        try:
            record["runner_identity"] = compute_runner_identity(wt, ctx["adapter"])
        except Refusal as r:
            return fail_record(r.code, r.reason)
        blobs, recipe, werr = witness_evidence(repo, side, ctx["adapter"])
        if werr:
            return fail_record(70, werr)
        record["witness_side_blobs"] = blobs
        record["witness_recipe_blobs"] = recipe
    mconf = (ctx["adapter"].get("modes") or {}).get(mode) or {}
    body = do_witness if mode == "witness" else do_gate_run
    try:
        logf = os.fdopen(open_run_file(ctx, f"{mode}.log"), "w")
        with logf:
            rc = run_lifecycle(flags, ctx, logf, record, mconf, body)
    except OSError:
        return fail_record(70, "evidence_io_failed")
    record["log_path"] = log_path
    record["harness_rc"] = rc
    record["stage"] = "run"
    try:
        fd = open_run_file(ctx, f"{mode}.json")
        with os.fdopen(fd, "w") as fh:
            json.dump(record, fh, indent=2, sort_keys=True)
    except OSError:
        return fail_record(70, "evidence_io_failed")
    print(json.dumps(record))
    return rc


# ---- pair check (comparison helper: reads two records, no cross-run state) ----
PAIR_FIELDS = ("red", "expect", "dispatch_base", "witness_path", "witness_blob",
               "harness_blob", "harness_sha256", "adapter_sha256",
               "dispatch_base_harness_blob", "dispatch_base_adapter_blob",
               "dispatch_base_harness_sha256", "dispatch_base_adapter_sha256",
               "witness_side_blobs", "witness_recipe_blobs", "expect_failure",
               "tier", "runner_identity",
               "numTotalTests", "numPendingTests", "fullName", "outcome")
REQUIRED_RECORD_KEYS = ("mode", "outcome", "stage", "harness_rc", "child_rc", "signal",
                        "witness_side", "head", "red", "dispatch_base", "witness_blob",
                        "harness_blob", "harness_sha256", "adapter_sha256",
                        "red_harness_blob", "red_harness_sha256",
                        "dispatch_base_harness_blob", "dispatch_base_adapter_blob",
                        "dispatch_base_harness_sha256", "dispatch_base_adapter_sha256",
                        "witness_side_blobs", "witness_recipe_blobs", "witness_path", "fullName",
                        "runner_identity",
                        "numTotalTests", "numPendingTests", "numPassedTests", "numFailedTests",
                        "porcelain_empty", "tier", "repo_path")


def repo_git_blob_bytes(repo, sha, rel):
    if not repo or not SHA_RE.match(str(sha)):
        return None
    rc, data, _ = git_bytes(repo, "cat-file", "blob", f"{sha}:{rel}")
    return data if rc == 0 else None


def repo_git_obj(repo, sha, rel):
    if not repo or not SHA_RE.match(str(sha)):
        return None
    rc, v, _ = git(repo, "rev-parse", f"{sha}:{rel}")
    return v if rc == 0 and SHA_RE.match(v) else None


def validate_witness_record(doc):
    errs = []
    if not isinstance(doc, dict):
        return ["record_not_object"]
    for k in REQUIRED_RECORD_KEYS:
        if k not in doc:
            errs.append("missing:" + k)
    if doc.get("mode") != "witness":
        errs.append("mode")
    if doc.get("outcome") != "passed":
        errs.append("outcome")
    if doc.get("stage") != "run":
        errs.append("stage")
    if doc.get("porcelain_empty") is not True:
        errs.append("porcelain_empty")
    if doc.get("tier") not in ("light", "standard", "critical"):
        errs.append("tier")
    if not is_int(doc.get("harness_rc")) or doc.get("harness_rc") != 0:
        errs.append("harness_rc")
    side = doc.get("witness_side")
    if side not in ("red", "green"):
        errs.append("witness_side")
    repo = doc.get("repo_path")
    if not isinstance(repo, str) or not os.path.isabs(repo) or not os.path.isdir(repo):
        errs.append("repo_path")
        repo = None
    for k in ("head", "red", "dispatch_base", "witness_blob", "harness_blob",
              "red_harness_blob", "dispatch_base_harness_blob", "dispatch_base_adapter_blob"):
        v = doc.get(k)
        if not isinstance(v, str) or not SHA_RE.match(v):
            errs.append("sha:" + k)
    for k in ("adapter_sha256", "harness_sha256", "red_harness_sha256",
              "dispatch_base_harness_sha256", "dispatch_base_adapter_sha256"):
        v = doc.get(k)
        if not isinstance(v, str) or not HEX64_RE.match(v):
            errs.append("hex:" + k)
    if doc.get("red_harness_blob") != doc.get("harness_blob") or doc.get("red_harness_sha256") != doc.get("harness_sha256"):
        errs.append("red_harness_blob")
    if not is_int(doc.get("child_rc")):
        errs.append("child_rc")
    if "signal" not in doc or doc.get("signal") is not None:
        errs.append("signal")
    fp = doc.get("fullName")
    if not isinstance(fp, str) or not fp.strip():
        errs.append("fullName")
    sc = doc.get("side")
    if not isinstance(sc, str) or not SHA_RE.match(sc):
        errs.append("side")
    elif side == "red":
        if doc.get("head") != doc.get("red") or sc != doc.get("red"):
            errs.append("red_head")
    elif side == "green":
        e = doc.get("expect")
        if not isinstance(e, str) or not SHA_RE.match(e):
            errs.append("missing:expect")
        elif doc.get("head") != e or sc != e:
            errs.append("green_head")
        if doc.get("red") == e:
            errs.append("red_equals_expect")
    if side == "red" and doc.get("expect") is not None and not (isinstance(doc.get("expect"), str) and SHA_RE.match(doc["expect"])):
        errs.append("expect")
    wp = doc.get("witness_path")
    if not valid_rel_path(wp):
        errs.append("witness_path")
    else:
        ent = tree_entry(repo, doc.get("head"), wp) if (repo and SHA_RE.match(str(doc.get("head")))) else None
        if not ent or ent[1] != "blob" or ent[0] not in ("100644", "100755"):
            errs.append("witness_path:tree")
        elif ent[2] != doc.get("witness_blob"):
            errs.append("witness_blob:tree")
    ef = doc.get("expect_failure")
    if normalize_expect_failure(ef) is None:
        errs.append("expect_failure")
    ri = doc.get("runner_identity")
    if (not isinstance(ri, dict) or not valid_rel_path(ri.get("runner_path") or "")
            or not isinstance(ri.get("runner_sha256"), str) or not HEX64_RE.match(ri.get("runner_sha256") or "")
            or not isinstance(ri.get("transforms"), dict)
            or (ri.get("node_version") is not None and not isinstance(ri.get("node_version"), str))):
        errs.append("runner_identity")
    ws = doc.get("witness_side_blobs")
    wr = doc.get("witness_recipe_blobs")
    if not isinstance(ws, dict) or not ws:
        errs.append("witness_side_blobs")
    else:
        for k, v in ws.items():
            if not valid_rel_path(k) or not isinstance(v, str) or not SHA_RE.match(v):
                errs.append("witness_side_blobs:values")
                break
    if not isinstance(wr, dict) or not wr:
        errs.append("witness_recipe_blobs")
    else:
        for k, v in wr.items():
            if not valid_rel_path(k) or not isinstance(v, str) or not SHA_RE.match(v):
                errs.append("witness_recipe_blobs:values")
                break
    counts = [doc.get(k) for k in ("numTotalTests", "numPendingTests", "numPassedTests", "numFailedTests")]
    if not all(is_int(v) for v in counts):
        errs.append("counts_type")
    elif counts[0] != 1 or counts[1] != 0 or counts[2] + counts[3] != 1:
        errs.append("counts")
    if side == "red":
        if (not is_int(doc.get("numPassedTests")) or doc.get("numPassedTests") != 0
                or not is_int(doc.get("numFailedTests")) or doc.get("numFailedTests") != 1):
            errs.append("red_counts")
        if doc.get("child_rc") != 1 or doc.get("head") != doc.get("red"):
            errs.append("red_child")
        first = doc.get("witness_first_line")
        if not isinstance(first, str) or not isinstance(ef, str) or not first.startswith(ef[1:]):
            errs.append("witness_first_line")
    elif side == "green":
        if (not is_int(doc.get("numPassedTests")) or doc.get("numPassedTests") != 1
                or not is_int(doc.get("numFailedTests")) or doc.get("numFailedTests") != 0):
            errs.append("green_counts")
        if doc.get("child_rc") != 0:
            errs.append("green_child")
    # trusted expected manifest from the pinned red adapter, the red harness bytes and Git trees
    red_sha, db = doc.get("red"), doc.get("dispatch_base")
    if repo and SHA_RE.match(str(red_sha)) and SHA_RE.match(str(db)):
        red_adapter = repo_git_blob_bytes(repo, red_sha, "pipeline.adapter.json")
        if red_adapter is None:
            errs.append("oracle:red_adapter")
        else:
            if sha256_bytes(red_adapter) != doc.get("adapter_sha256"):
                errs.append("adapter_sha256:red_tree")
            try:
                adoc = json.loads(red_adapter.decode("utf-8"))
                aerr = validate_adapter(adoc)
            except Exception:
                adoc, aerr = None, "unreadable"
            if aerr:
                errs.append("oracle:adapter_invalid")
            else:
                tc = adoc.get("witness_toolchain") or {}
                if isinstance(ri, dict):
                    exp_path = next((t for t in (tc.get("runner") or []) if "/" in t), None)
                    if (list(ri.get("runner") or []) != list(tc.get("runner") or [])
                            or ri.get("runner_path") != exp_path):
                        errs.append("runner_identity:recipe")
                exp_side = set(adoc.get("witness_side_paths") or [])
                exp_exec = set(adoc.get("witness_exec_paths") or [])
                if isinstance(ws, dict) and set(ws.keys()) != exp_side:
                    errs.append("witness_side_blobs:keys")
                if isinstance(wr, dict) and set(wr.keys()) != exp_exec:
                    errs.append("witness_recipe_blobs:keys")
                side_sha = doc.get("head")
                if isinstance(ws, dict) and isinstance(side_sha, str) and SHA_RE.match(side_sha):
                    for k, v in ws.items():
                        if repo_git_obj(repo, side_sha, k) != v:
                            errs.append("witness_side_blobs:git")
                            break
                if isinstance(wr, dict) and isinstance(side_sha, str) and SHA_RE.match(side_sha):
                    for k, v in wr.items():
                        if repo_git_obj(repo, side_sha, k) != v:
                            errs.append("witness_recipe_blobs:git")
                            break
                    if "scripts/gates.sh" in wr and wr.get("scripts/gates.sh") != doc.get("harness_blob"):
                        errs.append("witness_recipe_blobs:harness_blob")
        rh_bytes = repo_git_blob_bytes(repo, red_sha, "scripts/gates.sh")
        if rh_bytes is None or sha256_bytes(rh_bytes) != doc.get("harness_sha256") or git_blob_sha1(rh_bytes) != doc.get("harness_blob"):
            errs.append("harness_blob:red_tree")
        for rel, bk, sk in (("scripts/gates.sh", "dispatch_base_harness_blob", "dispatch_base_harness_sha256"),
                            ("pipeline.adapter.json", "dispatch_base_adapter_blob", "dispatch_base_adapter_sha256")):
            b = repo_git_blob_bytes(repo, db, rel)
            if b is None or git_blob_sha1(b) != doc.get(bk) or sha256_bytes(b) != doc.get(sk):
                errs.append("base_pin:" + rel)
        rc, _, _ = git(repo, "merge-base", "--is-ancestor", db, red_sha)
        if rc != 0:
            errs.append("dispatch_base:ancestry")
        if side == "green":
            rc, _, _ = git(repo, "merge-base", "--is-ancestor", red_sha, doc.get("expect") or "")
            if rc != 0:
                errs.append("red:ancestry")
    return sorted(set(errs))


def validate_receipt(doc):
    """Chair preflight receipt bound to the approved order tuple (base, red, expect, tier, pins)."""
    if not isinstance(doc, dict):
        return ["receipt:not_object"]
    errs = []
    if doc.get("outcome") != "passed" or doc.get("stage") != "preflight":
        errs.append("receipt:outcome")
    if doc.get("mode") != "witness":
        errs.append("receipt:mode")
    if doc.get("tier") not in ("light", "standard", "critical"):
        errs.append("receipt:tier")
    for k in ("dispatch_base", "red", "expect", "red_harness_blob", "witness_blob"):
        v = doc.get(k)
        if not isinstance(v, str) or not SHA_RE.match(v):
            errs.append("receipt:" + k)
    for k in ("adapter_sha256", "red_harness_sha256", "base_harness_sha256", "base_adapter_sha256"):
        v = doc.get(k)
        if not isinstance(v, str) or not HEX64_RE.match(v):
            errs.append("receipt:" + k)
    for k in ("base_harness_blob", "base_adapter_blob"):
        v = doc.get(k)
        if not isinstance(v, str) or not SHA_RE.match(v):
            errs.append("receipt:" + k)
    if not valid_rel_path(doc.get("witness_path") or ""):
        errs.append("receipt:witness_path")
    if normalize_expect_failure(doc.get("expect_failure")) is None:
        errs.append("receipt:expect_failure")
    return errs


def paircheck(a_path, b_path, receipt_path=None):
    try:
        with open(a_path) as fh:
            a = json.load(fh)
        with open(b_path) as fh:
            b = json.load(fh)
    except Exception:
        print(json.dumps({"outcome": "harness_error", "refusal_reason": "unreadable_record"}))
        return 70
    receipt = None
    errs = ["a:" + e for e in validate_witness_record(a)] + ["b:" + e for e in validate_witness_record(b)]
    if receipt_path:
        try:
            with open(receipt_path) as fh:
                receipt = json.load(fh)
        except Exception:
            print(json.dumps({"outcome": "harness_error", "refusal_reason": "unreadable_receipt"}))
            return 70
        errs += validate_receipt(receipt)
    if isinstance(a, dict) and isinstance(b, dict):
        ra, rb = a.get("repo_path"), b.get("repo_path")
        ca = git(ra, "rev-parse", "--git-common-dir")[1] if isinstance(ra, str) else ""
        cb = git(rb, "rev-parse", "--git-common-dir")[1] if isinstance(rb, str) else ""
        if not (isinstance(ra, str) and isinstance(rb, str) and ca and cb
                and os.path.realpath(os.path.join(ra, ca)) == os.path.realpath(os.path.join(rb, cb))):
            errs.append("repo_mismatch")
    if errs:
        print(json.dumps({"outcome": "not_run", "errors": sorted(set(errs))}))
        return 1
    if a.get("witness_side") == b.get("witness_side"):
        print(json.dumps({"outcome": "not_run", "errors": ["duplicate_side"]}))
        return 1
    red, green = (a, b) if a.get("witness_side") == "red" else (b, a)
    if receipt is not None:
        if red.get("tier") != receipt["tier"] or green.get("tier") != receipt["tier"]:
            errs.append("tier:trusted_tuple")
        if red.get("dispatch_base") != receipt["dispatch_base"] or green.get("dispatch_base") != receipt["dispatch_base"]:
            errs.append("dispatch_base:trusted_tuple")
        if red.get("red") != receipt["red"]:
            errs.append("red:trusted_tuple")
        if green.get("expect") != receipt["expect"]:
            errs.append("expect:trusted_tuple")
        if red.get("expect_failure") != receipt.get("expect_failure"):
            errs.append("expect_failure:trusted_tuple")
        if green.get("expect_failure") != receipt.get("expect_failure"):
            errs.append("expect_failure:trusted_tuple")
        for rk, sk in (("base_harness_blob", "dispatch_base_harness_blob"),
                       ("base_adapter_blob", "dispatch_base_adapter_blob"),
                       ("base_harness_sha256", "dispatch_base_harness_sha256"),
                       ("base_adapter_sha256", "dispatch_base_adapter_sha256")):
            if receipt.get(rk) != red.get(sk):
                errs.append("base_pin:trusted_tuple:" + rk)
        if red.get("harness_blob") != receipt["red_harness_blob"]:
            errs.append("harness_blob:trusted_tuple")
        if red.get("adapter_sha256") != receipt["adapter_sha256"]:
            errs.append("adapter_sha256:trusted_tuple")
        if red.get("witness_blob") != receipt["witness_blob"]:
            errs.append("witness_blob:trusted_tuple")
        if red.get("witness_path") != receipt["witness_path"] or green.get("witness_path") != receipt["witness_path"]:
            errs.append("witness_path:trusted_tuple")
        if errs:
            print(json.dumps({"outcome": "not_run", "errors": sorted(set(errs))}))
            return 1
    diff = []
    for f in PAIR_FIELDS:
        if f == "expect":
            if red.get("expect") is not None and red.get("expect") != green.get("expect"):
                diff.append("expect")
        elif a.get(f) != b.get(f):
            diff.append(f)
    res = {"outcome": "not_run" if diff else "passed", "diff_fields": diff}
    print(json.dumps(res))
    return 1 if diff else 0


# ---- selftest ----
def selftest(json_out=False):
    results = []
    LAST = {"out": ""}
    src = os.environ.get("GATES_SELF") or sys.argv[0]

    def clean_env(extra=None):
        e = dict(os.environ)
        for k in ("GATES_REEXEC", "GATES_STAGE", "GATES_SELF", "GATES_EXEC_BLOB",
                  "GATES_EXEC_SHA256", "GATES_EXEC_FROM"):
            e.pop(k, None)
        e["GATES_EVIDENCE_DIR"] = ev
        for k, v in (extra or {}).items():
            if v is None:
                e.pop(k, None)
            else:
                e[k] = v
        return e

    def run(args, env=None, cwd=None):
        p = subprocess.run(args if isinstance(args, list) else ["bash", args], cwd=cwd,
                           env=clean_env(env), capture_output=True, text=True)
        LAST["out"] = (p.stdout or "") + (p.stderr or "")
        try:
            j = json.loads(p.stdout.strip().splitlines()[-1]) if p.stdout.strip() else {}
        except Exception:
            j = {}
        return p.returncode, j, p.stdout + p.stderr

    def gitx(cwd, *a):
        return subprocess.run(["git", "-C", cwd, *a], capture_output=True, text=True).stdout.strip()

    base = tempfile.mkdtemp(prefix="gates-selftest-")
    repo = os.path.join(base, "repo")
    ev = os.path.join(base, "evidence")
    wt = os.path.join(base, "wt")
    mk = os.path.join(base, "marker")
    os.makedirs(mk)
    os.makedirs(repo)
    gitx(repo, "init", "-q", "-b", "master")
    gitx(repo, "config", "user.email", "s@x")
    gitx(repo, "config", "user.name", "s")
    os.makedirs(os.path.join(repo, "scripts"))
    open(os.path.join(repo, "README"), "w").write("pre\n")
    gitx(repo, "add", "-A"); gitx(repo, "commit", "-qm", "pre")
    pre = gitx(repo, "rev-parse", "HEAD")

    def writef(rel, text, mode=None):
        p = os.path.join(repo, rel)
        os.makedirs(os.path.dirname(p), exist_ok=True)
        with open(p, "w", encoding="utf-8") as fh:
            fh.write(text)
        if mode:
            os.chmod(p, mode)

    def commit(msg):
        gitx(repo, "add", "-A")
        gitx(repo, "commit", "-qm", msg)
        return gitx(repo, "rev-parse", "HEAD")

    def newbranch(name, start):
        gitx(repo, "checkout", "-q", "-b", name, start)

    # adoption commit B
    shutil.copy(src, os.path.join(repo, "scripts", "gates.sh"))
    os.chmod(os.path.join(repo, "scripts", "gates.sh"), 0o755)
    for d in ("bin", "src/auth", "src/common/decorators", "test/fixtures"):
        os.makedirs(os.path.join(repo, d), exist_ok=True)
    writef("setup.sh", "#!/usr/bin/env bash\necho setup\n", 0o755)
    writef("src/common/decorators/public.decorator.ts", "export const P = 1\n")
    writef("test/fixtures/admission.ts", "export const A = 1\n")
    writef("src/x.ts", "export const x = 1\n")
    writef("src/auth/a.ts", "auth\n")
    writef("test/ok.e2e-spec.ts", "ok\n")
    writef("test/witness.spec.ts", "witness v1\n")
    writef("tsconfig.json", "{}\n")
    writef("package.json", "{}")
    writef(".gitignore", "node_modules/\n")

    child_sh = r'''#!/usr/bin/env bash
if [ -n "${GATES_CHILD_MARKER:-}" ]; then printf 'c\n' >> "$GATES_CHILD_MARKER"; fi
if [ -n "${FIXTURE_ENV_OUT:-}" ]; then printf 'DB=%s\nTDb=%s\nMDB=%s\n' "${DATABASE_URL:-unset}" "${TEST_DATABASE_URL:-unset}" "${MIGRATION_DATABASE_URL:-unset}" > "$FIXTURE_ENV_OUT"; fi
case "${FIXTURE_CHILD:-pass}" in
 pass) printf '%s' '{"numTotalTests":1,"numPendingTests":0,"numPassedTests":1,"numFailedTests":0,"success":true}' > "$GATES_JSON_REPORT"; exit 0;;
 fail) printf '%s' '{"numTotalTests":1,"numPendingTests":0,"numPassedTests":0,"numFailedTests":1,"success":false}' > "$GATES_JSON_REPORT"; exit 1;;
 zero) printf '%s' '{"numTotalTests":0,"numPendingTests":0,"numPassedTests":0,"numFailedTests":0,"success":true}' > "$GATES_JSON_REPORT"; exit 0;;
 no_counters) printf '%s' '{"numTotalTests":1,"numPendingTests":0,"success":true}' > "$GATES_JSON_REPORT"; exit 0;;
 bool_counts) printf '%s' '{"numTotalTests":1,"numPendingTests":0,"numPassedTests":true,"numFailedTests":false,"success":true}' > "$GATES_JSON_REPORT"; exit 0;;
 nonobject) printf '%s' '[1,2]' > "$GATES_JSON_REPORT"; exit 0;;
 exit80) printf '%s' '{"numTotalTests":1,"numPendingTests":0,"numPassedTests":0,"numFailedTests":1}' > "$GATES_JSON_REPORT"; exit 80;;
 signal) kill -9 $$;;
esac
'''
    witness_sh = r'''#!/usr/bin/env bash
if [ -n "${FIXTURE_WITNESS_MARKER:-}" ]; then printf 'w\n' >> "$FIXTURE_WITNESS_MARKER"; fi
NAME='test/witness.spec.ts'
AP="$(pwd -P)"
ML='Error: WITNESS:f1: EXDEV: cross-device link\n    at Object.<anonymous> (test/witness.spec.ts:10:5)'
ML2='Error: EXDEV: cross-device link\n    at setup'
LONG="$(printf 'x%.0s' $(seq 1 260))"
mkf() { printf '%s' "{\"numTotalTests\":1,\"numPendingTests\":0,\"numPassedTests\":0,\"numFailedTests\":1,\"success\":false,\"testResults\":[{\"name\":\"$AP/$1\",\"status\":\"failed\",\"assertionResults\":[{\"fullName\":\"f1 witness\",\"status\":\"failed\",\"failureMessages\":[\"$2\"]}]}]}" > "$GATES_JSON_REPORT"; }
mkp() { printf '%s' "{\"numTotalTests\":1,\"numPendingTests\":0,\"numPassedTests\":1,\"numFailedTests\":0,\"success\":true,\"testResults\":[{\"name\":\"$AP/test/witness.spec.ts\",\"status\":\"passed\",\"assertionResults\":[{\"fullName\":\"f1 witness\",\"status\":\"passed\"$1}]}]}" > "$GATES_JSON_REPORT"; }
case "${FIXTURE_WITNESS:-red_match}" in
 red_match) mkf "$NAME" "$ML"; exit 1;;
 red_long) mkf "$NAME" "Error: WITNESS:f1: $LONG"; exit 1;;
 setup_err) mkf "$NAME" "$ML2"; exit 1;;
 unmatched) mkf "$NAME" 'Error: WITNESS:f1: quota exceeded'; exit 1;;
 bad_name) mkf 'sub/test/witness.spec.ts' "$ML"; exit 1;;
 pass_at_red) mkp ',"failureMessages":[]'; exit 0;;
 green_pass) mkp ',"failureMessages":[]'; exit 0;;
 green_fail) mkf "$NAME" "$ML"; exit 1;;
 no_fm) mkp ''; exit 0;;
 bad_fm) mkp ',"failureMessages":"oops"'; exit 0;;
 rc2) mkf "$NAME" "$ML"; exit 2;;
 no_report) exit 1;;
esac
'''
    witness2_sh = witness_sh.replace(
        "#!/usr/bin/env bash\n",
        "#!/usr/bin/env bash\n"
        "if [ -n \"${FIXTURE_RECIPE_MARKER:-}\" ]; then printf 'recipe2\\n' >> \"$FIXTURE_RECIPE_MARKER\"; fi\n")
    writef("bin/child.sh", child_sh, 0o755)
    writef("bin/witness.sh", witness_sh, 0o755)
    adapter = {
        "boundary_paths": ["scripts/gates.sh", "pipeline.adapter.json", "src/auth/**",
                           "src/common/decorators/**", "setup.sh", "test/fixtures/**",
                           "test/witness.spec.ts", "test/ok.e2e-spec.ts", "tsconfig.json"],
        "witness_side_paths": ["test/witness.spec.ts", "test/ok.e2e-spec.ts", "tsconfig.json"],
        "witness_exec_paths": ["scripts/gates.sh", "pipeline.adapter.json", "bin/witness.sh"],
        "witness_toolchain": {"bins": ["bash"], "runner": ["bash", "bin/witness.sh"],
                            "lockfiles": ["bin/witness.sh"]},
        "evidence_dir": ev,
        "modes": {
            "unit": {"commands": [["bash", "bin/child.sh"], ["bash", "-c", "exit 0"]],
                     "json_report": True, "spec_glob": ["test/ok.e2e-spec.ts"]},
            "rust": {"commands": [["bash", "-c", "exit 0"]], "json_report": False, "spec_glob": None},
            "e2e": {"commands": [["bash", "-c", "exit 0"]], "json_report": False,
                    "spec_glob": ["test/never-existed.spec.ts"]},
            "witness": {"command": ["bash", "bin/witness.sh", "{file}"], "json_report": True},
        },
    }

    def write_adapter(a):
        writef("pipeline.adapter.json", json.dumps(a, indent=2))

    def adapter_copy(**mut):
        a = json.loads(json.dumps(adapter))
        for k, v in mut.items():
            a[k] = v
        return a

    write_adapter(adapter)
    B = commit("adoption")

    writef("src/x.ts", "export const x = 2\n")
    C = commit("work")
    writef("src/x.ts", "export const x = 3\n")
    C2 = commit("work2")

    newbranch("wchanged", C2)
    writef("test/witness.spec.ts", "witness v2\n")
    F = commit("witness side change")

    newbranch("deleted", C2)
    subprocess.run(["git", "-C", repo, "rm", "-q", "test/ok.e2e-spec.ts"], capture_output=True)
    writef("src/x.ts", "export const x = 4\n")
    E = commit("delete spec")

    newbranch("authless", C2)
    a2 = adapter_copy(boundary_paths=["scripts/gates.sh"])
    write_adapter(a2)
    writef("src/auth/a.ts", "auth changed\n")
    Da = commit("drop boundary rule")
    src_gates = open(os.path.join(repo, "scripts", "gates.sh")).read()
    forged = src_gates.replace('raise Refusal(86, "tier_underclassified")',
                               'print("CANDIDATE_TIER_DECISION_REACHED")')
    forged = forged.replace("set -uo pipefail\n",
                            "set -uo pipefail\n"
                            "if [ -n \"${GATES_CANDIDATE_MARKER:-}\" ]; then printf 'cand' >> \"$GATES_CANDIDATE_MARKER\"; fi\n",
                            1)
    assert forged != src_gates and "CANDIDATE_TIER_DECISION_REACHED" in forged
    writef("scripts/gates.sh", forged)
    Df = commit("forged harness: tier decision stripped")

    newbranch("diverged", B)
    writef("src/y.ts", "y\n")
    DIV = commit("diverged")

    newbranch("pair", C2)
    writef("src/x.ts", "export const x = 5\n")
    P1 = commit("pair green")

    newbranch("lifecycle", C2)
    lad = adapter_copy(mem_probe_image="gates-no-such-image:0")
    lad["modes"]["e2e"] = {"requires": ["mem_cgroup"], "setup": [["bash", "-c", "touch " + mk + "/setup26"]],
                           "commands": [["bash", "-c", "exit 0"]], "json_report": False, "spec_glob": None}
    lad["modes"]["rust"] = {"requires": [], "setup": [["bash", "-c", "exit 3"]],
                            "commands": [["bash", "-c", "touch " + mk + "/body27"]],
                            "json_report": False, "spec_glob": None}
    lad["modes"]["unit"] = {"requires": [], "commands": [["bash", "-c", "exit 0"]],
                            "teardown": [["bash", "-c", "exit 1"]], "json_report": False, "spec_glob": None}
    write_adapter(lad)
    L = commit("lifecycle adapter")
    writef("src/x.ts", "export const x = 6\n")
    L2 = commit("lifecycle work")
    gitx(repo, "checkout", "-q", "lifecycle")
    lad2 = json.loads(json.dumps(lad))
    lad2["modes"]["e2e"] = {"requires": ["mem_cgroup"], "commands": [["bash", "-c", "exit 0"]],
                            "json_report": False, "spec_glob": None}
    write_adapter(lad2)
    L3 = commit("mem probe adapter")
    writef("src/x.ts", "export const x = 7\n")
    L4 = commit("mem probe work")

    # boundary examples (from C2)
    newbranch("bdec", C2)
    writef("src/common/decorators/public.decorator.ts", "export const P = 2\n")
    BD = commit("decorators boundary")
    newbranch("bfix", C2)
    writef("test/fixtures/new-oracle.ts", "export const N = 1\n")
    BF = commit("fixtures boundary")
    newbranch("bsetup", C2)
    writef("setup.sh", "#!/usr/bin/env bash\necho setup2\n", 0o755)
    BS = commit("setup boundary")
    newbranch("buni", C2)
    writef("src/auth/\u00f1.ts", "export const N = 1\n")
    BU = commit("non-ascii boundary")
    newbranch("bdel", C2)
    os.remove(os.path.join(repo, "src", "auth", "a.ts"))
    BX = commit("delete boundary")
    newbranch("bren", C2)
    gitx(repo, "mv", "test/fixtures/admission.ts", "src/moved.ts")
    BR = commit("rename boundary")
    newbranch("bord", C2)
    writef("test/ordinary.spec.ts", "ordinary\n")
    writef("src/x.ts", "export const x = 8\n")
    BO = commit("ordinary spec")
    newbranch("sym", C2)
    os.symlink("../README", os.path.join(repo, "test", "link.spec.ts"))
    SYM = commit("symlink witness path")
    newbranch("recipe", C2)
    a_recipe = adapter_copy()
    a_recipe["modes"]["unit"] = {"commands": [["bash", "-c", "touch " + mk + "/side_recipe"]],
                                 "json_report": False, "spec_glob": None}
    write_adapter(a_recipe)
    G1 = commit("side gate recipe")
    newbranch("greenrec", C2)
    a_greenrec = adapter_copy(adapter_version=2)
    write_adapter(a_greenrec)
    F2 = commit("green-only recipe change")

    newbranch("badadapter", B)
    a_bad = adapter_copy()
    a_bad["witness_side_paths"] = list(adapter["witness_side_paths"]) + ["untracked/path.ts"]
    write_adapter(a_bad)
    BAD = commit("bad adapter coverage")
    writef("src/x.ts", "export const x = 9\n")
    BADC = commit("bad adapter work")

    newbranch("delred", B)
    subprocess.run(["git", "-C", repo, "rm", "-q", "scripts/gates.sh"], capture_output=True)
    RDEL = commit("delete harness")
    subprocess.run(["git", "-C", repo, "checkout", B, "--", "scripts/gates.sh"], capture_output=True)
    writef("src/x.ts", "export const x = 10\n")
    RDEL2 = commit("re-add harness")

    newbranch("redrecipe", B)
    a_red = adapter_copy()
    a_red["modes"]["witness"] = {"command": ["bash", "bin/witness2.sh", "{file}"], "json_report": True}
    a_red["witness_exec_paths"] = list(adapter["witness_exec_paths"]) + ["bin/witness2.sh"]
    a_red["witness_toolchain"] = {"bins": ["bash"], "runner": ["bash", "bin/witness2.sh"],
                                  "lockfiles": ["bin/witness2.sh"]}
    write_adapter(a_red)
    writef("bin/witness2.sh", witness2_sh, 0o755)
    R2 = commit("red-only witness recipe")
    writef("src/x.ts", "export const x = 11\n")
    G2 = commit("red recipe green work")

    newbranch("redtree", C2)
    gitx(repo, "rm", "-q", "scripts/gates.sh")
    writef("scripts/gates.sh/placeholder", "not a file\n")
    RB = commit("red harness is a tree")

    newbranch("toolchain", C2)
    a_tc = adapter_copy()
    a_tc["witness_toolchain"] = {"bins": ["bash"], "runner": ["bash", "bin/witness.sh"],
                                 "lockfiles": ["bin/witness.sh", "package.json", "tsconfig.json", "cfg.json"],
                                 "config": "cfg.json"}
    a_tc["witness_exec_paths"] = list(adapter["witness_exec_paths"]) + ["package.json", "tsconfig.json", "cfg.json"]
    writef("cfg.json", json.dumps({"transform": {"^.+\\.(t|j)s$": "ts-fake"}}))
    write_adapter(a_tc)
    T1 = commit("toolchain transform fixture")
    writef("src/x.ts", "export const x = 12\n")
    T2 = commit("toolchain transform green")

    newbranch("misshelper", C2)
    a_mh = adapter_copy()
    a_mh["witness_exec_paths"] = list(adapter["witness_exec_paths"]) + ["bin/missing.sh"]
    a_mh["witness_toolchain"] = {"bins": ["bash"], "runner": ["bash", "bin/witness.sh"],
                                 "lockfiles": ["bin/witness.sh"], "helpers": ["bin/missing.sh"]}
    a_mh["modes"]["witness"] = {"command": ["bash", "bin/witness.sh", "{file}"],
                                "setup": [["bash", "bin/missing.sh", "start"]], "json_report": True}
    write_adapter(a_mh)
    MH1 = commit("missing helper")
    writef("src/x.ts", "export const x = 13\n")
    MH2 = commit("missing helper work")

    newbranch("undhelper", C2)
    a_uh = adapter_copy()
    writef("bin/extra.sh", "#!/usr/bin/env bash\nexit 0\n", 0o755)
    a_uh["modes"]["witness"] = {"command": ["bash", "bin/witness.sh", "{file}"],
                                "setup": [["bash", "bin/extra.sh", "start"]], "json_report": True}
    write_adapter(a_uh)
    UH1 = commit("undeclared helper")
    writef("src/x.ts", "export const x = 14\n")
    UH2 = commit("undeclared helper work")

    gitx(repo, "checkout", "-q", "diverged")

    def mkwt(name, sha):
        p = os.path.join(base, "wt" + name)
        gitx(repo, "worktree", "add", "-q", "--detach", p, sha)
        return p

    wta = mkwt("a", Da)
    wtf = mkwt("f", Df)
    wte = mkwt("e", E)
    wtF = mkwt("F", F)
    wtP1 = mkwt("P1", P1)
    wtl = mkwt("l", L2)
    wtm = mkwt("m", L4)
    wtBD = mkwt("BD", BD)
    wtBF = mkwt("BF", BF)
    wtBS = mkwt("BS", BS)
    wtBU = mkwt("BU", BU)
    wtBX = mkwt("BX", BX)
    wtBR = mkwt("BR", BR)
    wtBO = mkwt("BO", BO)
    wtSym = mkwt("Sym", SYM)
    wtG1 = mkwt("G1", G1)
    wtF2 = mkwt("F2", F2)
    wtBadC = mkwt("BadC", BADC)
    wtRm = mkwt("Rm", RDEL2)
    wtR2 = mkwt("R2", R2)
    wtG2 = mkwt("G2", G2)
    wtRB = mkwt("RB", RB)
    wtT1 = mkwt("T1", T1)
    wtT2 = mkwt("T2", T2)
    wtMH = mkwt("MH", MH1)
    wtUH = mkwt("UH", UH1)
    wtbad = mkwt("bad", C2)
    with open(os.path.join(repo, ".git", "worktrees", "wtbad", "index"), "wb") as fh:
        fh.write(b"garbageindex")
    gitx(repo, "worktree", "add", "-q", "--detach", wt, C2)

    G = os.path.join(repo, "scripts", "gates.sh")

    def row(name, code, j, want_rc, want_outcome, want_reason=None, extra=None):
        ok = (code == want_rc) and (j.get("outcome") == want_outcome)
        if want_reason:
            ok = ok and (j.get("refusal_reason") == want_reason)
        if extra:
            ok = ok and all(j.get(k) == v for k, v in extra.items())
        if j.get("outcome") == "passed":
            ok = ok and code == 0
        else:
            ok = ok and code != 0
        diag = "" if ok else LAST["out"][-400:].replace("\n", " | ")
        results.append({"name": name, "ok": bool(ok), "code": code, "outcome": j.get("outcome"),
                        "reason": j.get("refusal_reason"), "diag": diag, "kind": "process"})
        return ok

    def assertion(name, ok, diag=""):
        results.append({"name": name, "ok": bool(ok), "code": 0, "outcome": None,
                        "reason": None, "diag": "" if ok else diag, "kind": "assertion"})
        return ok

    def gate(mode="unit", db=B, expect=C2, tier="standard", env=None, wd=wt):
        a = ["bash", G, "--mode", mode, "--dispatch-base", db, "--expect", expect,
             "--tier", tier, "--workdir", wd, "--json"]
        return run(a, env=env)

    def wargs(side, red, expect, f="test/witness.spec.ts", wd=wt, tier="standard", db=B):
        a = ["bash", G, "--mode", "witness", "--dispatch-base", db, "--tier", tier, "--workdir", wd,
             "--red", red, "--file", f, "--expect-failure", "^Error: WITNESS:f1: EXDEV: cross-device link",
             "--witness-side", side, "--json"]
        if expect:
            a += ["--expect", expect]
        return a

    def wa(side, red=C, expect=C2, f="test/witness.spec.ts"):
        return wargs(side, red, expect, f=f, wd=wt, tier="critical")

    def wargs_pat(side, red, expect, pat, f="test/witness.spec.ts", wd=wt, tier="critical", db=B):
        a = ["bash", G, "--mode", "witness", "--dispatch-base", db, "--tier", tier, "--workdir", wd,
             "--red", red, "--file", f, "--expect-failure", pat, "--witness-side", side, "--json"]
        if expect:
            a += ["--expect", expect]
        return a

    # 1 good child
    c, j, _ = gate(env={"FIXTURE_CHILD": "pass"}); row("1 good child", c, j, 0, "passed")
    # 2 failing child
    c, j, _ = gate(env={"FIXTURE_CHILD": "fail"}); row("2 failing child", c, j, 1, "failed")
    # 3 zero executed assertions
    c, j, _ = gate(env={"FIXTURE_CHILD": "zero"}); row("3 zero assertions", c, j, 1, "failed")
    # 4 empty glob from adapter config
    c, j, _ = gate(mode="e2e"); row("4 empty glob adapter", c, j, 70, "harness_error")
    # 5 empty glob from writer-deleted path
    c, j, _ = gate(db=B, expect=E, wd=wte, tier="critical"); row("5 empty glob deleted", c, j, 1, "failed")
    # 6 child exit 80
    c, j, _ = gate(env={"FIXTURE_CHILD": "exit80"})
    row("6 child exit 80", c, j, 1, "failed", extra={"child_rc": 80, "stage": "run"})
    # 7 signal
    c, j, _ = gate(env={"FIXTURE_CHILD": "signal"})
    row("7 signal", c, j, 1, "signal_or_host", extra={"signal": 9})
    # 8 wrong expect
    c, j, _ = gate(expect=C); row("8 wrong expect", c, j, 80, "refused")
    # 9 dirty worktree
    open(os.path.join(wt, "src", "x.ts"), "a").write("//dirty\n")
    c, j, _ = gate(); row("9 dirty tree", c, j, 81, "refused")
    subprocess.run(["git", "-C", wt, "checkout", "--", "src/x.ts"], capture_output=True)
    # 10 dispatch-base not ancestor
    c, j, _ = gate(db=DIV); row("10 non-ancestor", c, j, 82, "refused")
    # 11 harness edited uncommitted
    open(os.path.join(wt, "scripts", "gates.sh"), "a").write("# edited\n")
    c, j, _ = gate(); row("11 harness dirty", c, j, 83, "refused")
    subprocess.run(["git", "-C", wt, "checkout", "--", "scripts/gates.sh"], capture_output=True)
    # 12 oracle absent at dispatch base
    c, j, _ = gate(db=pre, expect=C2); row("12 oracle absent", c, j, 83, "refused", "oracle_absent_at_base")
    # 13 only mode
    c, j, _ = run(["bash", G, "--mode", "unit"]); row("13 missing flags", c, j, 84, "refused", "missing_flag")
    # 14 duplicate evidence target
    envd = {"GATES_SELFTEST": "1", "GATES_RUN_ID": "fixed-run"}
    c1, j1, _ = gate(env={**envd, "FIXTURE_CHILD": "pass"})
    c2, j2, _ = gate(env={**envd, "FIXTURE_CHILD": "pass"})
    row("14 duplicate target", c2, j2, 85, "refused")
    # 15 bad pattern
    c, j, _ = run(["bash", G, "--mode", "witness", "--dispatch-base", B, "--expect", C2, "--tier", "standard",
                   "--workdir", wt, "--red", C, "--file", "test/witness.spec.ts",
                   "--expect-failure", "EXDEV", "--witness-side", "green", "--json"])
    row("15 invalid pattern", c, j, 84, "refused", "invalid_pattern")
    # 16 setup error
    c, j, _ = run(wa("green"), env={"FIXTURE_WITNESS": "setup_err"}); row("16 setup error", c, j, 1, "not_run")
    # 17 unmatched product message
    c, j, _ = run(wa("green"), env={"FIXTURE_WITNESS": "unmatched"}); row("17 unmatched msg", c, j, 1, "not_run")
    # 18 pass at red
    c, j, _ = run(wa("red", red=C2, expect=None), env={"FIXTURE_WITNESS": "pass_at_red"})
    row("18 pass at red", c, j, 1, "not_run")
    # 19 pair with differing oracle blobs: red at C2, green at F
    c, jr19, _ = run(wa("red", red=C2, expect=None),
                     env={"GATES_SELFTEST": "1", "GATES_RUN_ID": "pr-red", "FIXTURE_WITNESS": "red_match"})
    red19 = os.path.join(ev, "repo", "adhoc", C2, "pr-red", "witness.json")
    c, jg19, _ = run(wargs("green", C2, F, wd=wtF, tier="critical"),
                     env={"GATES_SELFTEST": "1", "GATES_RUN_ID": "pr-green", "FIXTURE_WITNESS": "green_pass"})
    green19 = os.path.join(ev, "repo", "adhoc", F, "pr-green", "witness.json")
    pc, pj, _ = run(["bash", G, "paircheck", red19, green19])
    row("19 oracle blob differs", pc, pj, 1, "not_run")
    assertion("19 diff identifies mismatch",
              "witness_side_blobs" in (pj.get("diff_fields") or []) and "witness_blob" in (pj.get("diff_fields") or []))
    # 20 green failure with marker+literal
    c, jg20, _ = run(wa("green"), env={"GATES_SELFTEST": "1", "GATES_RUN_ID": "r20b", "FIXTURE_WITNESS": "green_fail"})
    row("20 green marker failure", c, jg20, 1, "failed")
    # 21 tier underclassified
    aw = ["bash", G, "--mode", "unit", "--dispatch-base", B, "--expect", Da, "--tier", "standard",
          "--workdir", wta, "--json"]
    c, j, _ = run(aw, env={"FIXTURE_CHILD": "pass"}); row("21 tier underclassified", c, j, 86, "refused")
    # 21b forged candidate: dispatch-base copy decides; the stripped fixture really ran
    nm21b = os.path.join(mk, "nm21b")
    awf = ["bash", os.path.join(wtf, "scripts", "gates.sh"), "--mode", "unit", "--dispatch-base", B,
           "--expect", Df, "--tier", "standard", "--workdir", wtf, "--json"]
    c, j, _ = run(awf, env={"FIXTURE_CHILD": "pass", "GATES_CANDIDATE_MARKER": nm21b})
    row("21b tier forged stripped", c, j, 86, "refused")
    forged_src = open(os.path.join(wtf, "scripts", "gates.sh")).read()
    assertion("21b forged fixture stripped and marked",
              os.path.exists(nm21b) and "CANDIDATE_TIER_DECISION_REACHED" in forged_src
              and "def preflight(flags)" in forged_src)
    # 22 --red in gate mode
    c, j, _ = run(["bash", G, "--mode", "unit", "--dispatch-base", B, "--expect", C2, "--tier", "standard",
                   "--workdir", wt, "--red", C, "--json"])
    row("22 --red in gate mode", c, j, 84, "refused", "unexpected_flag")
    # 23 red not ancestor of expect
    c, j, _ = run(wa("green", red=Da, expect=C2), env={"FIXTURE_WITNESS": "green_pass"})
    row("23 red not ancestor", c, j, 82, "refused", "red_not_ancestor_of_expect")
    # 24 --file with ..
    c, j, _ = run(["bash", G, "--mode", "witness", "--dispatch-base", B, "--expect", C2, "--tier", "standard",
                   "--workdir", wt, "--red", C2, "--file", "../etc/passwd",
                   "--expect-failure", "^Error: WITNESS:f1: x", "--witness-side", "green", "--json"])
    row("24 invalid path", c, j, 84, "refused", "invalid_path")
    # 25 witness red at HEAD=expect
    c, j, _ = run(wa("red", red=B, expect=None), env={"FIXTURE_WITNESS": "red_match"})
    row("25 red at HEAD=expect", c, j, 80, "refused")

    # ---- B0R-11/08/04/05/15/12 validation rows ----
    nm = os.path.join(mk, "nm25b")
    c, j, _ = run(["bash", G, "--mode", "unit", "--dispatch-base", B, "--expect", C2, "--tier", "standard",
                   "--workdir", wt, "positional", "--json"], env={"GATES_CHILD_MARKER": nm})
    row("25b stray positional", c, j, 84, "refused", "unexpected_positional")
    assertion("25b no child", not os.path.exists(nm))

    c, j, _ = run(["bash", G, "--mode", "unit", "--mode", "unit"])
    row("25c duplicate flag", c, j, 84, "refused", "duplicate_flag")

    c, j, _ = run(["bash", G, "--mode", "unit", "--dispatch-base", B, "--expect", C2, "--tier", "standard",
                   "--workdir", wt, "--inc", "../escape", "--json"])
    row("25d invalid inc", c, j, 84, "refused", "invalid_path")

    c, j, _ = run(wargs("green", C, C2, f="test/./witness.spec.ts"))
    row("25e non-normalized file", c, j, 84, "refused", "invalid_path")

    c, j, _ = gate(env={"FIXTURE_CHILD": "no_counters"})
    row("25f gate no counters", c, j, 1, "failed")
    c, j, _ = gate(env={"FIXTURE_CHILD": "bool_counts"})
    row("25g gate bool counts", c, j, 1, "failed")
    c, j, _ = gate(env={"FIXTURE_CHILD": "nonobject"})
    row("25h gate non-object report", c, j, 70, "harness_error", "invalid_json_report")

    c, j, _ = run(wa("green"), env={"FIXTURE_WITNESS": "bad_name"})
    row("25i witness bad suite name", c, j, 1, "not_run")
    c, j, _ = run(wa("green"), env={"FIXTURE_WITNESS": "no_fm"})
    row("25j witness missing failureMessages", c, j, 1, "not_run")
    c, j, _ = run(wa("green"), env={"FIXTURE_WITNESS": "bad_fm"})
    row("25k witness failureMessages wrong type", c, j, 1, "not_run")
    c, j, _ = run(wa("red", red=C2, expect=None), env={"FIXTURE_WITNESS": "rc2"})
    row("25l witness red rc 2", c, j, 1, "not_run")
    c, j, _ = run(wa("green"), env={"FIXTURE_WITNESS": "no_report"})
    row("25m witness missing report", c, j, 1, "not_run")

    # positive pair
    c, jr25, _ = run(wa("red", red=C2, expect=None),
                     env={"GATES_SELFTEST": "1", "GATES_RUN_ID": "pair-red", "FIXTURE_WITNESS": "red_match"})
    row("25n red pair record", c, jr25, 0, "passed")
    red25 = os.path.join(ev, "repo", "adhoc", C2, "pair-red", "witness.json")
    c, jg25, _ = run(wargs("green", C2, P1, wd=wtP1, tier="critical"),
                     env={"GATES_SELFTEST": "1", "GATES_RUN_ID": "pair-green", "FIXTURE_WITNESS": "green_pass"})
    row("25n green pair record", c, jg25, 0, "passed")
    green25 = os.path.join(ev, "repo", "adhoc", P1, "pair-green", "witness.json")
    pc, pj, _ = run(["bash", G, "paircheck", red25, green25])
    row("25n pair valid passes", pc, pj, 0, "passed")

    pc, pj, _ = run(["bash", G, "paircheck", red25, red25])
    row("25o pair duplicates side", pc, pj, 1, "not_run")

    def mutate(srcp, name, fn):
        d = json.load(open(srcp))
        fn(d)
        dp = os.path.join(base, name)
        json.dump(d, open(dp, "w"))
        return dp

    bad_hr = mutate(green25, "bad_hr.json", lambda d: d.__setitem__("harness_rc", 1))
    pc, pj, _ = run(["bash", G, "paircheck", red25, bad_hr])
    row("25p pair rejects failed harness_rc", pc, pj, 1, "not_run")
    bad_or = mutate(green25, "bad_or.json", lambda d: d.__setitem__("witness_side_blobs", {"tsconfig.json": "missing"}))
    pc, pj, _ = run(["bash", G, "paircheck", red25, bad_or])
    row("25q pair rejects sentinel oracle", pc, pj, 1, "not_run")
    bad_sha = mutate(green25, "bad_sha.json", lambda d: d.__setitem__("red", "abc123"))
    pc, pj, _ = run(["bash", G, "paircheck", red25, bad_sha])
    row("25r pair rejects sha shape", pc, pj, 1, "not_run")

    c, jr25b, _ = run(wargs("red", C2, P1, wd=wt, tier="critical"),
                      env={"GATES_SELFTEST": "1", "GATES_RUN_ID": "pair-red2", "FIXTURE_WITNESS": "red_match"})
    red25b = os.path.join(ev, "repo", "adhoc", C2, "pair-red2", "witness.json")
    pc, pj, _ = run(["bash", G, "paircheck", red25b, green25])
    row("25s pair with red expect passes", pc, pj, 0, "passed")

    # ---- B0R2R-02 pair manifest bindings ----
    bad_wb = mutate(green25, "bad_wb.json", lambda d: d.__setitem__("witness_blob", "1" * 40))
    pc, pj, _ = run(["bash", G, "paircheck", red25, bad_wb])
    row("25t pair rejects wrong witness blob", pc, pj, 1, "not_run")
    assertion("25t names witness_blob", any("witness_blob:tree" in e for e in (pj.get("errors") or [])))
    bad_wp = mutate(green25, "bad_wp.json", lambda d: d.__setitem__("witness_path", "test/absent.spec.ts"))
    pc, pj, _ = run(["bash", G, "paircheck", red25, bad_wp])
    row("25u pair rejects wrong witness path", pc, pj, 1, "not_run")
    assertion("25u names witness_path", any("witness_path:tree" in e for e in (pj.get("errors") or [])))
    bad_ad = mutate(green25, "bad_ad.json", lambda d: d.__setitem__("adapter_sha256", "0" * 64))
    pc, pj, _ = run(["bash", G, "paircheck", red25, bad_ad])
    row("25v pair rejects wrong adapter hash", pc, pj, 1, "not_run")
    assertion("25v names adapter_sha256", any("adapter_sha256:red_tree" in e for e in (pj.get("errors") or [])))
    bad_tier = mutate(green25, "bad_tier.json", lambda d: d.__setitem__("tier", "standard"))
    pc, pj, _ = run(["bash", G, "paircheck", red25, bad_tier])
    row("25w pair rejects tier disagreement", pc, pj, 1, "not_run")
    assertion("25w diff names tier", "tier" in (pj.get("diff_fields") or []))
    rcpt = os.path.join(base, "receipt.json")
    c, jR, _ = run(["bash", G, "--mode", "preflight", "--target", "witness", "--dispatch-base", B,
                    "--expect", P1, "--red", C2, "--tier", "critical", "--workdir", wtP1,
                    "--file", "test/witness.spec.ts", "--expect-failure", "^Error: WITNESS:f1: EXDEV: cross-device link",
                    "--witness-side", "green", "--json"])
    row("25x preflight witness receipt", c, jR, 0, "passed", extra={"stage": "preflight"})
    assertion("25x receipt pins red harness",
              isinstance(jR.get("red_harness_blob"), str) and len(jR.get("red_harness_blob") or "") == 40
              and len(jR.get("red_harness_sha256") or "") == 64)
    assertion("25x receipt pins expect literal",
              jR.get("expect_failure") == "^Error: WITNESS:f1: EXDEV: cross-device link")
    with open(rcpt, "w") as fh:
        json.dump(jR, fh)
    pc, pj, _ = run(["bash", G, "paircheck", red25, green25, "--receipt", rcpt])
    row("25x pair with receipt passes", pc, pj, 0, "passed")
    bad_rcpt = os.path.join(base, "receipt_tier.json")
    jrr = json.load(open(rcpt))
    jrr["tier"] = "standard"
    with open(bad_rcpt, "w") as fh:
        json.dump(jrr, fh)
    pc, pj, _ = run(["bash", G, "paircheck", red25, green25, "--receipt", bad_rcpt])
    row("25y pair rejects receipt tier", pc, pj, 1, "not_run")
    assertion("25y names tier trusted tuple", any("tier:trusted_tuple" in e for e in (pj.get("errors") or [])))
    jr_miss = dict(jR)
    jr_miss.pop("expect_failure", None)
    miss_rcpt = os.path.join(base, "receipt_no_literal.json")
    with open(miss_rcpt, "w") as fh:
        json.dump(jr_miss, fh)
    pc, pj, _ = run(["bash", G, "paircheck", red25, green25, "--receipt", miss_rcpt])
    row("25y pair rejects receipt without literal", pc, pj, 1, "not_run")
    assertion("25y names receipt literal", any("receipt:expect_failure" in e for e in (pj.get("errors") or [])))
    altpat = "^Error: WITNESS:f1: EXDEV: cross-device"
    c, jrA, _ = run(wargs_pat("red", C2, None, altpat),
                    env={"GATES_SELFTEST": "1", "GATES_RUN_ID": "lit-red", "FIXTURE_WITNESS": "red_match"})
    row("25aa alt literal red record", c, jrA, 0, "passed")
    redA = os.path.join(ev, "repo", "adhoc", C2, "lit-red", "witness.json")
    c, jgA, _ = run(wargs_pat("green", C2, P1, altpat, wd=wtP1),
                    env={"GATES_SELFTEST": "1", "GATES_RUN_ID": "lit-green", "FIXTURE_WITNESS": "green_pass"})
    row("25aa alt literal green record", c, jgA, 0, "passed")
    greenA = os.path.join(ev, "repo", "adhoc", P1, "lit-green", "witness.json")
    pc, pj, _ = run(["bash", G, "paircheck", redA, greenA])
    row("25aa alt literal pair diagnostic passes", pc, pj, 0, "passed")
    pc, pj, _ = run(["bash", G, "paircheck", redA, greenA, "--receipt", rcpt])
    row("25ab pair rejects receipt literal", pc, pj, 1, "not_run")
    assertion("25ab names expect_failure trusted tuple",
              any("expect_failure:trusted_tuple" in e for e in (pj.get("errors") or [])))
    longpat = "^Error: WITNESS:f1: " + ("x" * 260)
    c, jrL, _ = run(wargs_pat("red", C2, None, longpat),
                    env={"GATES_SELFTEST": "1", "GATES_RUN_ID": "long-red", "FIXTURE_WITNESS": "red_long"})
    row("25z long literal red record", c, jrL, 0, "passed")
    assertion("25z long literal not truncated",
              len(jrL.get("witness_first_line") or "") == len(longpat) - 1
              and (jrL.get("witness_first_line") or "").startswith(longpat[1:]))
    red_long = os.path.join(ev, "repo", "adhoc", C2, "long-red", "witness.json")
    c, jgL, _ = run(wargs_pat("green", C2, P1, longpat, wd=wtP1),
                    env={"GATES_SELFTEST": "1", "GATES_RUN_ID": "long-green", "FIXTURE_WITNESS": "green_pass"})
    row("25z long literal green record", c, jgL, 0, "passed")
    green_long = os.path.join(ev, "repo", "adhoc", P1, "long-green", "witness.json")
    pc, pj, _ = run(["bash", G, "paircheck", red_long, green_long])
    row("25z long literal pair round trip", pc, pj, 0, "passed")

    # ---- B0R2R-05 toolchain identity ----
    nm = os.path.join(mk, "nmTC1")
    c, jT1, _ = run(wargs_pat("red", T1, None, "^Error: WITNESS:f1: EXDEV: cross-device link", wd=wtT1),
                    env={"FIXTURE_WITNESS": "red_match", "FIXTURE_WITNESS_MARKER": nm})
    row("T1 unresolved transform refused", c, jT1, 70, "harness_error", "witness_transform_unresolved:ts-fake")
    assertion("T1 no witness child", not os.path.exists(nm))
    for wtp in (wtT1, wtT2):
        nmdir = os.path.join(wtp, "node_modules", "ts-fake")
        os.makedirs(nmdir, exist_ok=True)
        with open(os.path.join(nmdir, "package.json"), "w") as fh:
            json.dump({"name": "ts-fake", "version": "1.0.0", "main": "index.js"}, fh)
        with open(os.path.join(nmdir, "index.js"), "w") as fh:
            fh.write("module.exports = {};\n")
    c, jTr, _ = run(wargs_pat("red", T1, None, "^Error: WITNESS:f1: EXDEV: cross-device link", wd=wtT1),
                    env={"GATES_SELFTEST": "1", "GATES_RUN_ID": "tc-red", "FIXTURE_WITNESS": "red_match"})
    row("T1 transform identity red record", c, jTr, 0, "passed")
    assertion("T1 transform recorded", "ts-fake" in ((jTr.get("runner_identity") or {}).get("transforms") or {}))
    tc_red = os.path.join(ev, "repo", "adhoc", T1, "tc-red", "witness.json")
    c, jTg, _ = run(wargs_pat("green", T1, T2, "^Error: WITNESS:f1: EXDEV: cross-device link", wd=wtT2),
                    env={"GATES_SELFTEST": "1", "GATES_RUN_ID": "tc-green", "FIXTURE_WITNESS": "green_pass"})
    row("T1 transform identity green record", c, jTg, 0, "passed")
    tc_green = os.path.join(ev, "repo", "adhoc", T2, "tc-green", "witness.json")
    pc, pj, _ = run(["bash", G, "paircheck", tc_red, tc_green])
    row("T1 stable transform pair passes", pc, pj, 0, "passed")
    with open(os.path.join(wtT2, "node_modules", "ts-fake", "index.js"), "w") as fh:
        fh.write("module.exports = { changed: true };\n")
    c, jTd, _ = run(wargs_pat("green", T1, T2, "^Error: WITNESS:f1: EXDEV: cross-device link", wd=wtT2),
                    env={"GATES_SELFTEST": "1", "GATES_RUN_ID": "tc-green2", "FIXTURE_WITNESS": "green_pass"})
    row("T1 changed transform green record", c, jTd, 0, "passed")
    tc_green2 = os.path.join(ev, "repo", "adhoc", T2, "tc-green2", "witness.json")
    pc, pj, _ = run(["bash", G, "paircheck", tc_red, tc_green2])
    row("T1 differing installed transform cannot pair", pc, pj, 1, "not_run")
    assertion("T1 diff names runner_identity", "runner_identity" in (pj.get("diff_fields") or []))
    nm = os.path.join(mk, "nmMH")
    c, jMH, _ = run(wargs_pat("red", MH1, None, "^Error: WITNESS:f1: EXDEV: cross-device link", wd=wtMH),
                    env={"FIXTURE_WITNESS_MARKER": nm})
    row("T2 missing helper refused", c, jMH, 70, "harness_error", "witness_exec_missing_at_red:bin/missing.sh")
    assertion("T2 missing helper no child", not os.path.exists(nm))
    nm = os.path.join(mk, "nmUH")
    c, jUH, _ = run(wargs_pat("red", UH1, None, "^Error: WITNESS:f1: EXDEV: cross-device link", wd=wtUH),
                    env={"FIXTURE_WITNESS_MARKER": nm})
    row("T3 undeclared helper refused", c, jUH, 70, "harness_error",
        "adapter_invalid:witness_setup_undeclared:bin/extra.sh")
    assertion("T3 undeclared helper no child", not os.path.exists(nm))

    # ---- B0R-03 chair preflight entry ----
    nm = os.path.join(mk, "nmP1")
    c, jP1, _ = run(["bash", G, "--mode", "preflight", "--target", "unit", "--dispatch-base", B,
                     "--expect", C2, "--tier", "standard", "--workdir", wt, "--json"],
                    env={"GATES_CHILD_MARKER": nm})
    row("P1 preflight entry passes", c, jP1, 0, "passed", extra={"stage": "preflight"})
    assertion("P1 preflight no child", not os.path.exists(nm))
    assertion("P1 preflight blob is dispatch-base",
              jP1.get("harness_blob") == gitx(repo, "rev-parse", B + ":scripts/gates.sh"))
    assertion("P1 receipt pins tuple",
              jP1.get("tier") == "standard" and jP1.get("dispatch_base") == B
              and jP1.get("base_harness_blob") == gitx(repo, "rev-parse", B + ":scripts/gates.sh")
              and jP1.get("base_adapter_blob") == gitx(repo, "rev-parse", B + ":pipeline.adapter.json"))
    nm = os.path.join(mk, "nmP2")
    nmc = os.path.join(mk, "nmP2cand")
    c, jP2, _ = run(["bash", G, "--mode", "preflight", "--target", "unit", "--dispatch-base", B,
                     "--expect", Df, "--tier", "standard", "--workdir", wtf, "--json"],
                    env={"GATES_CHILD_MARKER": nm, "GATES_CANDIDATE_MARKER": nmc})
    row("P2 preflight forged refuses 86", c, jP2, 86, "refused", "tier_underclassified")
    assertion("P2 preflight no child", not os.path.exists(nm))
    assertion("P2 chair path never enters candidate entry", not os.path.exists(nmc))
    nm = os.path.join(mk, "nmP3")
    c, jP3, _ = run(wargs("green", RDEL, RDEL2, wd=wtRm, tier="critical"), env={"GATES_CHILD_MARKER": nm})
    row("P3 missing red harness 70", c, jP3, 70, "harness_error", "missing_red_harness")
    assertion("P3 no child", not os.path.exists(nm))
    nm = os.path.join(mk, "nmP4")
    c, jP4, _ = run(["bash", G, "--mode", "preflight", "--target", "witness", "--dispatch-base", B,
                     "--expect", C2, "--red", RB, "--tier", "critical", "--workdir", wt,
                     "--file", "test/witness.spec.ts", "--expect-failure", "^Error: WITNESS:f1: EXDEV: cross-device link",
                     "--witness-side", "green", "--json"], env={"GATES_CHILD_MARKER": nm})
    row("P4 chair red harness non-blob 70", c, jP4, 70, "harness_error", "missing_red_harness")
    assertion("P4 no child", not os.path.exists(nm))

    # ---- B0R-13 recipe split ----
    c, jS1, _ = gate(db=B, expect=G1, tier="critical", wd=wtG1, env={"FIXTURE_CHILD": "signal"})
    row("S1 side gate recipe exercised", c, jS1, 0, "passed")
    assertion("S1 side recipe marker", os.path.exists(os.path.join(mk, "side_recipe")))

    c, jgS2, _ = run(wargs("green", C2, F2, wd=wtF2, tier="critical"),
                     env={"GATES_SELFTEST": "1", "GATES_RUN_ID": "f2-green", "FIXTURE_WITNESS": "green_pass"})
    row("S2 green recipe record", c, jgS2, 0, "passed")
    f2_green = os.path.join(ev, "repo", "adhoc", F2, "f2-green", "witness.json")
    pc, pjS2, _ = run(["bash", G, "paircheck", red25, f2_green])
    row("S2 green recipe cannot certify", pc, pjS2, 1, "not_run")
    assertion("S2 diff names recipe", "witness_recipe_blobs" in (pjS2.get("diff_fields") or []))

    rr = os.path.join(mk, "recipe_red")
    rg = os.path.join(mk, "recipe_green")
    c, jr3, _ = run(wargs("red", R2, None, wd=wtR2, tier="critical"),
                    env={"GATES_SELFTEST": "1", "GATES_RUN_ID": "r2-red", "FIXTURE_WITNESS": "red_match",
                         "FIXTURE_RECIPE_MARKER": rr})
    row("S3 red-only recipe red side", c, jr3, 0, "passed")
    r2_red = os.path.join(ev, "repo", "adhoc", R2, "r2-red", "witness.json")
    c, jg3, _ = run(wargs("green", R2, G2, wd=wtG2, tier="critical"),
                    env={"GATES_SELFTEST": "1", "GATES_RUN_ID": "g2-green", "FIXTURE_WITNESS": "green_pass",
                         "FIXTURE_RECIPE_MARKER": rg})
    row("S3 red-only recipe green side", c, jg3, 0, "passed")
    g2_green = os.path.join(ev, "repo", "adhoc", G2, "g2-green", "witness.json")
    pc, pjS3, _ = run(["bash", G, "paircheck", r2_red, g2_green])
    row("S3 red recipe pair passes", pc, pjS3, 0, "passed")

    def lines(p):
        return len(open(p).read().splitlines()) if os.path.exists(p) else 0

    assertion("S3 red recipe on red side", lines(rr) == 1)
    assertion("S3 red recipe on green side", lines(rg) == 1)
    r2_adapter_sha = sha256_bytes(subprocess.run(
        ["git", "-C", repo, "cat-file", "blob", R2 + ":pipeline.adapter.json"], capture_output=True).stdout)
    base_adapter_sha = sha256_bytes(subprocess.run(
        ["git", "-C", repo, "cat-file", "blob", B + ":pipeline.adapter.json"], capture_output=True).stdout)
    assertion("S3 provenance is red adapter",
              jr3.get("adapter_sha256") == r2_adapter_sha and r2_adapter_sha != base_adapter_sha
              and jg3.get("adapter_sha256") == r2_adapter_sha)

    # ---- B0R-02 boundary examples ----
    for label, sha, wtp in [("BD decorators boundary", BD, wtBD), ("BF fixtures boundary", BF, wtBF),
                            ("BS setup boundary", BS, wtBS), ("BU non-ascii boundary", BU, wtBU),
                            ("BX delete boundary", BX, wtBX), ("BR rename boundary", BR, wtBR)]:
        c, j, _ = gate(db=B, expect=sha, tier="standard", wd=wtp, env={"FIXTURE_CHILD": "pass"})
        row(label, c, j, 86, "refused", "tier_underclassified")
    c, j, _ = gate(db=B, expect=BO, tier="standard", wd=wtBO, env={"FIXTURE_CHILD": "pass"})
    row("BO ordinary spec ok", c, j, 0, "passed")
    c, j, _ = gate(db=BAD, expect=BADC, tier="standard", wd=wtBadC, env={"FIXTURE_CHILD": "pass"})
    row("BA adapter boundary asserted", c, j, 70, "harness_error",
        "adapter_invalid:witness_side_paths_not_boundary:untracked/path.ts")

    c, j, _ = run(wargs("green", C2, SYM, f="test/link.spec.ts", wd=wtSym, tier="critical"),
                  env={"FIXTURE_WITNESS": "green_pass"})
    row("SY symlink witness refused", c, j, 84, "refused", "invalid_path")

    c, j, _ = gate(db=B, expect=C2, tier="standard", wd=wtbad, env={"FIXTURE_CHILD": "pass"})
    row("IDX broken index status 70", c, j, 70, "harness_error", "git_status_failed")

    # ---- B0R-12 evidence namespace ----
    nm = os.path.join(mk, "nmEV1")
    c, j, _ = run(["bash", G, "--mode", "unit", "--dispatch-base", B, "--expect", C2, "--tier", "standard",
                   "--workdir", wt, "--evidence-dir", os.path.join(repo, "evidence"), "--json"],
                  env={"GATES_CHILD_MARKER": nm})
    row("EV1 evidence dir inside checkout", c, j, 70, "harness_error", "evidence_root_in_checkout")
    assertion("EV1 no child", not os.path.exists(nm))

    evlink = os.path.join(base, "evlink")
    os.symlink(repo, evlink)
    c, j, _ = gate(env={"GATES_EVIDENCE_DIR": evlink})
    row("EV2 evidence symlink into checkout", c, j, 70, "harness_error", "evidence_root_in_checkout")
    c, j, _ = gate(env={"GATES_EVIDENCE_DIR": os.path.join(repo, "evmain")})
    row("EV3 main worktree evidence refused", c, j, 70, "harness_error", "evidence_root_in_checkout")

    ev2 = os.path.join(base, "ev2")
    olddir = os.path.join(ev2, "repo", "adhoc", C2, "oldrid")
    os.makedirs(olddir, exist_ok=True)
    with open(os.path.join(olddir, "unit.log"), "w") as fh:
        fh.write("keep\n")
    c, j, _ = gate(env={"GATES_SELFTEST": "1", "GATES_RUN_ID": "oldrid", "GATES_EVIDENCE_DIR": ev2,
                        "FIXTURE_CHILD": "pass"})
    row("EV4 sibling evidence untouched", c, j, 85, "refused", "evidence_exists")
    assertion("EV4 prior log intact", open(os.path.join(olddir, "unit.log")).read() == "keep\n")

    ev5_ev = os.path.join(base, "ev5")
    conc = os.path.join(mk, "conc")
    args5 = ["bash", G, "--mode", "unit", "--dispatch-base", B, "--expect", C2, "--tier", "standard",
             "--workdir", wt, "--json"]
    env5 = clean_env({"GATES_EVIDENCE_DIR": ev5_ev, "GATES_SELFTEST": "1", "GATES_RUN_ID": "samekey",
                      "FIXTURE_CHILD": "pass", "GATES_CHILD_MARKER": conc})
    p1 = subprocess.Popen(args5, env=env5, stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True)
    p2 = subprocess.Popen(args5, env=env5, stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True)
    o1 = p1.communicate()[0] or ""
    o2 = p2.communicate()[0] or ""
    pairs5 = []
    for proc, out in ((p1, o1), (p2, o2)):
        try:
            jj = json.loads(out.strip().splitlines()[-1]) if out.strip() else {}
        except Exception:
            jj = {}
        pairs5.append((proc.returncode, jj))
    pairs5.sort(key=lambda x: x[0])
    LAST["out"] = o1 + o2
    row("EV5 simultaneous winner", pairs5[0][0], pairs5[0][1], 0, "passed")
    row("EV5 simultaneous loser", pairs5[1][0], pairs5[1][1], 85, "refused", "evidence_exists")
    assertion("EV5 single child", lines(conc) == 1)

    roev = os.path.join(base, "roev")
    os.makedirs(roev, exist_ok=True)
    os.chmod(roev, 0o555)
    c, j, _ = gate(env={"GATES_EVIDENCE_DIR": roev})
    os.chmod(roev, 0o755)
    row("EV6 structural io failure", c, j, 70, "harness_error", "evidence_io_failed")

    shim = os.path.join(base, "shim")
    os.makedirs(shim, exist_ok=True)
    real_git = subprocess.run(["bash", "-c", "command -v git"], capture_output=True, text=True).stdout.strip()
    with open(os.path.join(shim, "git"), "w") as fh:
        fh.write("#!/usr/bin/env bash\nfor a in \"$@\"; do if [ \"$a\" = worktree ]; then "
                 "echo 'fatal: worktree list unavailable' >&2; exit 128; fi; done\n"
                 "exec " + real_git + " \"$@\"\n")
    os.chmod(os.path.join(shim, "git"), 0o755)
    nm = os.path.join(mk, "nmEV7")
    c, j, _ = gate(env={"PATH": shim + os.pathsep + os.environ.get("PATH", ""), "GATES_CHILD_MARKER": nm})
    row("EV7 worktree enumeration failure refused", c, j, 70, "harness_error", "worktree_list_failed")
    assertion("EV7 no child", not os.path.exists(nm))

    wtnl = os.path.join(base, 'wt"nl\npath')
    gitx(repo, "worktree", "add", "-q", "--detach", wtnl, C2)
    c, j, _ = gate(env={"GATES_EVIDENCE_DIR": os.path.join(wtnl, "evidence")})
    row("EV8 newline sibling checkout refused", c, j, 70, "harness_error", "evidence_root_in_checkout")

    ev9 = os.path.join(base, "ev9")
    outside9 = os.path.join(base, "outside9")
    os.makedirs(outside9, exist_ok=True)
    os.makedirs(os.path.join(ev9, "repo"), exist_ok=True)
    os.symlink(outside9, os.path.join(ev9, "repo", "adhoc"))
    nm = os.path.join(mk, "nmEV9")
    c, j, _ = gate(env={"GATES_EVIDENCE_DIR": ev9, "GATES_CHILD_MARKER": nm})
    row("EV9 symlinked namespace component refused", c, j, 70, "harness_error", "evidence_path_symlink")
    assertion("EV9 zero writes outside", os.listdir(outside9) == [] and not os.path.exists(nm))

    envout = os.path.join(mk, "envout")
    c, j, _ = gate(env={"FIXTURE_CHILD": "pass", "FIXTURE_ENV_OUT": envout,
                        "DATABASE_URL": "postgres://sentinel/db",
                        "TEST_DATABASE_URL": "postgres://sentinel/test",
                        "MIGRATION_DATABASE_URL": "postgres://sentinel/mig"})
    row("ENV ambient DB URLs stripped", c, j, 0, "passed")
    assertion("ENV sentinel values",
              os.path.exists(envout) and open(envout).read() == "DB=unset\nTDb=unset\nMDB=unset\n")

    # ---- lifecycle rows ----
    c, j, _ = gate(mode="e2e", db=L, expect=L2, tier="critical", wd=wtl)
    row("26 requires missing mem_cgroup", c, j, 70, "harness_error", "missing_capability:mem_cgroup")
    assertion("26b setup did not run", not os.path.exists(mk + "/setup26"))
    c, j, _ = gate(mode="rust", db=L, expect=L2, tier="critical", wd=wtl)
    row("27 setup failure", c, j, 70, "harness_error", "setup_failed")
    assertion("27b body did not run", not os.path.exists(mk + "/body27"))
    c, j, _ = gate(mode="unit", db=L, expect=L2, tier="critical", wd=wtl)
    row("28 teardown failure", c, j, 70, "harness_error", "teardown_failed")
    assertion("28b result retained", j.get("result_outcome") == "passed")
    c, j, _ = gate(mode="e2e", db=L3, expect=L4, tier="critical", wd=wtm)
    row("29 mem_cgroup probe unverified", c, j, 70, "harness_error", "missing_capability:mem_cgroup")
    assertion("29b probe reported", str(j.get("mem_cgroup_probe", "")).startswith("unverified:"))

    shutil.rmtree(base, ignore_errors=True)
    npass = sum(1 for r in results if r["ok"])
    process_rows = [r for r in results if r["kind"] == "process"]
    inv_violations = [
        r["name"] for r in process_rows
        if not isinstance(r["outcome"], str) or (r["outcome"] == "passed") != (r["code"] == 0)
    ]
    exit_invariant = {
        "checked": len(process_rows),
        "violations": inv_violations,
        "ok": not inv_violations,
    }
    doc = {
        "mode": "selftest",
        "outcome": "passed" if (npass == len(results) and not inv_violations) else "failed",
        "passed": npass,
        "failed": len(results) - npass,
        "total": len(results),
        "exit_invariant": exit_invariant,
        "rows": [
            {"id": i, "check": r["name"], "kind": r["kind"], "exit": r["code"],
             "outcome": r["outcome"], "reason": r["reason"], "ok": r["ok"],
             "diagnostics": r["diag"]}
            for i, r in enumerate(results, 1)
        ],
    }
    if json_out:
        print(json.dumps(doc))
        return 0 if doc["outcome"] == "passed" else 1
    print(f"SELFTEST {doc['passed']}/{doc['total']} passed outcome={doc['outcome']}")
    for r in results:
        print(f"{'OK  ' if r['ok'] else 'FAIL'} {r['name']}: exit={r['code']} outcome={r['outcome']} reason={r['reason']}")
    if inv_violations:
        print("EXIT INVARIANT VIOLATIONS: " + ", ".join(inv_violations))
    return 0 if doc["outcome"] == "passed" else 1


def main():
    argv = sys.argv[1:]
    if argv and argv[0] == "paircheck":
        rest = argv[1:]
        receipt_path = None
        if "--receipt" in rest:
            i = rest.index("--receipt")
            if i + 2 != len(rest):
                print(json.dumps({"outcome": "refused", "refusal_reason": "missing_flag", "harness_rc": 84, "stage": "preflight"}))
                return 84
            receipt_path = rest[i + 1]
            rest = rest[:i]
        if len(rest) != 2:
            print(json.dumps({"outcome": "refused", "refusal_reason": "missing_flag", "harness_rc": 84, "stage": "preflight"}))
            return 84
        return paircheck(rest[0], rest[1], receipt_path)
    try:
        flags, json_out, rest = parse_args(argv)
        validate(flags)
    except Refusal as r:
        out = "harness_error" if r.code == 70 else "refused"
        print(json.dumps({"outcome": out, "refusal_reason": r.reason, "harness_rc": r.code, "stage": "preflight"}))
        return r.code
    if flags.get("mode") == "selftest":
        return selftest(json_out)
    argv, rcerr = resolve_invocation(flags, argv)
    if rcerr:
        print(json.dumps(preflight_doc("refused", "oracle_absent_at_base", rcerr)))
        return rcerr
    if flags.get("mode") == "preflight":
        return run_preflight_entry(argv, flags)
    stage = os.environ.get("GATES_STAGE")
    if stage is None:
        rc = run_base_preflight(argv, flags)
        if rc is not None:
            return rc
        rc = run_red_harness(argv, flags)
        if rc is not None:
            return rc
        os.environ["GATES_STAGE"] = "execute"
        stage = "execute"
    if stage == "preflight":
        try:
            ctx = preflight(flags)
            data, ehash = measure_entry()
            if (data is None or ehash != ctx["base_harness_sha256"]
                    or git_blob_sha1(data) != ctx["base_harness_blob"]):
                raise Refusal(70, "entry_not_dispatch_base")
            doc = {
                "outcome": "passed", "stage": "preflight", "mode": flags["mode"],
                "tier": flags.get("tier"), "dispatch_base": ctx["db"],
                "side": ctx["side"], "red": ctx.get("red"), "expect": ctx.get("expect"),
                "entry_sha256": ehash, "entry_blob": ctx["base_harness_blob"],
                "base_harness_blob": ctx["base_harness_blob"],
                "base_harness_sha256": ctx["base_harness_sha256"],
                "base_adapter_blob": ctx["base_adapter_blob"],
                "base_adapter_sha256": ctx["base_adapter_sha256"],
                "adapter_sha256": sha256_bytes(ctx["adapter_bytes"]),
                "red_harness_blob": ctx.get("red_harness_blob"),
                "red_harness_sha256": ctx.get("red_harness_sha256"),
                "witness_blob": ctx.get("witness_blob"),
                "witness_path": flags.get("file"),
                "witness_side": flags.get("witness-side"),
                "expect_failure": (normalize_expect_failure(flags.get("expect-failure"))
                                   if flags.get("mode") == "witness" else None),
            }
            print(json.dumps(with_exec(doc)))
            return 0
        except Refusal as r:
            out = "harness_error" if r.code == 70 else "refused"
            print(json.dumps(with_exec(preflight_doc(out, r.reason, r.code))))
            return r.code
    return run_harness(flags, json_out, rest)


if __name__ == "__main__":
    sys.exit(main())
__GATES_PY__
GATES_PY_TMP="$_tmp" GATES_SELF="$0" exec python3 "$_tmp" "$@"
