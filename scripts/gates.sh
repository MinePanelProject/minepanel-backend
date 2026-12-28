#!/usr/bin/env bash
# gates.sh — gate harness, pipeline contract v3.3. Single self-contained file.
# bash gates.sh --mode <selftest|unit|rust|e2e|witness> ... ; bash gates.sh paircheck <red.json> <green.json>
set -uo pipefail
GATES_SELF="${GATES_SELF:-$0}"
_tmp="$(mktemp "${TMPDIR:-/tmp}/gates-py.XXXXXX")" || { echo '{"outcome":"harness_error","refusal_reason":"tmp_failed"}'; exit 70; }
awk 'BEGIN{on=0} /^: <<.__GATES_PY__.$/{on=1;next} /^__GATES_PY__$/{on=0} on{print}' "$0" > "$_tmp" || exit 70
: <<'__GATES_PY__'
import os, sys, json, subprocess, fnmatch, datetime, hashlib, glob, shutil, tempfile, shlex, posixpath, atexit, re

GATE_MODES = ("unit", "rust", "e2e")
FLAG_KEYS = ("mode", "dispatch-base", "expect", "red", "tier", "workdir", "file",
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
            json_out = True
        elif a.startswith("--"):
            key = a[2:]
            if key not in FLAG_KEYS:
                raise Refusal(84, "unexpected_flag")
            if i + 1 >= len(argv):
                raise Refusal(84, "missing_flag")
            flags[key] = argv[i + 1]
            i += 1
        else:
            rest.append(a)
        i += 1
    return flags, json_out, rest


def validate(flags):
    mode = flags.get("mode")
    if mode is None:
        raise Refusal(84, "missing_flag")
    if mode == "selftest":
        if set(flags) - {"mode"}:
            raise Refusal(84, "unexpected_flag")
        return
    if mode not in GATE_MODES + ("witness",):
        raise Refusal(84, "missing_flag")
    base = {"mode", "dispatch-base", "tier", "workdir", "evidence-dir", "inc"}
    if mode in GATE_MODES:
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
    if mode == "witness":
        f = flags["file"]
        if (not f or f.startswith("/") or ".." in f.split("/") or f != posixpath.normpath(f)
                or f == "." or "\x00" in f or "\n" in f):
            raise Refusal(84, "invalid_path")
        pat = flags["expect-failure"]
        if "\n" in pat or "\r" in pat or not re.match(r"^\^Error: WITNESS:[A-Za-z0-9_.-]+: .+$", pat):
            raise Refusal(84, "invalid_pattern")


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


def preflight(flags):
    """Raises Refusal for 70/83-86. Returns dict of resolved context."""
    mode = flags["mode"]
    validate(flags)
    wt = os.path.abspath(flags["workdir"])
    rc, top, _ = git(wt, "rev-parse", "--show-toplevel")
    if rc != 0:
        raise Refusal(83, "oracle_absent_at_base")
    repo = top or wt
    _, common, _ = git(wt, "rev-parse", "--git-common-dir")
    common = os.path.abspath(os.path.join(wt, common)) if common and not os.path.isabs(common) else common
    repo_name = os.path.basename(os.path.dirname(common)) if os.path.basename(common) == ".git" else os.path.basename(common)
    db = flags["dispatch-base"]
    side = side_sha(flags, mode)
    rc, side_full, _ = git(repo, "rev-parse", f"{side}^{{commit}}")
    side_invalid = rc != 0
    if side_invalid:
        side_full = side

    # evidence root must be external to the checkout; 85 target exists (full SHA dir)
    rid, rid_src = run_id()
    ev_root = flags.get("evidence-dir") or os.environ.get("GATES_EVIDENCE_DIR") or os.path.expanduser("~/.local/state/gates-evidence")
    ev_root = os.path.abspath(ev_root)
    ev_real = os.path.realpath(ev_root)
    for guarded in (os.path.realpath(repo), os.path.realpath(wt)):
        if ev_real == guarded or ev_real.startswith(guarded + os.sep):
            raise Refusal(70, "evidence_root_in_checkout")
    ev_path = os.path.join(ev_root, repo_name, flags.get("inc", "adhoc"), side_full,
                           f"{mode}-{rid}.json")
    if os.path.exists(ev_path):
        raise Refusal(85, "evidence_exists")

    # 83 oracle present at dispatch base, not dirty in candidate
    for p in ("scripts/gates.sh", "pipeline.adapter.json"):
        rc, _, _ = git(repo, "cat-file", "-e", f"{db}:{p}")
        if rc != 0:
            raise Refusal(83, "oracle_absent_at_base")
    _, dirty_oracle, _ = git(repo, "status", "--porcelain", "--", "scripts/gates.sh", "pipeline.adapter.json")
    if dirty_oracle.strip():
        raise Refusal(83, "oracle_dirty")

    # 82 ancestry
    if side_invalid:
        raise Refusal(82, "base_not_ancestor")
    if mode == "witness":
        for sha in [side_full] + ([flags["red"]] if flags.get("witness-side") == "green" else []):
            rcf, shaf, _ = git(repo, "rev-parse", f"{sha}^{{commit}}")
            if rcf != 0:
                raise Refusal(82, "base_not_ancestor")
            rct, typ, _ = git(repo, "cat-file", "-t", f"{shaf}:{flags['file']}")
            if rct != 0 or typ != "blob":
                raise Refusal(84, "invalid_path")
    rc, _, _ = git(repo, "merge-base", "--is-ancestor", db, side_full)
    if rc != 0:
        raise Refusal(82, "base_not_ancestor")
    if mode == "witness" and flags.get("witness-side") == "green":
        rc, _, _ = git(repo, "merge-base", "--is-ancestor", flags["red"], side_full)
        if rc != 0:
            raise Refusal(82, "red_not_ancestor_of_expect")

    # 81 dirty tree
    _, st, _ = git(wt, "status", "--porcelain")
    if st.strip():
        raise Refusal(81, "worktree_dirty")

    # 80 HEAD vs side sha
    rc, head, _ = git(wt, "rev-parse", "HEAD")
    if rc != 0:
        raise Refusal(83, "oracle_absent_at_base")
    if head != side_full:
        raise Refusal(80, "expect_mismatch")

    # 86 tier underclassified, decided from dispatch-base adapter raw blob
    rc, adjson_b, _ = git_bytes(repo, "cat-file", "blob", f"{db}:pipeline.adapter.json")
    if rc != 0:
        raise Refusal(83, "oracle_absent_at_base")
    try:
        adapter = json.loads(adjson_b.decode("utf-8"))
    except Exception:
        raise Refusal(83, "oracle_absent_at_base")
    if flags["tier"] in ("light", "standard"):
        rc, diff_b, _ = git_bytes(repo, "diff", "-z", "--name-only", "--no-renames", db, side_full)
        if rc != 0:
            raise Refusal(70, "git_diff_failed")
        names = [n.decode("utf-8", "surrogateescape") for n in diff_b.split(b"\0") if n]
        bp = adapter.get("boundary_paths", [])
        for name in names:
            if any(fnmatch.fnmatch(name, g) for g in bp):
                raise Refusal(86, "tier_underclassified")
        for p in ("scripts/gates.sh", "pipeline.adapter.json"):
            _, b_side, _ = git(repo, "rev-parse", f"{side_full}:{p}")
            _, b_db, _ = git(repo, "rev-parse", f"{db}:{p}")
            if b_side != b_db:
                raise Refusal(86, "tier_underclassified")

    return {"repo": repo, "repo_name": repo_name, "wt": wt, "db": db, "side": side_full,
            "adapter": adapter, "rid": rid, "rid_src": rid_src, "ev_path": ev_path,
            "ev_root": ev_root, "mode": mode}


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
    image = (adapter or {}).get("mem_probe_image") or os.environ.get("GATES_MEM_PROBE_IMAGE") or "alpine"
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
            p = subprocess.run(["docker", "image", "inspect", ref], capture_output=True)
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
    if missing:
        record["outcome"] = "harness_error"
        record["refusal_reason"] = "missing_capability:" + ",".join(missing)
        record["harness_rc"] = 70
        return 70
    port = free_port()
    env = {k: str(v).replace("{db_port}", str(port)) for k, v in (mconf.get("env") or {}).items()}
    env["GATES_OWNER"] = ctx["rid"]
    env["GATES_RUN_ID"] = ctx["rid"]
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
            record["outcome"] = "harness_error"
            record["refusal_reason"] = "missing_json_report"
            return 70
        total, pending = j.get("numTotalTests"), j.get("numPendingTests")
        record["numTotalTests"], record["numPendingTests"] = total, pending
        if not is_int(total) or total <= 0 or not is_int(pending) or pending != 0:
            record["outcome"] = "failed"
            return 1
        passed_n, failed_n = j.get("numPassedTests"), j.get("numFailedTests")
        if passed_n is not None or failed_n is not None:
            if not (is_int(passed_n) and is_int(failed_n) and passed_n + failed_n == total and failed_n == 0):
                record["outcome"] = "failed"
                return 1
    record["outcome"] = "passed"
    return 0


def witness_result(j):
    if not isinstance(j, dict):
        return None
    tr = j.get("testResults")
    if not isinstance(tr, list) or len(tr) != 1 or not isinstance(tr[0], dict):
        return None
    ar = tr[0].get("assertionResults")
    if not isinstance(ar, list) or len(ar) != 1 or not isinstance(ar[0], dict):
        return None
    res = ar[0]
    full = res.get("fullName")
    if not isinstance(full, str) or not full.strip():
        return None
    return res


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
    cmd = subst_cmd(mconf.get("command"), file=flags["file"], json=jpath)
    rc = run_child(cmd, ctx["wt"], logf, jpath, extra_env=ctx.get("mode_env"))
    c = classify_child(rc)
    steps = record.get("steps", [])
    steps.append({"command": cmd, **c})
    record["steps"] = steps
    record["child_rc"] = c["child_rc"]
    record["signal"] = c["signal"]
    record["witness_path"] = flags["file"]
    if c["outcome"] == "signal_or_host":
        record["outcome"] = "signal_or_host"
        return 1
    j = load_jest_json(jpath)
    if j is None:
        record["outcome"] = "not_run"
        record["refusal_reason"] = "no_json_report"
        return 1
    total, pending = j.get("numTotalTests"), j.get("numPendingTests")
    record["numTotalTests"], record["numPendingTests"] = total, pending
    res = witness_result(j)
    if res is None or not is_int(total) or total != 1 or not is_int(pending) or pending != 0:
        record["outcome"] = "not_run"
        return 1
    full = res.get("fullName")
    status = res.get("status")
    msgs = res.get("failureMessages")
    if not isinstance(msgs, list):
        msgs = []
    first = msgs[0].splitlines()[0] if msgs and isinstance(msgs[0], str) and msgs[0].splitlines() else ""
    record["fullName"] = full
    record["witness_first_line"] = first[:200]
    prefix = flags["expect-failure"][1:]  # drop '^'
    side = flags["witness-side"]
    if side == "red":
        if c["child_rc"] != 0 and status == "failed" and msgs and first.startswith(prefix):
            record["outcome"] = "passed"
            return 0
        record["outcome"] = "not_run"
        return 1
    if c["child_rc"] == 0 and status == "passed" and not msgs:
        record["outcome"] = "passed"
        return 0
    if c["child_rc"] != 0 and status == "failed" and msgs and first.startswith(prefix):
        record["outcome"] = "failed"
        return 1
    record["outcome"] = "not_run"
    return 1


def witness_blobs(repo, sha, adapter):
    out = {}
    for p in adapter.get("witness_side_paths", []):
        rc, v, _ = git(repo, "rev-parse", f"{sha}:{p}")
        out[p] = v if rc == 0 else "missing"
    return out


def run_base_preflight(argv, flags):
    """Trusted entry: run preflight only, from the pinned raw dispatch-base harness blob."""
    db, wd = flags.get("dispatch-base"), flags.get("workdir")
    if not db or not wd:
        return None
    rc, base_bytes, _ = git_bytes(wd, "cat-file", "blob", f"{db}:scripts/gates.sh")
    if rc != 0:
        return None  # preflight will report 83 oracle_absent_at_base
    fd, tmp = tempfile.mkstemp(prefix="gates-base-", suffix=".sh")
    try:
        with os.fdopen(fd, "wb") as fh:
            fh.write(base_bytes)
        env = dict(os.environ)
        env["GATES_STAGE"] = "preflight"
        env.pop("GATES_SELF", None)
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
    """Witness execution harness is the --red blob on both sides."""
    if flags.get("mode") != "witness":
        return None
    wd = flags["workdir"]
    rc, red_sha, _ = git(wd, "rev-parse", f"{flags['red']}^{{commit}}")
    if rc != 0:
        return None  # preflight will classify
    rc, red_bytes, _ = git_bytes(wd, "cat-file", "blob", f"{red_sha}:scripts/gates.sh")
    if rc != 0:
        return None
    self_path = os.environ.get("GATES_SELF") or sys.argv[0]
    try:
        cur = open(self_path, "rb").read()
    except OSError:
        cur = b""
    if sha256_bytes(red_bytes) == sha256_bytes(cur):
        return None
    fd, tmp = tempfile.mkstemp(prefix="gates-red-", suffix=".sh")
    try:
        with os.fdopen(fd, "wb") as fh:
            fh.write(red_bytes)
        env = dict(os.environ)
        env["GATES_STAGE"] = "execute"
        env["GATES_SELF"] = tmp
        p = subprocess.run(["bash", tmp, *argv], env=env)
        return p.returncode
    finally:
        try:
            os.unlink(tmp)
        except OSError:
            pass


def run_harness(flags, json_out, rest):
    mode = flags["mode"]
    validate(flags)
    record = {"outcome": None, "harness_rc": None, "stage": "preflight", "mode": mode,
              "tier": flags.get("tier"), "run_id_source": None}
    try:
        ctx = preflight(flags)
    except Refusal as r:
        record["outcome"] = "harness_error" if r.code == 70 else "refused"
        record["refusal_reason"] = r.reason
        record["harness_rc"] = r.code
        record["stage"] = "preflight"
        print(json.dumps(record))
        return r.code

    os.makedirs(os.path.dirname(ctx["ev_path"]), exist_ok=True)
    try:
        fd = os.open(ctx["ev_path"], os.O_CREAT | os.O_EXCL | os.O_WRONLY, 0o644)
        os.close(fd)
    except FileExistsError:
        record["outcome"], record["harness_rc"] = "refused", 85
        record["refusal_reason"] = "evidence_exists"
        print(json.dumps(record))
        return 85
    ctx["report_path"] = os.path.join(os.path.dirname(ctx["ev_path"]), f"{ctx['mode']}-{ctx['rid']}.report.json")
    repo, db, wt, side = ctx["repo"], ctx["db"], ctx["wt"], ctx["side"]
    _, base_harness_b, _ = git_bytes(repo, "cat-file", "blob", f"{db}:scripts/gates.sh")
    _, base_adapter_b, _ = git_bytes(repo, "cat-file", "blob", f"{db}:pipeline.adapter.json")
    expect_sha = git(repo, "rev-parse", flags["expect"])[1] if flags.get("expect") else None
    red_sha = git(repo, "rev-parse", flags["red"])[1] if flags.get("red") else None
    exec_ref = f"{flags['red']}:scripts/gates.sh" if mode == "witness" else f"{side}:scripts/gates.sh"
    record.update({
        "stage": "run", "repo": ctx["repo_name"],
        "json_report_path": ctx["report_path"],
        "witness_path": flags.get("file"),
        "head": git(wt, "rev-parse", "HEAD")[1],
        "expect": expect_sha,
        "red": red_sha,
        "dispatch_base": git(repo, "rev-parse", db)[1],
        "porcelain_empty": git(wt, "status", "--porcelain")[1].strip() == "",
        "run_id": ctx["rid"], "run_id_source": ctx["rid_src"],
        "harness_blob": git(repo, "rev-parse", exec_ref)[1],
        "harness_sha256": sha256_bytes(base_harness_b),
        "adapter_sha256": sha256_bytes(base_adapter_b),
    })
    if mode == "witness":
        record["witness_side"] = flags["witness-side"]
        record["witness_blob"] = git(repo, "rev-parse", f"{side}:{flags['file']}")[1]
        record["witness_side_blobs"] = witness_blobs(repo, side, ctx["adapter"])
    ev_path = ctx["ev_path"]
    log_path = ev_path[:-5] + ".log"
    mconf = (ctx["adapter"].get("modes") or {}).get(mode) or {}
    body = do_witness if mode == "witness" else do_gate_run
    with open(log_path, "w") as logf:
        rc = run_lifecycle(flags, ctx, logf, record, mconf, body)
    record["log_path"] = log_path
    record["harness_rc"] = rc
    record["stage"] = "run"
    with open(ev_path, "w") as fh:
        json.dump(record, fh, indent=2, sort_keys=True)
    print(json.dumps(record))
    return rc


# ---- pair check (comparison helper: reads two records, no cross-run state) ----
PAIR_FIELDS = ("red", "expect", "dispatch_base", "witness_path", "witness_blob", "harness_blob",
               "witness_side_blobs", "adapter_sha256", "harness_sha256", "numTotalTests",
               "fullName", "outcome")


def validate_witness_record(doc):
    errs = []
    if not isinstance(doc, dict):
        return ["record_not_object"]
    if doc.get("mode") != "witness":
        errs.append("mode")
    if doc.get("outcome") != "passed":
        errs.append("outcome")
    if doc.get("stage") != "run":
        errs.append("stage")
    side = doc.get("witness_side")
    if side not in ("red", "green"):
        errs.append("witness_side")
    for k in ("head", "red", "dispatch_base", "witness_blob", "harness_blob",
              "adapter_sha256", "harness_sha256", "fullName"):
        if not isinstance(doc.get(k), str) or not doc.get(k):
            errs.append(f"missing:{k}")
    if not isinstance(doc.get("witness_side_blobs"), dict):
        errs.append("witness_side_blobs")
    if doc.get("numTotalTests") != 1 or doc.get("numPendingTests") != 0:
        errs.append("counts")
    wp = doc.get("witness_path")
    if (not isinstance(wp, str) or not wp or wp.startswith("/") or ".." in wp.split("/")
            or wp != posixpath.normpath(wp)):
        errs.append("witness_path")
    if side == "red":
        if doc.get("expect") is not None and not isinstance(doc.get("expect"), str):
            errs.append("expect")
        if doc.get("head") != doc.get("red"):
            errs.append("red_head")
    elif side == "green":
        if not isinstance(doc.get("expect"), str) or not doc.get("expect"):
            errs.append("missing:expect")
        if doc.get("head") != doc.get("expect"):
            errs.append("green_head")
        if doc.get("red") == doc.get("expect"):
            errs.append("red_equals_expect")
    return sorted(set(errs))


def paircheck(a_path, b_path):
    try:
        a = json.load(open(a_path))
        b = json.load(open(b_path))
    except Exception:
        print(json.dumps({"outcome": "harness_error", "refusal_reason": "unreadable_record"}))
        return 70
    errs = ["a:" + e for e in validate_witness_record(a)] + ["b:" + e for e in validate_witness_record(b)]
    if errs:
        print(json.dumps({"outcome": "not_run", "errors": errs}))
        return 1
    if a.get("witness_side") == b.get("witness_side"):
        print(json.dumps({"outcome": "not_run", "errors": ["duplicate_side"]}))
        return 1
    diff = []
    red, green = (a, b) if a.get("witness_side") == "red" else (b, a)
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
    src = os.environ.get("GATES_SELF") or sys.argv[0]

    def run(args, env=None, cwd=None):
        e = dict(os.environ)
        for k in ("GATES_REEXEC", "GATES_STAGE", "GATES_SELF"):
            e.pop(k, None)
        e["GATES_EVIDENCE_DIR"] = ev
        if env:
            e.update(env)
        p = subprocess.run(args if isinstance(args, list) else ["bash", args], cwd=cwd, env=e,
                           capture_output=True, text=True)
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
    os.makedirs(repo)
    gitx(repo, "init", "-q", "-b", "master")
    gitx(repo, "config", "user.email", "s@x")
    gitx(repo, "config", "user.name", "s")
    os.makedirs(os.path.join(repo, "scripts"))
    open(os.path.join(repo, "README"), "w").write("pre\n")
    gitx(repo, "add", "-A"); gitx(repo, "commit", "-qm", "pre")
    pre = gitx(repo, "rev-parse", "HEAD")

    # adoption commit
    shutil.copy(src, os.path.join(repo, "scripts", "gates.sh"))
    os.chmod(os.path.join(repo, "scripts", "gates.sh"), 0o755)
    os.makedirs(os.path.join(repo, "bin")); os.makedirs(os.path.join(repo, "src", "auth")); os.makedirs(os.path.join(repo, "test"))
    open(os.path.join(repo, "bin", "child.sh"), "w").write(
        '#!/usr/bin/env bash\ncase "${FIXTURE_CHILD:-pass}" in\n'
        ' pass) echo \'{"numTotalTests":1,"numPendingTests":0,"numPassedTests":1,"numFailedTests":0,"success":true}\' > "$GATES_JSON_REPORT"; exit 0;;\n'
        ' fail) echo \'{"numTotalTests":1,"numPendingTests":0,"numPassedTests":0,"numFailedTests":1,"success":false}\' > "$GATES_JSON_REPORT"; exit 1;;\n'
        ' zero) echo \'{"numTotalTests":0,"numPendingTests":0,"numPassedTests":0,"numFailedTests":0,"success":true}\' > "$GATES_JSON_REPORT"; exit 0;;\n'
        ' exit80) echo \'{"numTotalTests":1,"numPendingTests":0,"numPassedTests":0,"numFailedTests":1}\' > "$GATES_JSON_REPORT"; exit 80;;\n'
        ' signal) kill -9 $$;;\n'
        'esac\n')
    w_failed = ('{"numTotalTests":1,"numPendingTests":0,"numPassedTests":0,"numFailedTests":1,'
                '"testResults":[{"assertionResults":[{"fullName":"f1 witness","status":"failed",'
                '"failureMessages":["%s"]}]}]}')
    w_passed = ('{"numTotalTests":1,"numPendingTests":0,"numPassedTests":1,"numFailedTests":0,'
                '"testResults":[{"assertionResults":[{"fullName":"f1 witness","status":"passed",'
                '"failureMessages":[]}]}]}')
    open(os.path.join(repo, "bin", "witness.sh"), "w").write(
        '#!/usr/bin/env bash\n'
        'ML="Error: WITNESS:f1: EXDEV: cross-device link\\n    at Object.<anonymous> (test/witness.spec.ts:10:5)"\n'
        'ML2="Error: EXDEV: cross-device link\\n    at setup"\n'
        f'W_FAILED=\'{w_failed}\'\n'
        f'W_PASSED=\'{w_passed}\'\n'
        'case "${FIXTURE_WITNESS:-red_match}" in\n'
        ' red_match) printf "$W_FAILED" "$ML" > "$GATES_JSON_REPORT"; exit 1;;\n'
        ' setup_err) printf "$W_FAILED" "$ML2" > "$GATES_JSON_REPORT"; exit 1;;\n'
        ' unmatched) printf "$W_FAILED" "Error: WITNESS:f1: quota exceeded" > "$GATES_JSON_REPORT"; exit 1;;\n'
        ' pass_at_red) printf "$W_PASSED" > "$GATES_JSON_REPORT"; exit 0;;\n'
        ' green_pass) printf "$W_PASSED" > "$GATES_JSON_REPORT"; exit 0;;\n'
        ' green_fail) printf "$W_FAILED" "$ML" > "$GATES_JSON_REPORT"; exit 1;;\n'
        'esac\n')
    adapter = {
        "boundary_paths": ["scripts/gates.sh", "pipeline.adapter.json", "src/auth/**"],
        "witness_side_paths": ["test/**", "tsconfig.json"],
        "evidence_dir": ev,
        "modes": {
            "unit": {"commands": [["bash", "bin/child.sh"], ["bash", "-c", "exit 0"]], "json_report": True, "spec_glob": ["test/ok.e2e-spec.ts"]},
            "rust": {"commands": [["bash", "-c", "exit 0"]], "json_report": False, "spec_glob": None},
            "e2e": {"commands": [["bash", "-c", "exit 0"]], "json_report": False, "spec_glob": ["test/never-existed.spec.ts"]},
            "witness": {"command": ["bash", "bin/witness.sh", "{file}"], "json_report": True},
        },
    }
    json.dump(adapter, open(os.path.join(repo, "pipeline.adapter.json"), "w"), indent=2)
    open(os.path.join(repo, "test", "ok.e2e-spec.ts"), "w").write("ok\n")
    open(os.path.join(repo, "test", "witness.spec.ts"), "w").write("witness v1\n")
    open(os.path.join(repo, "tsconfig.json"), "w").write("{}\n")
    open(os.path.join(repo, "src", "x.ts"), "w").write("export const x = 1\n")
    open(os.path.join(repo, "src", "auth", "a.ts"), "w").write("auth\n")
    for f in ("bin/child.sh", "bin/witness.sh"):
        os.chmod(os.path.join(repo, f), 0o755)
    gitx(repo, "add", "-A"); gitx(repo, "commit", "-qm", "adoption")
    B = gitx(repo, "rev-parse", "HEAD")

    open(os.path.join(repo, "src", "x.ts"), "w").write("export const x = 2\n")
    gitx(repo, "add", "-A"); gitx(repo, "commit", "-qm", "work")
    C = gitx(repo, "rev-parse", "HEAD")
    # commit with no witness-side change but new witness-side-unchanged content
    open(os.path.join(repo, "src", "x.ts"), "w").write("export const x = 3\n")
    gitx(repo, "add", "-A"); gitx(repo, "commit", "-qm", "work2")
    C2 = gitx(repo, "rev-parse", "HEAD")
    # commit F: witness side changed
    gitx(repo, "checkout", "-qb", "wchanged", C2)
    open(os.path.join(repo, "test", "witness.spec.ts"), "w").write("witness v2\n")
    gitx(repo, "add", "-A"); gitx(repo, "commit", "-qm", "witness side change")
    F = gitx(repo, "rev-parse", "HEAD")
    # commit E: deletes the spec (writer-deleted glob)
    gitx(repo, "checkout", "-qb", "deleted", C2)
    subprocess.run(["git", "-C", repo, "rm", "-q", "test/ok.e2e-spec.ts"], capture_output=True)
    open(os.path.join(repo, "src", "x.ts"), "w").write("export const x = 4\n")
    gitx(repo, "add", "-A"); gitx(repo, "commit", "-qm", "delete spec")
    E = gitx(repo, "rev-parse", "HEAD")
    # commit D (branch authless): removes boundary rule from adapter + touches src/auth
    gitx(repo, "checkout", "-qb", "authless", C2)
    a2 = json.loads(json.dumps(adapter))
    a2["boundary_paths"] = ["scripts/gates.sh"]
    json.dump(a2, open(os.path.join(repo, "pipeline.adapter.json"), "w"), indent=2)
    open(os.path.join(repo, "src", "auth", "a.ts"), "w").write("auth changed\n")
    g = open(os.path.join(repo, "scripts", "gates.sh")).read()
    gitx(repo, "add", "-A"); gitx(repo, "commit", "-qm", "drop boundary rule")
    Da = gitx(repo, "rev-parse", "HEAD")
    # forged candidate: also strips the 86 branch out of its own gates.sh (row 21b)
    open(os.path.join(repo, "scripts", "gates.sh"), "a").write("# forged: 86 branch stripped\n")
    gitx(repo, "add", "-A"); gitx(repo, "commit", "-qm", "forged harness")
    Df = gitx(repo, "rev-parse", "HEAD")
    # diverged branch: has the oracle, is NOT an ancestor of C2 (row 10)
    gitx(repo, "checkout", "-qb", "diverged", B)
    open(os.path.join(repo, "src", "y.ts"), "w").write("y\n")
    gitx(repo, "add", "-A"); gitx(repo, "commit", "-qm", "diverged")
    DIV = gitx(repo, "rev-parse", "HEAD")
    # worktree at C2
    gitx(repo, "worktree", "add", "-q", "--detach", wt, C2)
    # a worktree on authless for the forged candidate test
    wta = os.path.join(base, "wtauth")
    gitx(repo, "worktree", "add", "-q", wta, Da)
    wtf = os.path.join(base, "wtforged")
    gitx(repo, "worktree", "add", "-q", wtf, Df)
    # orphan worktree?  not needed; orphan sha used as --dispatch-base

    G = os.path.join(repo, "scripts", "gates.sh")
    common = ["--workdir", wt]

    LAST = {"out": ""}

    def row(name, code, j, want_rc, want_outcome, want_reason=None, extra=None):
        ok = (code == want_rc) and (j.get("outcome") == want_outcome)
        if want_reason:
            ok = ok and (j.get("refusal_reason") == want_reason)
        if extra:
            ok = ok and all(j.get(k) == v for k, v in extra.items())
        # exit invariant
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

    def gate(mode="unit", db=B, expect=C2, tier="standard", env=None, args=None, script=G, wd=wt):
        a = ["bash", script, "--mode", mode, "--dispatch-base", db, "--expect", expect,
             "--tier", tier, "--workdir", wd, "--json"]
        if args:
            a = ["bash", script] + args
        return run(a, env=env)

    # 1 good child
    c, j, _ = gate(env={"FIXTURE_CHILD": "pass"}); row("1 good child", c, j, 0, "passed")
    # 2 failing child
    c, j, _ = gate(env={"FIXTURE_CHILD": "fail"}); row("2 failing child", c, j, 1, "failed")
    # 3 zero executed assertions
    c, j, _ = gate(env={"FIXTURE_CHILD": "zero"}); row("3 zero assertions", c, j, 1, "failed")
    # 4 empty glob from adapter config
    c, j, _ = gate(mode="e2e"); row("4 empty glob adapter", c, j, 70, "harness_error")
    # 5 empty glob from writer-deleted path
    wte = os.path.join(base, "wte")
    gitx(repo, "worktree", "add", "-q", "--detach", wte, E)
    c, j, _ = gate(db=B, expect=E, wd=wte); row("5 empty glob deleted", c, j, 1, "failed")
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
    # 10 dispatch-base not ancestor (has oracle, not an ancestor of C2)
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
    # witness common args
    def wa(side, red=C, expect=C2, f="test/witness.spec.ts"):
        a = ["bash", G, "--mode", "witness", "--dispatch-base", B, "--tier", "standard",
             "--workdir", wt, "--red", red, "--file", f,
             "--expect-failure", "^Error: WITNESS:f1: EXDEV: cross-device link",
             "--witness-side", side, "--json"]
        if expect:
            a += ["--expect", expect]
        return a
    # 16 setup error
    c, j, _ = run(wa("green"), env={"FIXTURE_WITNESS": "setup_err"}); row("16 setup error", c, j, 1, "not_run")
    # 17 unmatched product message
    c, j, _ = run(wa("green"), env={"FIXTURE_WITNESS": "unmatched"}); row("17 unmatched msg", c, j, 1, "not_run")
    # 18 pass at red  (red side)
    c, j, _ = run(wa("red", red=C2, expect=None), env={"FIXTURE_WITNESS": "pass_at_red"})
    row("18 pass at red", c, j, 1, "not_run")
    # 19 pair with differing oracle blobs: red at C2, green at F (test/ changed between sides)
    shutil.rmtree(os.path.join(ev, "repo"), ignore_errors=True)
    c, jr, _ = run(wa("red", red=C2, expect=None),
                   env={"GATES_SELFTEST": "1", "GATES_RUN_ID": "pr-red", "FIXTURE_WITNESS": "red_match"})
    red_json = os.path.join(ev, "repo", "adhoc", C2, "witness-pr-red.json")
    wf = os.path.join(base, "wtf")
    gitx(repo, "worktree", "add", "-q", "--detach", wf, F)
    wa_green_F = ["bash", G, "--mode", "witness", "--dispatch-base", B, "--tier", "critical",
                  "--workdir", wf, "--red", C2, "--expect", F, "--file", "test/witness.spec.ts",
                  "--expect-failure", "^Error: WITNESS:f1: EXDEV: cross-device link",
                  "--witness-side", "green", "--json"]
    c, jg, out = run(wa_green_F, env={"GATES_SELFTEST": "1", "GATES_RUN_ID": "pr-green", "FIXTURE_WITNESS": "green_pass"})
    green_json = os.path.join(ev, "repo", "adhoc", F, "witness-pr-green.json")
    pc, pj, _ = run(["bash", G, "paircheck", red_json, green_json])
    row("19 oracle blob differs", pc, pj, 1, "not_run")
    # 20 green failure with marker+literal
    c2, jg2, _ = run(wa("green"), env={"GATES_SELFTEST": "1", "GATES_RUN_ID": "r20b", "FIXTURE_WITNESS": "green_fail"})
    row("20 green marker failure", c2, jg2, 1, "failed")
    # 21 tier underclassified: candidate adapter drops boundary rule, touches src/auth/**
    aw = ["bash", G, "--mode", "unit", "--dispatch-base", B, "--expect", Da, "--tier", "standard",
          "--workdir", wta, "--json"]
    c, j, _ = run(aw, env={"FIXTURE_CHILD": "pass"}); row("21 tier underclassified", c, j, 86, "refused")
    # 21b forged candidate: its own gates.sh has the 86 branch stripped -> dispatch-base copy decides
    awf = ["bash", os.path.join(wtf, "scripts", "gates.sh"), "--mode", "unit", "--dispatch-base", B,
           "--expect", Df, "--tier", "standard", "--workdir", wtf, "--json"]
    c, j, _ = run(awf, env={"FIXTURE_CHILD": "pass"}); row("21b tier forged stripped", c, j, 86, "refused")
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

    # ---- lifecycle rows (26-29 of the contract matrix): requires -> setup -> body -> teardown ----
    gitx(repo, "checkout", "-qb", "lifecycle", C2)
    lad = json.loads(json.dumps(adapter))
    mk = os.path.join(base, "marker")
    os.makedirs(mk, exist_ok=True)
    lad["mem_probe_image"] = "gates-no-such-image:0"
    lad["modes"]["e2e"] = {"requires": ["mem_cgroup"], "setup": [["bash", "-c", f"touch {mk}/setup26"]],
                           "commands": [["bash", "-c", "exit 0"]], "json_report": False, "spec_glob": None}
    lad["modes"]["rust"] = {"requires": [], "setup": [["bash", "-c", "exit 3"]],
                            "commands": [["bash", "-c", f"touch {mk}/body27"]],
                            "json_report": False, "spec_glob": None}
    lad["modes"]["unit"] = {"requires": [], "commands": [["bash", "-c", "exit 0"]],
                            "teardown": [["bash", "-c", "exit 1"]], "json_report": False, "spec_glob": None}
    json.dump(lad, open(os.path.join(repo, "pipeline.adapter.json"), "w"), indent=2)
    gitx(repo, "add", "-A"); gitx(repo, "commit", "-qm", "lifecycle adapter")
    L = gitx(repo, "rev-parse", "HEAD")
    open(os.path.join(repo, "src", "x.ts"), "a").write("//lifecycle\n")
    gitx(repo, "add", "-A"); gitx(repo, "commit", "-qm", "lifecycle work")
    L2 = gitx(repo, "rev-parse", "HEAD")
    wtl = os.path.join(base, "wtl")
    gitx(repo, "worktree", "add", "-q", "--detach", wtl, L2)
    # 26 requires missing (mem_cgroup): setup never ran
    c, j, _ = gate(mode="e2e", db=L, expect=L2, tier="critical", wd=wtl)
    row("26 requires missing mem_cgroup", c, j, 70, "harness_error", "missing_capability:mem_cgroup")
    assertion("26b setup did not run", not os.path.exists(f"{mk}/setup26"))
    # 27 setup failure stops body
    c, j, _ = gate(mode="rust", db=L, expect=L2, tier="critical", wd=wtl)
    row("27 setup failure", c, j, 70, "harness_error", "setup_failed")
    assertion("27b body did not run", not os.path.exists(f"{mk}/body27"))
    # 28 teardown failure is never green, result retained
    c, j, _ = gate(mode="unit", db=L, expect=L2, tier="critical", wd=wtl)
    row("28 teardown failure", c, j, 70, "harness_error", "teardown_failed")
    assertion("28b result retained", j.get("result_outcome") == "passed")
    # 29 mem_cgroup probe with image absent (--pull=never) -> unverified
    gitx(repo, "checkout", "-q", "lifecycle")
    lad2 = json.loads(json.dumps(lad))
    lad2["modes"]["e2e"] = {"requires": ["mem_cgroup"], "commands": [["bash", "-c", "exit 0"]],
                            "json_report": False, "spec_glob": None}
    json.dump(lad2, open(os.path.join(repo, "pipeline.adapter.json"), "w"), indent=2)
    gitx(repo, "add", "-A"); gitx(repo, "commit", "-qm", "mem probe adapter")
    L3 = gitx(repo, "rev-parse", "HEAD")
    open(os.path.join(repo, "src", "x.ts"), "a").write("//mem probe\n")
    gitx(repo, "add", "-A"); gitx(repo, "commit", "-qm", "mem probe work")
    L4 = gitx(repo, "rev-parse", "HEAD")
    wtm = os.path.join(base, "wtmem")
    gitx(repo, "worktree", "add", "-q", "--detach", wtm, L4)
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
        if len(argv) < 3:
            print(json.dumps({"outcome": "refused", "refusal_reason": "missing_flag", "harness_rc": 84, "stage": "preflight"}))
            return 84
        return paircheck(argv[1], argv[2])
    try:
        flags, json_out, rest = parse_args(argv)
        validate(flags)
    except Refusal as r:
        out = "harness_error" if r.code == 70 else "refused"
        print(json.dumps({"outcome": out, "refusal_reason": r.reason, "harness_rc": r.code, "stage": "preflight"}))
        return r.code
    if flags.get("mode") == "selftest":
        return selftest(json_out)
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
            preflight(flags)
        except Refusal as r:
            out = "harness_error" if r.code == 70 else "refused"
            print(json.dumps({"outcome": out, "refusal_reason": r.reason, "harness_rc": r.code, "stage": "preflight"}))
            return r.code
        print(json.dumps({"outcome": "passed", "stage": "preflight", "mode": flags["mode"]}))
        return 0
    return run_harness(flags, json_out, rest)


if __name__ == "__main__":
    sys.exit(main())
__GATES_PY__
GATES_PY_TMP="$_tmp" GATES_SELF="$GATES_SELF" exec python3 "$_tmp" "$@"
