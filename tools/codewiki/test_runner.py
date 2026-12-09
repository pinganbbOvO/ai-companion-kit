from types import SimpleNamespace
import unittest

from runner import add_reasoning_effort, allow_reasoning_with_tools


class ReasoningEffortTests(unittest.TestCase):
    def test_sets_effort_for_openai_compatible_provider(self):
        build = add_reasoning_effort(lambda _config, _model: {"max_tokens": 8}, "low")

        result = build(SimpleNamespace(provider="openai-compatible"), "gpt-6.2-sol")

        self.assertEqual(
            result,
            {"max_tokens": 8, "openai_reasoning_effort": "low"},
        )

    def test_leaves_other_providers_unchanged(self):
        build = add_reasoning_effort(lambda _config, _model: {"max_tokens": 8}, "low")

        result = build(SimpleNamespace(provider="codex"), "gpt-6.2-sol")

        self.assertEqual(result, {"max_tokens": 8})

    def test_rejects_unsupported_effort(self):
        with self.assertRaises(ValueError):
            add_reasoning_effort(lambda _config, _model: {}, "light")

    def test_proxy_model_profile_allows_reasoning_tool_calls(self):
        class Profile(dict):
            pass

        class Model:
            def __init__(self, **kwargs):
                self.profile = kwargs["profile"]

        ProxyModel = allow_reasoning_with_tools(Model, Profile)

        self.assertFalse(
            ProxyModel().profile["openai_chat_function_tools_require_reasoning_off"],
        )


class IncrementalWorkflowTests(unittest.TestCase):
    def test_two_worktree_edits_roll_the_graph_forward_without_rebuilding(self):
        import json
        from pathlib import Path
        import tempfile

        from incremental import Blocked, analyze, git, run_project
        from codewiki.cli.adapters.doc_generator import CLIDocumentationGenerator
        from codewiki.src.be.updater.graph_diff import diff_graphs
        from codewiki.src.be.updater.graph_store import load_graph
        from codewiki.src.be.updater.options import UpdateOptions

        with tempfile.TemporaryDirectory() as temp:
            base = Path(temp)
            root, cache = base / "input", base / "cache"
            root.mkdir()
            git(root, "init", "-q")
            source = root / "sample.js"
            source.write_text("export function size() { return 1; }\n")
            git(root, "add", "sample.js")
            git(root, "-c", "user.name=Test", "-c", "user.email=test@example.invalid",
                "commit", "-qm", "fixture")
            head = git(root, "rev-parse", "HEAD")
            output = root / "docs/codewiki"
            output.parent.mkdir()
            plan = dict(common=str(root / ".git"), mode="full", recover=None, head=head,
                        files=["sample.js"], lock="fixture", excludes=[],
                        args=["generate", "--output", "ignored"])
            outcomes = []

            def write(path, payload):
                path.write_text(json.dumps(payload), encoding="utf-8")

            def fixture_generator(args):
                repo = Path.cwd()
                self.assertEqual(git(repo, "rev-parse", "HEAD"), head)
                stage = Path(args[args.index("--output") + 1])
                graph = stage / "temp/dependency_graphs/input_dependency_graph.json"
                old = load_graph(str(graph)) if graph.exists() else None
                new = analyze(repo, stage, [])
                metadata = {"generation_info": {"commit_id": head}}
                if old is None:
                    self.assertEqual(plan["mode"], "full")
                    write(stage / "module_tree.json", {})
                    (stage / "overview.md").write_text("fixture baseline\n")
                else:
                    delta = diff_graphs(old, new, UpdateOptions.from_rung("3"))
                    outcome = "no_change" if delta.is_empty else "incremental"
                    outcomes.append(outcome)
                    run = dict(outcome=outcome, run_id=f"fixture-{len(outcomes)}",
                               finished_at="fixture", revision={"new_commit": head}, diff=delta.to_dict(),
                               pages_written=[] if delta.is_empty else ["overview"])
                    write(stage / "update_record.json", run)
                    metadata["last_update"] = run
                    if not delta.is_empty:
                        (stage / "overview.md").write_text((repo / "sample.js").read_text())
                write(stage / "metadata.json", metadata)
                return 0

            run_project(plan, fixture_generator, root, output, cache)
            plan["mode"] = "update"
            base_metadata = (output / "metadata.json").read_bytes()
            for value in (2, 3):
                source.write_text(f"export function size() {{ return {value}; }}\n")
                run_project(plan, fixture_generator, root, output, cache)
                self.assertIn(f"return {value}", (output / "overview.md").read_text())
                self.assertNotEqual((output / "metadata.json").read_bytes(), base_metadata)
            before = {item.name: item.read_bytes() for item in output.iterdir()}
            run_project(plan, fixture_generator, root, output, cache)
            self.assertEqual(outcomes, ["incremental", "incremental", "no_change"])

            def fallback(_args):
                record = SimpleNamespace(outcome="full_fallback", errors=["fixture threshold"],
                                         detector_notes=[])
                CLIDocumentationGenerator._move_docs_aside(SimpleNamespace(_last_update_record=record))

            with self.assertRaisesRegex(Blocked, "full_fallback: fixture threshold"):
                run_project(plan, fallback, root, output, cache)
            self.assertEqual({item.name: item.read_bytes() for item in output.iterdir()}, before)
            self.assertEqual(sorted(p.name for p in output.parent.iterdir()), ["codewiki"])
            for entry in cache.iterdir():
                entry.unlink()
            with self.assertRaisesRegex(Blocked, "missing graph"):
                run_project(plan, fallback, root, output, cache)
            self.assertEqual({item.name: item.read_bytes() for item in output.iterdir()}, before)


if __name__ == "__main__":
    unittest.main()
