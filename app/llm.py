"""Thin wrapper around the OpenAI client (easy to swap or mock in tests)."""
import json
from functools import lru_cache

from openai import OpenAI

from . import config


@lru_cache(maxsize=1)
def client() -> OpenAI:
    if not config.OPENAI_API_KEY:
        raise RuntimeError("OPENAI_API_KEY is not set (see .env.example).")
    return OpenAI(api_key=config.OPENAI_API_KEY)


def chat(messages: list[dict], tools: list[dict] | None = None):
    kwargs = {"model": config.OPENAI_MODEL, "messages": messages}
    if tools:
        kwargs["tools"] = tools
        kwargs["tool_choice"] = "auto"
    return client().chat.completions.create(**kwargs).choices[0].message


def complete_json(system: str, user: str) -> dict:
    resp = client().chat.completions.create(
        model=config.OPENAI_MODEL,
        messages=[{"role": "system", "content": system}, {"role": "user", "content": user}],
        response_format={"type": "json_object"},
    )
    try:
        return json.loads(resp.choices[0].message.content or "{}")
    except json.JSONDecodeError:
        return {}


def complete_text(system: str, user: str) -> str:
    resp = client().chat.completions.create(
        model=config.OPENAI_MODEL,
        messages=[{"role": "system", "content": system}, {"role": "user", "content": user}],
    )
    return resp.choices[0].message.content or ""
