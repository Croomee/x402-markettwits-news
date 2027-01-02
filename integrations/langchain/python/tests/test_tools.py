"""Tests against a mocked API (real 402 challenge captured from prod). Payments are signed locally with a
throwaway key and never sent anywhere; no USDC is spent."""
import base64
import json
from pathlib import Path

import httpx
import pytest
from eth_account import Account

from x402_markettwits_langchain.tools import bundled_spec
from x402_markettwits_langchain import MarketTwitsClient, create_markettwits_tools, list_endpoints

CHALLENGE = json.loads((Path(__file__).parent / "fixtures" / "challenge-ru-fx.json").read_text())
TX = "0x" + "12" * 32
ACCT = Account.create()
KEY = ACCT.key.hex()


def b64(obj):
    return base64.b64encode(json.dumps(obj).encode()).decode()


def mock_transport(amount="8000", seen=None, paid_status=200):
    seen = seen if seen is not None else []

    def handler(request: httpx.Request) -> httpx.Response:
        sig = request.headers.get("payment-signature")
        seen.append({"path": request.url.path, "query": request.url.query.decode(), "paid": bool(sig)})
        if not sig:
            ch = json.loads(json.dumps(CHALLENGE))
            ch["resource"]["url"] = str(request.url)
            ch["accepts"][0]["amount"] = amount
            return httpx.Response(402, json={}, headers={"payment-required": b64(ch)})
        if paid_status != 200:
            return httpx.Response(paid_status, json={"error": "upstream failed"})
        payload = json.loads(base64.b64decode(sig))
        payer = payload["payload"]["authorization"]["from"]
        settle = {"success": True, "transaction": TX, "network": "eip155:8453", "payer": payer}
        return httpx.Response(200, json={"symbol": request.url.params.get("symbol"), "path": request.url.path}, headers={"payment-response": b64(settle)})

    return httpx.MockTransport(handler), seen


def tools_with(**kw):
    transport, seen = mock_transport(**{k: v for k, v in kw.items() if k in ("amount", "paid_status")})
    client = MarketTwitsClient(transport=transport, env=kw.get("env", {}), private_key=kw.get("private_key"))
    return {t.name: t for t in create_markettwits_tools(client)}, seen


def test_tool_list_combo_first():
    eps = list_endpoints()
    assert len(eps) == len([1 for p in bundled_spec()["paths"].values() if p.get("get", {}).get("x-payment-info")])
    assert [e["path"] for e in eps[:7]] == ["/crypto/brief", "/stock/brief", "/macro/brief", "/polymarket/brief", "/defi/brief", "/market/brief", "/ru/brief"]
    tools, _ = tools_with(env={})
    assert len(tools) == len(eps) + 1


def test_402_pay_200():
    tools, seen = tools_with(private_key=KEY, env={})
    out = json.loads(tools["markettwits_get_crypto_brief"].invoke({"symbol": "BTC"}))
    assert out["ok"] is True, out
    assert out["data"]["symbol"] == "BTC"
    assert out["payment"]["transaction"] == TX
    assert out["payment"]["payer"].lower() == ACCT.address.lower()
    assert out["payment"]["price_usd"] == 0.008
    assert [c["paid"] for c in seen] == [False, True]


def test_no_key_reports_payment_required():
    tools, seen = tools_with(env={})
    out = json.loads(tools["markettwits_get_defi_brief"].invoke({}))
    assert out["error"] == "payment_required"
    assert len(seen) == 1


def test_price_above_cap_not_paid():
    tools, seen = tools_with(private_key=KEY, env={}, amount="100001")
    out = json.loads(tools["markettwits_get_stock_brief"].invoke({"symbol": "AAPL"}))
    assert out["error"] == "price_above_cap"
    assert len(seen) == 1


def test_upstream_error_not_charged():
    tools, _ = tools_with(private_key=KEY, env={}, paid_status=502)
    out = json.loads(tools["markettwits_get_macro_brief"].invoke({}))
    assert out["error"] == "upstream_unavailable"


def test_list_tool_is_free():
    tools, seen = tools_with(env={})
    out = json.loads(tools["markettwits_list_endpoints"].invoke({"filter": "brief"}))
    assert out["paid"] is False and out["catalog"].startswith("Combo briefs")
    assert seen == []


@pytest.mark.parametrize("amount,env,ok", [
    ("50000", {}, True),
    ("100000", {}, True),
    ("100001", {}, False),
    ("15000", {"X402_MAX_PAYMENT_USD": "0.02"}, True),
    ("50000", {"X402_MAX_PAYMENT_USD": "0.02"}, False),
])
def test_default_cap_allows_premium_and_env_overrides(amount, env, ok):
    assert MarketTwitsClient(env={}).max_usd == 0.10
    tools, seen = tools_with(private_key=KEY, env=env, amount=amount)
    out = json.loads(tools["markettwits_get_stock_brief"].invoke({"symbol": "AAPL"}))
    if ok:
        assert out["ok"] is True, out
        assert len(seen) == 2
    else:
        assert out["error"] == "price_above_cap"
        assert len(seen) == 1


def test_bundled_premium_routes():
    eps = {e["path"]: e for e in list_endpoints()}
    assert len(eps) == 59
    for p in ["/premium/token-report", "/premium/company-report", "/premium/news-signals", "/premium/macro-weekly", "/premium/russia-report"]:
        assert p in eps
