"""Run CodeWiki with this project's OpenAI-compatible model settings."""

from __future__ import annotations

import os
import sys
from collections.abc import Callable
from typing import Any


ALLOWED_REASONING_EFFORTS = {"none", "minimal", "low", "medium", "high", "xhigh", "max"}


def add_reasoning_effort(
    build_settings: Callable[[Any, str], dict[str, Any]],
    effort: str,
) -> Callable[[Any, str], dict[str, Any]]:
    if effort not in ALLOWED_REASONING_EFFORTS:
        raise ValueError(f"Unsupported reasoning effort: {effort}")

    def build_with_effort(config: Any, model_name: str) -> dict[str, Any]:
        settings = dict(build_settings(config, model_name))
        if getattr(config, "provider", None) == "openai-compatible":
            settings["openai_reasoning_effort"] = effort
        return settings

    return build_with_effort


def allow_reasoning_with_tools(model_class: type, profile_class: type) -> type:
    """Do not apply OpenAI-hosted model restrictions to an OpenAI-compatible proxy."""

    class ProxyModel(model_class):
        def __init__(self, *args: Any, **kwargs: Any) -> None:
            kwargs["profile"] = profile_class(
                openai_chat_function_tools_require_reasoning_off=False,
            )
            super().__init__(*args, **kwargs)

    return ProxyModel


def run_cli(arguments: list[str]) -> int:
    if arguments and arguments[0] == "generate":
        from codewiki.src.be import llm_services

        effort = os.environ.get("CODEWIKI_REASONING_EFFORT", "low")
        llm_services._build_model_settings = add_reasoning_effort(
            llm_services._build_model_settings,
            effort,
        )
        from pydantic_ai.profiles.openai import OpenAIModelProfile

        llm_services.CachingOpenAIModel = allow_reasoning_with_tools(
            llm_services.CachingOpenAIModel,
            OpenAIModelProfile,
        )

    from codewiki.cli.main import cli

    return cli.main(args=arguments, prog_name="codewiki", standalone_mode=False) or 0


def main() -> None:
    arguments = sys.argv[1:]
    if len(arguments) == 2 and arguments[0] == "project-generate":
        from incremental import main as generate

        sys.exit(generate(arguments[1], run_cli))
    sys.exit(run_cli(arguments))


if __name__ == "__main__":
    main()
