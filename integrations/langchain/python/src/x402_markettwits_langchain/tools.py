"""Builds LangChain StructuredTools from the bundled OpenAPI snapshot (one tool per paid GET route)."""
from __future__ import annotations

import json
import re
from pathlib import Path
from typing import Any, Iterable, Mapping

from langchain_core.tools import StructuredTool
from pydantic import Field, create_model

from .client import MarketTwitsClient

COMBO_BRIEFS = ["/crypto/brief", "/stock/brief", "/macro/brief", "/polymarket/brief", "/defi/brief", "/market/brief", "/ru/brief"]
_SNAPSHOT = Path(__file__).with_name("openapi.snapshot.json")


def _snake(s: str) -> str:
    s = re.sub(r"([a-z0-9])([A-Z])", r"\1_\2", s)
    return re.sub(r"^_|_$", "", re.sub(r"[^A-Za-z0-9]+", "_", s).lower())


def bundled_spec() -> dict:
    return json.loads(_SNAPSHOT.read_text(encoding="utf8"))


def _price(op: dict) -> float | None:
    xpi = op.get("x-payment-info") or {}
    amount = (xpi.get("price") or {}).get("amount")
    if amount is None:
        proto = (xpi.get("protocols") or [{}])[0].get("x402", {}).get("amount")
        return None if proto is None else int(proto) / 1e6
    return float(amount)


def list_endpoints(spec: dict | None = None) -> list[dict]:
    """Paid routes with name, price and params; combo briefs first."""
    spec = spec or bundled_spec()
    tools = []
    for path, item in (spec.get("paths") or {}).items():
        op = item.get("get")
        if not op or not op.get("x-payment-info"):
            continue
        price = _price(op)
        params = [p for p in op.get("parameters") or [] if p.get("in", "query") == "query"]
        body = (op.get("description") or "").strip()
        if len(body) > 700:
            body = body[:697].rsplit(" ", 1)[0] + "…"
        desc = (f"{op.get('summary') or path}. {body}\n\nGET {path} — price ${price} USDC per call, paid automatically via x402 on Base "
                "(only successful responses are charged; 400/404/502 are free).")
        tools.append({
            "name": _snake(op.get("operationId") or f"get{path}")[:64], "path": path, "title": op.get("summary") or path,
            "description": desc, "price_usd": price, "combo_brief": path in COMBO_BRIEFS,
            "params": [{"name": p["name"], "required": bool(p.get("required")), "description": p.get("description") or "", "schema": p.get("schema") or {}} for p in params],
        })
    tools.sort(key=lambda t: t["path"])
    rank = {p: i for i, p in enumerate(COMBO_BRIEFS)}
    return sorted(tools, key=lambda t: (rank.get(t["path"], len(COMBO_BRIEFS)), t["path"]))


def catalog_text(items: list[dict]) -> str:
    def line(t: dict) -> str:
        ps = ", ".join(p["name"] + ("*" if p["required"] else "") for p in t["params"])
        return f"- {t['path']} (${t['price_usd']}) {t['title']}" + (f" | params: {ps}" if ps else "")
    combos = [t for t in items if t["combo_brief"]]
    rest = [t for t in items if not t["combo_brief"]]
    return "\n".join(["Combo briefs (one call, several sources):", *map(line, combos), "", "Other paid endpoints:", *map(line, rest)])


def _py_type(schema: dict) -> Any:
    t = schema.get("type")
    if t == "integer":
        return int
    if t == "number":
        return float
    if t == "boolean":
        return bool
    return str


def _args_model(name: str, params: list[dict]):
    fields = {}
    for p in params:
        desc = p["description"]
        if p["schema"].get("default") is not None:
            desc = f"{desc} Default: {p['schema']['default']}.".strip()
        if p["required"]:
            fields[p["name"]] = (_py_type(p["schema"]), Field(..., description=desc))
        else:
            fields[p["name"]] = (_py_type(p["schema"]) | None, Field(None, description=desc))
    return create_model(f"{name}_args", **fields)


def create_markettwits_tools(
    client: MarketTwitsClient | None = None,
    *,
    include: Iterable[str] | None = None,
    include_list_tool: bool = True,
    prefix: str = "markettwits_",
    spec: dict | None = None,
    **client_kwargs: Any,
) -> list[StructuredTool]:
    """LangChain tools: free catalog tool + one tool per paid route (combo briefs first).

    Pays with X402_PRIVATE_KEY unless a MarketTwitsClient is passed. Each paid call costs USDC on Base.
    """
    client = client or MarketTwitsClient(**client_kwargs)
    items = list_endpoints(spec)
    if include:
        inc = list(include)
        items = [t for t in items if any(f in t["path"] for f in inc)]
    out: list[StructuredTool] = []

    if include_list_tool:
        def _list(filter: str | None = None) -> str:  # noqa: A002
            lst = list_endpoints(spec)
            if filter:
                f = filter.lower()
                lst = [t for t in lst if f in f"{t['path']} {t['title']} {t['description']}".lower()]
            return json.dumps({"ok": True, "paid": False, "count": len(lst), "catalog": catalog_text(lst)})

        out.append(StructuredTool.from_function(
            func=_list, name=f"{prefix}list_endpoints",
            description="FREE. Lists the paid x402 MarketTwits endpoints with prices (USDC on Base) and parameters. Combo briefs (/crypto/brief, /stock/brief, /macro/brief, /polymarket/brief, /defi/brief, /ru/brief at $0.008, /market/brief at $0.015) bundle several sources in one call.",
            args_schema=create_model("list_endpoints_args", filter=(str | None, Field(None, description="Optional keyword filter, e.g. 'brief', 'moex', 'news'."))),
        ))

    for t in items:
        def make(path: str):
            def run(**kwargs: Any) -> str:
                return json.dumps(client.call(path, kwargs))
            return run

        out.append(StructuredTool.from_function(
            func=make(t["path"]), name=f"{prefix}{t['name']}",
            description=("COMBO BRIEF. " if t["combo_brief"] else "") + t["description"],
            args_schema=_args_model(t["name"], t["params"]),
        ))
    return out
