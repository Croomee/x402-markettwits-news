// Framework-neutral client shared by the AgentKit, LangChain and ElizaOS integrations.
// Tool list = every paid GET route in the OpenAPI document (bundled mcp snapshot by default, live /openapi.json optional).
import { createPayer, readConfig, toToolResult, X402Error } from "./x402.mjs";
import { bundledSpec, loadSpec, specToTools, buildUrl } from "./tools.mjs";

export { bundledSpec, loadSpec, specToTools, buildUrl, readConfig, X402Error };

export const COMBO_BRIEFS = ["/crypto/brief", "/stock/brief", "/macro/brief", "/polymarket/brief", "/defi/brief", "/market/brief", "/ru/brief"];

/** Combo briefs first, then the rest alphabetically. */
export function orderTools(tools) {
  const rank = (t) => { const i = COMBO_BRIEFS.indexOf(t.path); return i === -1 ? COMBO_BRIEFS.length : i; };
  return [...tools].sort((a, b) => rank(a) - rank(b) || a.path.localeCompare(b.path));
}

export function toolsFromSpec(spec = bundledSpec()) {
  return orderTools(specToTools(spec));
}

/** Plain description of a tool's query params (framework-agnostic). */
export function paramSchemas(spec, path) {
  const op = spec.paths?.[path]?.get;
  return (op?.parameters || []).filter((p) => p.in === undefined || p.in === "query").map((p) => ({
    name: p.name, required: !!p.required, description: p.description || "", schema: p.schema || { type: "string" },
  }));
}

/**
 * createClient(options) -> { address, baseUrl, tools, listTools(), call(pathOrName, args), refreshTools() }
 * options: { privateKey, signer, baseUrl, maxUsd, network, timeoutMs, fetchImpl, spec, env, userAgent }
 * Defaults come from env: X402_PRIVATE_KEY, X402_BASE_URL, X402_MAX_PAYMENT_USD (default $0.02), X402_NETWORK, X402_TIMEOUT_MS.
 */
export function createClient(options = {}) {
  const env = options.env || process.env;
  const cfg = readConfig(env);
  const baseUrl = (options.baseUrl || cfg.baseUrl).replace(/\/+$/, "");
  const signer = options.signer || null;
  const problems = signer ? cfg.problems.filter((p) => !p.startsWith("X402_PRIVATE_KEY")) : cfg.problems;
  const payer = createPayer({
    privateKey: signer ? null : (options.privateKey !== undefined ? options.privateKey : cfg.privateKey),
    signer,
    maxUsd: options.maxUsd ?? cfg.maxUsd,
    network: options.network || cfg.network,
    timeoutMs: options.timeoutMs ?? cfg.timeoutMs,
    fetchImpl: options.fetchImpl || globalThis.fetch,
    problems,
    userAgent: options.userAgent,
  });
  let spec = options.spec || bundledSpec();
  let tools = toolsFromSpec(spec);

  function resolve(pathOrName) {
    const key = String(pathOrName || "");
    const t = tools.find((x) => x.path === key || x.name === key || x.path === `/${key}`);
    if (t) return t;
    if (key.startsWith("/")) return { path: key, name: key }; // allow new routes not yet in the snapshot
    throw new X402Error("unknown_endpoint", `unknown endpoint "${key}". Use one of: ${tools.map((x) => x.path).join(", ")}`);
  }

  async function call(pathOrName, args = {}) {
    let tool;
    try { tool = resolve(pathOrName); } catch (e) { return toToolResult(e, { endpoint: String(pathOrName) }); }
    const clean = {};
    for (const [k, v] of Object.entries(args || {})) if (v !== undefined && v !== null && v !== "") clean[k] = v;
    const url = buildUrl(baseUrl, tool.path, clean);
    try {
      const r = await payer.request(url);
      return toToolResult(r, { endpoint: tool.path });
    } catch (e) {
      return toToolResult(e instanceof Error ? e : new Error(String(e)), { endpoint: tool.path });
    }
  }

  function listTools() {
    return tools.map((t) => ({
      name: t.name, path: t.path, title: t.title, price_usd: t.price_usd, combo_brief: COMBO_BRIEFS.includes(t.path),
      params: paramSchemas(spec, t.path), description: t.description,
    }));
  }

  async function refreshTools({ mode = "auto" } = {}) {
    const loaded = await loadSpec({ baseUrl, mode, fetchImpl: options.fetchImpl || globalThis.fetch });
    spec = loaded.spec; tools = toolsFromSpec(spec);
    return { source: loaded.source, count: tools.length };
  }

  return {
    address: payer.address, baseUrl, call, listTools, refreshTools,
    get tools() { return tools; },
    get spec() { return spec; },
    findTool: (name) => tools.find((t) => t.name === name || t.path === name) || null,
  };
}

/** Catalog text for agents: combo briefs first, with prices. */
export function catalogText(list) {
  const line = (t) => `- ${t.path} ($${t.price_usd}) ${t.title}${t.params.length ? ` | params: ${t.params.map((p) => p.name + (p.required ? "*" : "")).join(", ")}` : ""}`;
  const combos = list.filter((t) => t.combo_brief);
  const rest = list.filter((t) => !t.combo_brief);
  return [`Combo briefs (one call, several sources):`, ...combos.map(line), ``, `Other paid endpoints:`, ...rest.map(line)].join("\n");
}
