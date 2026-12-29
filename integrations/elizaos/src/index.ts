/**
 * ElizaOS plugin for the x402 MarketTwits API.
 *
 * Actions (planner-selectable, with typed parameters on ElizaOS 2.x):
 *   - X402_MARKETTWITS_LIST  (free) lists paid endpoints and prices
 *   - X402_MARKETTWITS_CALL  calls any endpoint by path, e.g. endpoint=/crypto/brief symbol=BTC
 *   - one action per combo brief: X402_CRYPTO_BRIEF, X402_STOCK_BRIEF, X402_MACRO_BRIEF, X402_POLYMARKET_BRIEF, X402_DEFI_BRIEF,
 *     X402_MARKET_BRIEF, X402_RU_BRIEF
 * Provider: X402_MARKETTWITS_CATALOG adds the endpoint catalog (with prices) to the agent's context.
 *
 * Every paid call costs $0.001-$0.015 in USDC on Base (x402), paid from the wallet in X402_PRIVATE_KEY.
 * Works with ElizaOS 1.x and 2.x (parameters are also read from `key=value` pairs in the message text).
 */
import type { Action, ActionResult, IAgentRuntime, Memory, Plugin, Provider } from "@elizaos/core";
import { createClient, catalogText, COMBO_BRIEFS } from "./shared/client.mjs";

export { COMBO_BRIEFS };

interface ParamInfo { name: string; required: boolean; description: string; schema: Record<string, any> }
interface ToolInfo { name: string; path: string; title: string; price_usd: number; combo_brief: boolean; params: ParamInfo[]; description: string }

type AnyRuntime = IAgentRuntime & { getSetting?: (k: string) => unknown };

/** Reads settings from the Eliza runtime first, then process.env. */
function readEnv(runtime?: AnyRuntime): Record<string, string | undefined> {
  const env: Record<string, string | undefined> = { ...process.env };
  for (const k of ["X402_PRIVATE_KEY", "X402_PRIVATE_KEY_FILE", "X402_BASE_URL", "X402_MAX_PAYMENT_USD", "X402_NETWORK", "X402_TIMEOUT_MS"]) {
    const v = runtime?.getSetting?.(k);
    if (v !== undefined && v !== null && v !== "") env[k] = String(v);
  }
  return env;
}

let testFetch: typeof fetch | undefined;
/** Test hook: route HTTP through a mock. Not needed in normal use. */
export function _setFetchForTests(f: typeof fetch | undefined) { testFetch = f; clients.clear(); }

const clients = new Map<string, ReturnType<typeof createClient>>();
function clientFor(runtime?: AnyRuntime) {
  const env = readEnv(runtime);
  const key = JSON.stringify([env.X402_PRIVATE_KEY ? "k" : "", env.X402_PRIVATE_KEY_FILE, env.X402_BASE_URL, env.X402_MAX_PAYMENT_USD, env.X402_NETWORK, Boolean(testFetch)]);
  let c = clients.get(key);
  if (!c) {
    c = createClient({ env, fetchImpl: testFetch, userAgent: "plugin-x402-markettwits/0.1" });
    clients.set(key, c);
  }
  return c;
}

const baseCatalog = createClient({ env: {}, fetchImpl: async () => { throw new Error("catalog only"); } });

function messageText(message?: Memory): string {
  const c: any = (message as any)?.content;
  return typeof c === "string" ? c : typeof c?.text === "string" ? c.text : "";
}

/** key=value / key: value / "key": "value" pairs from free text (ElizaOS 1.x has no structured parameters). */
export function parseKeyValues(text: string): Record<string, string> {
  const out: Record<string, string> = {};
  const re = /["']?\b([a-zA-Z_][a-zA-Z0-9_]*)\b["']?\s*[=:]\s*(?:"([^"]*)"|'([^']*)'|([^\s,;]+))/g;
  for (const m of text.matchAll(re)) out[m[1]] = m[2] ?? m[3] ?? m[4];
  return out;
}

function collectParams(message: Memory | undefined, options: any, names: string[]): Record<string, unknown> {
  const fromText = parseKeyValues(messageText(message));
  const structured: Record<string, unknown> = { ...(options?.parameters || {}), ...(((message as any)?.content?.params as object) || {}) };
  const out: Record<string, unknown> = {};
  for (const n of names) {
    const v = structured[n] ?? fromText[n];
    if (v !== undefined && v !== null && v !== "") out[n] = v;
  }
  if (names.includes("endpoint")) {
    const ep = structured.endpoint ?? fromText.endpoint ?? (messageText(message).match(/\/[a-z0-9_\-]+(?:\/[a-z0-9_\-]+)*/i) || [])[0];
    if (ep) out.endpoint = ep;
  }
  return out;
}

function schemaType(s: Record<string, any>): string {
  if (s.type === "integer" || s.type === "number") return "number";
  if (s.type === "boolean") return "boolean";
  return "string";
}

function toActionParams(params: ParamInfo[]) {
  return params.map((p) => ({
    name: p.name,
    description: [p.description, p.schema?.default !== undefined ? `Default: ${p.schema.default}.` : ""].filter(Boolean).join(" ") || p.name,
    required: p.required,
    schema: { type: schemaType(p.schema || {}), ...(Array.isArray(p.schema?.enum) ? { enum: p.schema.enum.map(String) } : {}) },
  }));
}

async function reply(callback: any, result: ActionResult) {
  if (typeof callback === "function" && result.text) await callback({ text: result.text, actions: [result.success ? "X402_MARKETTWITS" : "X402_MARKETTWITS_ERROR"] });
  return result;
}

function formatResult(r: { isError: boolean; json: Record<string, any> }): ActionResult {
  const text = JSON.stringify(r.json, null, 2);
  return { success: !r.isError, text, data: r.json };
}

const catalog = baseCatalog.listTools() as ToolInfo[];

export const listEndpointsAction: Action = {
  name: "X402_MARKETTWITS_LIST",
  description: "FREE. List the paid x402 MarketTwits API endpoints with prices (USDC on Base, $0.001-$0.015) and parameters. Combo briefs (/crypto/brief, /stock/brief, /macro/brief, /polymarket/brief, /defi/brief, /market/brief, /ru/brief) bundle several sources in one call.",
  similes: ["LIST_MARKETTWITS_ENDPOINTS", "X402_CATALOG", "MARKET_DATA_ENDPOINTS"],
  parameters: [{ name: "filter", description: "Optional keyword filter, e.g. brief, moex, news", required: false, schema: { type: "string" } }] as any,
  validate: async () => true,
  handler: async (runtime, message, _state, options, callback) => {
    const { filter } = collectParams(message, options, ["filter"]);
    let list = catalog;
    if (filter) { const f = String(filter).toLowerCase(); list = list.filter((t) => `${t.path} ${t.title} ${t.description}`.toLowerCase().includes(f)); }
    return reply(callback, { success: true, text: catalogText(list), data: { count: list.length } });
  },
};

const allParamNames = [...new Set(catalog.flatMap((t) => t.params.map((p) => p.name)))];

export const callEndpointAction: Action = {
  name: "X402_MARKETTWITS_CALL",
  description:
    "Call a paid x402 MarketTwits endpoint by path (market data, crypto prices/funding/whales/DEX, Polymarket/Kalshi, US stocks, SEC filings, MarketTwits news, MOEX/CBR data, web search). " +
    "Costs $0.001-$0.015 per call in USDC on Base, paid automatically; only successful responses are charged. Pass endpoint=/path and its query parameters.",
  similes: ["CALL_MARKETTWITS", "X402_API_CALL", "GET_MARKET_DATA", "PAY_PER_CALL_API"],
  parameters: [
    { name: "endpoint", description: `Endpoint path. Options: ${catalog.map((t) => t.path).join(", ")}`, required: true, schema: { type: "string" } },
    ...toActionParams(allParamNames.map((n) => ({ name: n, required: false, description: `Query parameter '${n}' (if the endpoint uses it)`, schema: {} }))),
  ] as any,
  validate: async () => true,
  handler: async (runtime, message, _state, options, callback) => {
    const params = collectParams(message, options, ["endpoint", ...allParamNames]);
    const endpoint = params.endpoint as string | undefined;
    if (!endpoint) return reply(callback, { success: false, text: "Missing 'endpoint'. Use X402_MARKETTWITS_LIST to see endpoints, e.g. endpoint=/crypto/brief symbol=BTC." });
    delete params.endpoint;
    const client = clientFor(runtime as AnyRuntime);
    const tool = client.findTool(endpoint);
    if (tool) for (const k of Object.keys(params)) if (!tool.params.some((p: any) => p.name === k)) delete params[k];
    return reply(callback, formatResult(await client.call(endpoint, params)));
  },
};

function briefAction(t: ToolInfo): Action {
  const short = t.path.split("/")[1].toUpperCase();
  return {
    name: `X402_${short}_BRIEF`,
    description: `COMBO BRIEF ($${t.price_usd} USDC on Base, paid automatically via x402). ${t.description}`,
    similes: [`GET_${short}_BRIEF`, `${short}_OVERVIEW`, `${short}_SUMMARY`],
    parameters: toActionParams(t.params) as any,
    validate: async () => true,
    handler: async (runtime, message, _state, options, callback) => {
      const params = collectParams(message, options, t.params.map((p) => p.name));
      const missing = t.params.filter((p) => p.required && params[p.name] === undefined);
      if (missing.length) return reply(callback, { success: false, text: `Missing required parameter(s): ${missing.map((p) => p.name).join(", ")} for ${t.path}.` });
      return reply(callback, formatResult(await clientFor(runtime as AnyRuntime).call(t.path, params)));
    },
  };
}

export const briefActions: Action[] = COMBO_BRIEFS.map((p) => catalog.find((t) => t.path === p)).filter(Boolean).map((t) => briefAction(t as ToolInfo));

export const catalogProvider: Provider = {
  name: "X402_MARKETTWITS_CATALOG",
  description: "Paid x402 MarketTwits endpoints and prices available to this agent.",
  get: async () => {
    const text = `Paid market-data API (x402, USDC on Base) available through X402_MARKETTWITS_CALL and the *_BRIEF actions:\n${catalogText(catalog)}`;
    return { text, values: { x402MarketTwitsEndpoints: catalog.length }, data: { endpoints: catalog.map((t) => ({ path: t.path, price_usd: t.price_usd })) } };
  },
} as Provider;

export const x402MarketTwitsPlugin: Plugin = {
  name: "plugin-x402-markettwits",
  description: "Paid market, crypto, prediction-market, stock, SEC, news and web data from the x402 MarketTwits API (USDC on Base).",
  actions: [listEndpointsAction, callEndpointAction, ...briefActions],
  providers: [catalogProvider],
};

export default x402MarketTwitsPlugin;
