"""Minimal x402 v2 client flow (same as the JS MCP package):
1) plain GET; anything but 402 is returned as is (400/404/502 are never charged by the server)
2) 402 -> decode PAYMENT-REQUIRED, pick exact/USDC on the configured network, enforce the per-call USD cap
3) sign an EIP-3009 authorization locally, retry with PAYMENT-SIGNATURE, decode PAYMENT-RESPONSE
The private key never leaves this process and is never logged.
"""
from __future__ import annotations

import json
import os
import re
from typing import Any, Callable, Mapping
from urllib.parse import urlencode

import httpx

DEFAULT_BASE_URL = "https://x402-markettwits-news.onrender.com"
DEFAULT_NETWORK = "eip155:8453"
DEFAULT_MAX_USD = 0.02
USDC = {
    "eip155:8453": "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913",
    "eip155:84532": "0x036CbD53842c5426634e7929541eC2318f3dCF7e",
}


class X402Error(Exception):
    def __init__(self, code: str, message: str, price: dict | None = None):
        super().__init__(message)
        self.code = code
        self.price = price


def read_private_key(env: Mapping[str, str]) -> tuple[str | None, str | None]:
    raw = env.get("X402_PRIVATE_KEY")
    if not raw and env.get("X402_PRIVATE_KEY_FILE"):
        try:
            with open(env["X402_PRIVATE_KEY_FILE"], encoding="utf8") as f:
                raw = f.read()
        except OSError as e:
            return None, f"cannot read X402_PRIVATE_KEY_FILE ({e.__class__.__name__})"
    raw = (raw or "").strip()
    if not raw:
        return None, None
    hexpart = raw[2:] if raw.lower().startswith("0x") else raw
    if not re.fullmatch(r"[0-9a-fA-F]{64}", hexpart):
        return None, "X402_PRIVATE_KEY is not a 32-byte hex private key (0x + 64 hex chars)"
    return "0x" + hexpart.lower(), None


def _body(resp: httpx.Response) -> Any:
    text = resp.text
    try:
        return json.loads(text) if text else None
    except ValueError:
        return text[:2000]


class MarketTwitsClient:
    """Synchronous paying client. `transport` lets tests inject httpx.MockTransport."""

    def __init__(
        self,
        private_key: str | None = None,
        base_url: str | None = None,
        max_usd: float | None = None,
        network: str | None = None,
        timeout: float | None = None,
        transport: httpx.BaseTransport | None = None,
        env: Mapping[str, str] | None = None,
    ):
        env = os.environ if env is None else env
        self.base_url = (base_url or env.get("X402_BASE_URL") or DEFAULT_BASE_URL).rstrip("/")
        self.network = network or env.get("X402_NETWORK") or DEFAULT_NETWORK
        cap = max_usd if max_usd is not None else env.get("X402_MAX_PAYMENT_USD")
        self.max_usd = DEFAULT_MAX_USD if cap in (None, "") else float(cap)
        self.timeout = timeout or float(env.get("X402_TIMEOUT_MS") or 60000) / 1000
        key, problem = (private_key, None) if private_key else read_private_key(env)
        self.problems = [problem] if problem else []
        if self.network not in USDC:
            self.problems.append(f"X402_NETWORK {self.network} is not supported (use eip155:8453 or eip155:84532)")
        self._account = None
        self._http_client = None
        if key:
            from eth_account import Account
            from x402 import x402ClientSync
            from x402.http import x402HTTPClientSync
            from x402.mechanisms.evm.exact import register_exact_evm_client
            from x402.mechanisms.evm.signers import EthAccountSigner

            self._account = Account.from_key(key)
            c = x402ClientSync()
            register_exact_evm_client(c, EthAccountSigner(self._account), networks=self.network)
            self._http_client = x402HTTPClientSync(c)
        else:
            from x402 import x402ClientSync
            from x402.http import x402HTTPClientSync

            self._http_client = x402HTTPClientSync(x402ClientSync())
        self._client = httpx.Client(timeout=self.timeout, transport=transport, headers={"accept": "application/json", "user-agent": "x402-markettwits-langchain-py/0.1"})

    @property
    def address(self) -> str | None:
        return self._account.address if self._account else None

    def build_url(self, path: str, args: Mapping[str, Any] | None = None) -> str:
        q = {k: v for k, v in (args or {}).items() if v is not None and v != ""}
        return self.base_url + path + ("?" + urlencode({k: str(v).lower() if isinstance(v, bool) else v for k, v in q.items()}) if q else "")

    def _get(self, url: str, headers: dict | None = None) -> httpx.Response:
        try:
            return self._client.get(url, headers=headers or {})
        except httpx.HTTPError as e:
            raise X402Error("network_error", f"request failed: {e.__class__.__name__}: {e}") from e

    def request(self, url: str) -> dict:
        if self.problems:
            raise X402Error("config_error", "; ".join(self.problems))
        first = self._get(url)
        if first.status_code != 402:
            return {"status": first.status_code, "body": _body(first), "payment": None}
        body = _body(first)
        try:
            pr = self._http_client.get_payment_required_response(lambda n: first.headers.get(n), body)
        except Exception as e:  # noqa: BLE001
            raise X402Error("bad_payment_challenge", f"402 without a valid PAYMENT-REQUIRED challenge: {e}") from e
        accepts = list(getattr(pr, "accepts", None) or [])
        usdc = USDC[self.network].lower()
        req = next((a for a in accepts if a.scheme == "exact" and a.network == self.network and str(a.asset).lower() == usdc), None)
        if req is None:
            raise X402Error("unsupported_payment", f"no exact USDC option on {self.network}")
        price_usd = int(req.amount) / 1e6
        price = {"price_usd": price_usd, "amount": req.amount, "asset": req.asset, "network": self.network, "pay_to": req.pay_to}
        if price_usd > self.max_usd:
            raise X402Error("price_above_cap", f"price ${price_usd} is above X402_MAX_PAYMENT_USD=${self.max_usd}; not paid", price)
        if self._account is None:
            raise X402Error("payment_required", f"this endpoint costs ${price_usd} USDC on {self.network}; set X402_PRIVATE_KEY (a Base wallet holding USDC) to pay automatically", price)
        try:
            chosen = pr.model_copy(update={"accepts": [req]})
            payload = self._http_client.create_payment_payload(chosen)
            headers = self._http_client.encode_payment_signature_header(payload)
        except Exception as e:  # noqa: BLE001
            raise X402Error("payment_rejected", f"could not create the payment: {e}", price) from e
        paid = self._get(url, headers)
        pbody = _body(paid)
        if paid.status_code == 402:
            reason = (pbody.get("error") if isinstance(pbody, dict) else None)
            raise X402Error("payment_rejected", f"payment was not accepted{': ' + str(reason) if reason else ''} (check the wallet's USDC balance on Base)", price)
        settle = None
        if paid.headers.get("payment-response"):
            try:
                settle = self._http_client.get_payment_settle_response(lambda n: paid.headers.get(n))
            except Exception:  # noqa: BLE001
                settle = None
        payment = {
            **price,
            "payer": self._account.address,
            "charged": paid.status_code < 400 and bool(getattr(settle, "success", False)),
            "transaction": getattr(settle, "transaction", None) or None,
            "settled": bool(getattr(settle, "success", False)) if settle is not None else False,
        }
        return {"status": paid.status_code, "body": pbody, "payment": payment}

    def call(self, path: str, args: Mapping[str, Any] | None = None) -> dict:
        """Returns the same JSON envelope as the JS integrations / MCP tools."""
        try:
            r = self.request(self.build_url(path, args))
        except X402Error as e:
            out = {"ok": False, "endpoint": path, "error": e.code, "message": str(e)}
            if e.price:
                out["price"] = e.price
            return out
        if r["status"] == 200:
            return {"ok": True, "endpoint": path, "data": r["body"], "payment": r["payment"]}
        mapping = {400: "invalid_params", 404: "not_found", 502: "upstream_unavailable", 503: "service_unavailable", 429: "rate_limited"}
        detail = r["body"] if isinstance(r["body"], dict) else {"message": r["body"]}
        return {"ok": False, "endpoint": path, "status": r["status"], "error": mapping.get(r["status"], f"http_{r['status']}"), "detail": detail,
                "note": "No payment was settled (the server only charges successful responses).", "payment": r["payment"]}
