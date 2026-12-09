"""Run CodeWiki in a native checkout and promote only a complete result."""

from __future__ import annotations

from contextlib import contextmanager
import fcntl
import hashlib
import json
import os
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile
from unittest.mock import patch


class Blocked(RuntimeError):
    pass


def git(repo, *args):
    return subprocess.check_output(["git", *args], cwd=repo, text=True).strip()


def read_json(path):
    return json.loads(path.read_text(encoding="utf-8"))


def baseline_key(output, schema):
    parts = [read_json(output / name) for name in ("metadata.json", "module_tree.json")]
    metadata, tree = parts
    pages = sorted(page for page in output.rglob("*.md")
                   if "temp" not in page.relative_to(output).parts)
    if (not isinstance(metadata, dict) or not metadata.get("generation_info")
            or metadata.get("usage", {}).get("incomplete") or not isinstance(tree, dict) or not pages):
        raise Blocked("incomplete metadata, module tree or Markdown")
    fingerprint = hashlib.sha256(json.dumps([schema, *parts], sort_keys=True).encode())
    for page in pages:
        relative = page.relative_to(output)
        fingerprint.update(relative.as_posix().encode() + b"\0")
        fingerprint.update(hashlib.sha256(page.read_bytes().replace(b"\r\n", b"\n")).digest())
    return fingerprint.hexdigest()


def stop_full_fallback(generator):
    """Hook the pinned adapter before it moves pages or starts whole-repo clustering."""
    record = generator._last_update_record
    detail = "; ".join(record.errors + record.detector_notes)
    raise Blocked(f"{record.outcome}: {detail or 'incremental thresholds exceeded'}")


def verify_record(output, previous_run, head):
    record = read_json(output / "update_record.json")
    metadata = read_json(output / "metadata.json")
    summary = metadata.get("last_update", {})
    outcome = record.get("outcome")
    if (outcome not in {"incremental", "no_change"} or not record.get("finished_at")
            or not record.get("run_id") or record["run_id"] == previous_run
            or record["run_id"] != summary.get("run_id") or outcome != summary.get("outcome")
            or record.get("revision", {}).get("new_commit") != head):
        raise Blocked("no fresh, verifiable incremental result")
    count = sum(record.get("diff", {}).get("counts", {}).values())
    pages = len(record.get("pages_written", [])) + len(record.get("pages_removed", []))
    if (outcome == "incremental") != (count > 0):
        raise Blocked(f"inconsistent update result: {outcome}, {count} component changes")
    return outcome, count, pages


def clone(common, destination, commit, *, checkout):
    # --shared stores only an alternate object path; neither source refs nor index are written.
    git(destination.parent, "clone", "-q", "--shared", "--no-checkout", "--", str(common), str(destination))
    git(destination, "config", "core.autocrlf", "false")
    if checkout:
        git(destination, "checkout", "-q", "--detach", commit)
    else:
        git(destination, "update-ref", "--no-deref", "HEAD", commit)
        git(destination, "reset", "-q", "--mixed", commit)


def copy_sources(root, destination, files):
    fingerprint = hashlib.sha256()
    for name in sorted(files):
        relative = Path(name)
        if (relative.is_absolute() or ".." in relative.parts
                or name.startswith(("docs/codewiki/", "docs/codewiki.prev-", "docs/.codewiki-publish-"))):
            continue
        source = root / relative
        if not source.is_file() or not source.resolve().is_relative_to(root):
            continue
        target = destination / relative
        target.parent.mkdir(parents=True, exist_ok=True)
        contents = source.read_bytes()
        if b"\0" not in contents and target.suffix.lower() not in {".cmd", ".bat"}:
            contents = contents.replace(b"\r\n", b"\n")
        target.write_bytes(contents)
        fingerprint.update(name.encode() + b"\0" + hashlib.sha256(contents).digest())
    return fingerprint.hexdigest()


def analyze(repo, output, excludes):
    # These are the graph settings of the pinned project invocation (no provider is read).
    from codewiki.src.be.dependency_analyzer.dependency_graphs_builder import DependencyGraphBuilder
    from codewiki.src.config import Config

    config = Config.from_cli(str(repo), str(output), "", "", "", "",
                             agent_instructions={"exclude_patterns": excludes})
    return DependencyGraphBuilder(config).build_dependency_graph()[0]


def seed_graph(graph, cache_path, head):
    cache_path.parent.mkdir(parents=True, exist_ok=True)
    with tempfile.NamedTemporaryFile(dir=cache_path.parent, delete=False) as pending:
        temporary = Path(pending.name)
    try:
        temporary.write_text(json.dumps({"head": head, "graph": read_json(graph)},
                                        ensure_ascii=False), encoding="utf-8")
        temporary.replace(cache_path)
    finally:
        temporary.unlink(missing_ok=True)


@contextmanager
def output_lock(output, cache):
    lock_dir = cache.parent / "locks"
    lock_dir.mkdir(parents=True, exist_ok=True)
    name = hashlib.sha256(os.fsencode(output)).hexdigest()
    with (lock_dir / name).open("a") as lock:
        try:
            fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError:
            raise Blocked("another CodeWiki run owns this output") from None
        yield


def publish(stage, output, expected, schema):
    # Put the replacement on the same volume before renaming. Restore the old tree on error.
    with tempfile.TemporaryDirectory(prefix=".codewiki-publish-", dir=output.parent) as temp:
        ready = Path(temp) / "ready"
        old = output.parent / (Path(temp).name + "-previous")
        shutil.copytree(stage, ready, ignore=shutil.ignore_patterns("temp"))
        actual = baseline_key(output, schema) if output.exists() and any(output.iterdir()) else None
        if actual != expected:
            raise Blocked("documentation baseline changed during generation; retry from the new state")
        had_output = output.exists()
        if had_output:
            output.rename(old)
        try:
            ready.rename(output)
        except BaseException:
            if had_output:
                old.rename(output)
            raise
        if had_output:
            shutil.rmtree(old, ignore_errors=True)


def generate_project(plan, run_cli):
    root = Path(plan["root"]).resolve()
    output = root / "docs/codewiki"
    cache = Path.home() / ".cache/ai-companion-kit/codewiki/graphs"
    with output_lock(output, cache):
        run_project(plan, run_cli, root, output, cache)


def run_project(plan, run_cli, root, output, cache):
    from codewiki.cli.adapters.doc_generator import CLIDocumentationGenerator
    from codewiki.src.be.updater import tree
    from codewiki.src.be.updater.graph_diff import diff_graphs
    from codewiki.src.be.updater.graph_store import graph_file_path, load_graph
    from codewiki.src.be.updater.options import UpdateOptions

    common = Path(plan["common"]).resolve()
    schema = [plan["lock"], plan["excludes"], 2]
    mode, recover = plan["mode"], plan["recover"]
    key = baseline_key(output, schema) if output.exists() and any(output.iterdir()) else None
    if mode == "full" and (key or recover):
        raise Blocked("--full is only for an absent or empty output; preserve existing pages first")
    if mode != "full" and not key:
        raise Blocked("no complete baseline; use --full explicitly for the first build")
    if key and not recover and not (cache / f"{key}.json").is_file():
        raise Blocked("missing graph for these pages; use --plan --recover-base <verified-source-SHA>")

    with tempfile.TemporaryDirectory(prefix="codewiki-") as temp:
        temp = Path(temp)
        repo, stage = temp / "checkout" / root.name, temp / "generated"
        repo.parent.mkdir()
        clone(common, repo, plan["head"], checkout=False)
        snapshot = copy_sources(root, repo, plan["files"])
        graph_dir = stage / "temp/dependency_graphs"
        current_graph = Path(graph_file_path(str(graph_dir), str(repo)))
        previous_run = None
        if key:
            shutil.copytree(output, stage, ignore=shutil.ignore_patterns("temp"))
            previous_run = read_json(stage / "metadata.json").get("last_update", {}).get("run_id")
            graph_dir.mkdir(parents=True)
            cache_path = cache / f"{key}.json"
            if recover:
                baseline_repo, recovery = temp / "baseline" / root.name, temp / "recovery"
                baseline_repo.parent.mkdir()
                clone(common, baseline_repo, recover, checkout=True)
                old = analyze(baseline_repo, recovery, plan["excludes"])
                missing = tree.tracked_ids(read_json(stage / "module_tree.json")) - old.keys()
                if missing:
                    raise Blocked(f"recovery SHA is missing components owned by the published module tree: {sorted(missing)[:10]}")
                recovered = Path(graph_file_path(str(recovery / "temp/dependency_graphs"), str(baseline_repo)))
                seed_graph(recovered, cache_path, recover)
                print(f"CodeWiki graph recovered offline: {recover} ({len(old)} components)", flush=True)
            cached = read_json(cache_path)
            current_graph.write_text(json.dumps(cached["graph"], ensure_ascii=False), encoding="utf-8")
            old = load_graph(str(current_graph))
            if not old:
                raise Blocked("cached graph is empty; recover it from a verified source SHA")

        if mode == "plan":
            new = analyze(repo, stage, plan["excludes"])
            delta = diff_graphs(old, new, UpdateOptions.from_rung("3"))
            paths = sorted({(new.get(cid) or old[cid]).relative_path for cid in delta.changed_ids})
            print(json.dumps({"outcome": "no_change" if delta.is_empty else "changes_detected",
                              "counts": delta.counts(), "paths": paths}, ensure_ascii=False))
            return

        args = plan["args"].copy()
        args[args.index("--output") + 1] = str(stage)
        if key:
            args.extend(["--compare-to", cached["head"]])
        before = Path.cwd()
        try:
            os.chdir(repo)
            with patch.object(CLIDocumentationGenerator, "_move_docs_aside", stop_full_fallback):
                code = run_cli(args)
        finally:
            os.chdir(before)
        if code:
            raise Blocked(f"generator exited with {code}; previous pages and graph retained")
        result = verify_record(stage, previous_run, plan["head"]) if key else ("full", 0, 0)
        if not current_graph.is_file():
            raise Blocked("generator did not save a graph for the resulting baseline")
        if result[0] != "no_change":
            metadata_path = stage / "metadata.json"
            metadata = read_json(metadata_path)
            metadata["project_snapshot"] = {"head": plan["head"], "sha256": snapshot}
            metadata_path.write_text(json.dumps(metadata, indent=2, ensure_ascii=False) + "\n", encoding="utf-8")
            new_key = baseline_key(stage, schema)
            seed_graph(current_graph, cache / f"{new_key}.json", plan["head"])
            publish(stage, output, key, schema)
        print(f"CodeWiki outcome={result[0]} components={result[1]} pages={result[2]}", flush=True)


def main(plan_path, run_cli):
    try:
        generate_project(read_json(Path(plan_path)), run_cli)
    except (Blocked, OSError, ValueError, KeyError, subprocess.CalledProcessError) as error:
        print(f"CodeWiki blocked: {error}", file=sys.stderr)
        return 1
    return 0
