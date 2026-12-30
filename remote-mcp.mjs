// Remote MCP endpoint (Streamable HTTP transport, JSON responses): POST /mcp speaks JSON-RPC 2.0.
// Tools are derived from the server's own /openapi.json with the same naming/description logic as the stdio package
// (mcp/src/tools.mjs). tools/call forwards to the matching paid GET route on this server, passing through the
// client's PAYMENT-SIGNATURE / X-PAYMENT header, so a paid MCP call is a normal x402-paid HTTP call.
// Copied from mcp/src/tools.mjs (not imported: mcp/ dependencies are not installed by the Render root build).
export const snakeCase = (s) => s.replace(/([a-z0-9])([A-Z])/g, "$1_$2").replace(/[^A-Za-z0-9]+/g, "_").toLowerCase().replace(/^_|_$/g, "");
export function priceOf(op) {
  const xpi = op["x-payment-info"];
  const amount = xpi?.price?.amount ?? (xpi?.protocols?.[0]?.x402?.amount ? Number(xpi.protocols[0].x402.amount) / 1e6 : null);
  return amount === null ? null : Number(amount);
}

export const MCP_SERVER_INFO = { name: "x402-markettwits-mcp", version: "0.3.0" };
export const SUPPORTED_PROTOCOL_VERSIONS = ["2025-11-25", "2025-06-18", "2025-03-26", "2024-11-05"];
export const DEFAULT_PROTOCOL_VERSION = "2025-03-26";
const NPX = "npx -y x402-markettwits-mcp";

export const MCP_INSTRUCTIONS =
  "Pay-per-call market intelligence tools for AI agents. Unique data: real-time English translations of MarketTwits Russian-language market news, " +
  "Russian market feeds (Bank of Russia CBR, MOEX, Rosstat), public Telegram market channel search, and premium research reports " +
  "(/premium/token-report, /premium/company-report, /premium/news-signals, /premium/macro-weekly, /premium/russia-report), plus crypto, stocks, SEC filings, prediction markets and web extraction. Each tools/call is paid per call in USDC on Base via x402: " +
  "send the signed payment in the PAYMENT-SIGNATURE HTTP header of the POST /mcp request. Without payment the tool result is " +
  "an error (isError: true) containing the x402 paymentRequired challenge with price and payTo. The stdio client " + NPX + " pays automatically.";

function jsonSchemaFor(param) {
  const s = { ...(param.schema || {}) };
  const desc = [param.description, s.default !== undefined ? `Default: ${s.default}.` : ""].filter(Boolean).join(" ");
  if (desc) s.description = desc;
  return s;
}

/** Same tool set, names and descriptions as mcp/src/tools.mjs specToTools, with JSON Schema inputSchema. */
export function specToRemoteTools(spec) {
  const tools = [];
  for (const [path, item] of Object.entries(spec.paths || {})) {
    const op = item.get;
    // Paid operations carry x-payment-info; an unpaid DEV_MODE server omits it, so fall back to operations documenting a 402.
    if (!op?.["x-payment-info"] && !(op?.operationId && Object.keys(op.responses || {}).includes("402"))) continue;
    const price = priceOf(op);
    const name = snakeCase(op.operationId || `get${path}`).slice(0, 64);
    const params = (op.parameters || []).filter((p) => p.in === undefined || p.in === "query");
    const properties = Object.fromEntries(params.map((p) => [p.name, jsonSchemaFor(p)]));
    const required = params.filter((p) => p.required).map((p) => p.name);
    let body = (op.description || "").trim();
    if (body.length > 700) body = body.slice(0, 697).replace(/\s+\S*$/, "") + "…";
    const description = `${op.summary || path}. ${body}\n\nGET ${path} — price ${price === null ? "a small amount of" : "$" + price} USDC per call, paid via x402 on Base ` +
      `(attach the PAYMENT-SIGNATURE header to the POST /mcp request, or use ${NPX} which pays automatically; ` +
      `only successful responses are charged; 400/404/502 are free).`;
    tools.push({ name, path, price_usd: price, params: params.map((p) => p.name),
      tool: { name, title: op.summary || name, description,
        inputSchema: { type: "object", properties, ...(required.length ? { required } : {}) },
        annotations: { title: op.summary || name, readOnlyHint: true, destructiveHint: false, idempotentHint: false, openWorldHint: true } } });
  }
  const seen = new Set();
  for (const t of tools) { while (seen.has(t.name)) t.name = `${t.name}_`; t.tool.name = t.name; seen.add(t.name); }
  return tools.sort((a, b) => a.path.localeCompare(b.path));
}

const rpcError = (id, code, message, data) => ({ jsonrpc: "2.0", id: id ?? null, error: { code, message, ...(data !== undefined ? { data } : {}) } });
const rpcResult = (id, result) => ({ jsonrpc: "2.0", id, result });
const textResult = (obj, isError = false) => ({ content: [{ type: "text", text: JSON.stringify(obj, null, 2) }], ...(isError ? { isError: true } : {}) });

function decodeChallenge(res, body) {
  const h = res.headers.get("payment-required");
  if (h) { try { return JSON.parse(Buffer.from(h, "base64").toString("utf8")); } catch { /* fall through */ } }
  return body && typeof body === "object" ? body : null;
}

/**
 * handleRpc(message, ctx) -> { status, body } ; body null means "no body" (202 for notifications).
 * ctx: { getSpec(): Promise<spec>, localBase: string, paymentHeaders: {name: value}, publicUrl: string, fetchImpl }
 */
export async function handleRpc(msg, ctx) {
  if (!msg || typeof msg !== "object" || Array.isArray(msg) || msg.jsonrpc !== "2.0" || typeof msg.method !== "string") {
    return { status: 400, body: rpcError(msg && !Array.isArray(msg) ? msg.id : null, -32600, "Invalid Request: expected a JSON-RPC 2.0 object") };
  }
  const isNotification = msg.id === undefined || msg.id === null;
  const id = msg.id;
  if (msg.method.startsWith("notifications/") || (isNotification && msg.method !== "initialize")) {
    return { status: 202, body: null };
  }
  switch (msg.method) {
    case "initialize": {
      const want = msg.params?.protocolVersion;
      const protocolVersion = SUPPORTED_PROTOCOL_VERSIONS.includes(want) ? want : DEFAULT_PROTOCOL_VERSION;
      return { status: 200, body: rpcResult(id, { protocolVersion, capabilities: { tools: { listChanged: false } },
        serverInfo: MCP_SERVER_INFO, instructions: MCP_INSTRUCTIONS }) };
    }
    case "ping":
      return { status: 200, body: rpcResult(id, {}) };
    case "tools/list": {
      const tools = specToRemoteTools(await ctx.getSpec());
      return { status: 200, body: rpcResult(id, { tools: tools.map((t) => t.tool) }) };
    }
    case "tools/call":
      return callTool(id, msg.params || {}, ctx);
    default:
      return { status: 200, body: rpcError(id, -32601, `Method not found: ${msg.method}`) };
  }
}

async function callTool(id, params, ctx) {
  const tools = specToRemoteTools(await ctx.getSpec());
  const t = tools.find((x) => x.name === params.name);
  if (!t) return { status: 200, body: rpcError(id, -32602, `Unknown tool: ${params.name}`, { available: tools.map((x) => x.name) }) };
  const args = params.arguments && typeof params.arguments === "object" ? params.arguments : {};
  const u = new URL(ctx.localBase + t.path);
  for (const [k, v] of Object.entries(args)) {
    if (v === undefined || v === null || v === "") continue;
    if (typeof v === "object") return { status: 200, body: rpcResult(id, textResult({ error: "invalid_arguments", detail: `argument ${k} must be a string, number or boolean` }, true)) };
    u.searchParams.set(k, String(v));
  }
  const headers = { accept: "application/json", "user-agent": "x402-markettwits-remote-mcp" };
  for (const [k, v] of Object.entries(ctx.paymentHeaders || {})) if (v) headers[k] = v;
  let res, text;
  try {
    res = await (ctx.fetchImpl || fetch)(u, { headers, signal: AbortSignal.timeout(85000) });
    text = await res.text();
  } catch (e) {
    return { status: 200, body: rpcResult(id, textResult({ error: "upstream_unavailable", endpoint: t.path, detail: String(e?.message || e) }, true)) };
  }
  let data; try { data = JSON.parse(text); } catch { data = { raw: text.slice(0, 2000) }; }
  const responseHeaders = {};
  const pr = res.headers.get("payment-response") || res.headers.get("x-payment-response");
  if (pr) responseHeaders["payment-response"] = pr;

  if (res.status === 200) {
    const payment = pr ? (() => { try { return JSON.parse(Buffer.from(pr, "base64").toString("utf8")); } catch { return undefined; } })() : undefined;
    const result = { content: [{ type: "text", text: JSON.stringify(data) }], structuredContent: data && typeof data === "object" && !Array.isArray(data) ? data : undefined };
    if (result.structuredContent === undefined) delete result.structuredContent;
    if (payment) result._meta = { "x402/payment-response": payment };
    return { status: 200, body: rpcResult(id, result), headers: responseHeaders };
  }
  if (res.status === 402) {
    const challenge = decodeChallenge(res, data);
    // The forwarded call went to 127.0.0.1; show clients the public resource URL instead.
    if (challenge?.resource?.url) {
      try { const ru = new URL(challenge.resource.url); challenge.resource.url = ctx.publicUrl + ru.pathname + ru.search; } catch { /* keep */ }
    }
    const acc = challenge?.accepts?.[0] || {};
    const price = acc.amount !== undefined ? Number(acc.amount) / 1e6 : t.price_usd;
    const hadPayment = Object.values(ctx.paymentHeaders || {}).some(Boolean);
    const info = {
      error: "payment_required",
      endpoint: t.path,
      tool: t.name,
      price_usd: price,
      payTo: acc.payTo || null,
      network: acc.network || null,
      asset: acc.asset || null,
      payment_header_sent: hadPayment,
      ...(hadPayment && challenge?.error ? { payment_error: challenge.error } : {}),
      paymentRequired: challenge,
      how_to_pay: [
        `Easiest: run the auto-paying stdio MCP client "${NPX}" with X402_PRIVATE_KEY set to a Base wallet holding USDC; it pays each tool call automatically.`,
        `Remote: sign the x402 payment for GET ${ctx.publicUrl}${t.path} (see paymentRequired.accepts) and send it in the PAYMENT-SIGNATURE HTTP header of your POST ${ctx.publicUrl}/mcp request (tools/call). Legacy clients may use the X-PAYMENT header.`,
        `Or call GET ${ctx.publicUrl}${t.path} directly with an x402 HTTP client (e.g. @x402/fetch).`,
      ],
    };
    return { status: 200, body: rpcResult(id, { ...textResult(info, true), structuredContent: info }), headers: { "x-payment-required-endpoint": t.path } };
  }
  return { status: 200, body: rpcResult(id, textResult({ error: data?.error || `http_${res.status}`, status: res.status, endpoint: t.path, response: data }, true)) };
}

export function discoveryCard({ publicUrl, toolCount }) {
  return {
    name: MCP_SERVER_INFO.name,
    version: MCP_SERVER_INFO.version,
    transport: "streamable-http",
    endpoint: `${publicUrl}/mcp`,
    protocol: "MCP JSON-RPC 2.0 over HTTP (POST /mcp, application/json)",
    methods: ["initialize", "notifications/initialized", "ping", "tools/list", "tools/call"],
    protocolVersions: SUPPORTED_PROTOCOL_VERSIONS,
    tools: toolCount,
    tools_source: `${publicUrl}/openapi.json`,
    payment: {
      protocol: "x402", network: "eip155:8453", asset: "USDC",
      note: "initialize, tools/list and ping are free. Each tools/call of a paid tool costs that endpoint's price; send the signed x402 payment in the PAYMENT-SIGNATURE header of the POST /mcp request. Unpaid calls return an MCP tool error with the paymentRequired challenge.",
    },
    auto_paying_client: { install: NPX, note: "stdio MCP server that pays each tool call automatically from X402_PRIVATE_KEY" },
    example: { jsonrpc: "2.0", id: 1, method: "tools/list" },
  };
}
