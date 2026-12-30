/**
 * LangChain.js tools for the x402 MarketTwits API.
 *
 *   import { createMarketTwitsTools } from "x402-markettwits-langchain";
 *   const tools = createMarketTwitsTools(); // pays with X402_PRIVATE_KEY, USDC on Base
 *
 * One StructuredTool per paid GET route, generated from the API's OpenAPI document (bundled snapshot),
 * plus `markettwits_list_endpoints` (free catalog). Combo briefs come first.
 */
import { tool } from "@langchain/core/tools";
import type { StructuredToolInterface } from "@langchain/core/tools";
import { z } from "zod";
import { createClient, catalogText, COMBO_BRIEFS } from "./shared/client.mjs";

export { COMBO_BRIEFS };

export interface MarketTwitsToolsConfig {
  /** Payer private key. Default: X402_PRIVATE_KEY (or the file in X402_PRIVATE_KEY_FILE). */
  privateKey?: string;
  /** External signer { address, signTypedData } instead of a private key (e.g. a wallet SDK account). */
  signer?: { address: string; signTypedData: (...args: any[]) => Promise<`0x${string}`> };
  /** API base URL. Default: X402_BASE_URL or https://x402-markettwits-news.onrender.com */
  baseUrl?: string;
  /** Refuse to pay more than this per call, in USD. Default: X402_MAX_PAYMENT_USD or 0.10. Premium reports cost up to $0.10; set X402_MAX_PAYMENT_USD=0.02 to restrict to cheap routes. */
  maxUsd?: number;
  /** CAIP-2 network. Default: eip155:8453 (Base). */
  network?: string;
  fetchImpl?: typeof fetch;
  /** OpenAPI document to build tools from. Default: bundled snapshot. */
  spec?: unknown;
  env?: Record<string, string | undefined>;
  /** Only include routes whose path contains one of these strings, e.g. ["/brief", "/crypto"]. */
  include?: string[];
  /** Add the free `markettwits_list_endpoints` tool. Default: true. */
  includeListTool?: boolean;
  /** Prefix for tool names. Default: "markettwits_". */
  prefix?: string;
}

interface ParamInfo { name: string; required: boolean; description: string; schema: Record<string, any> }

function zodForParam(p: ParamInfo): z.ZodTypeAny {
  const s = p.schema || {};
  let t: z.ZodTypeAny;
  if (Array.isArray(s.enum)) t = z.enum(s.enum.map(String) as [string, ...string[]]);
  else if (s.type === "integer") t = z.coerce.number().int();
  else if (s.type === "number") t = z.coerce.number();
  else if (s.type === "boolean") t = z.coerce.boolean();
  else t = z.union([z.string(), z.number()]).transform(String);
  const desc = [p.description, s.default !== undefined ? `Default: ${s.default}.` : ""].filter(Boolean).join(" ");
  if (desc) t = t.describe(desc);
  return p.required ? t : t.optional();
}

const schemaFor = (params: ParamInfo[]) => z.object(Object.fromEntries(params.map((p) => [p.name, zodForParam(p)])));

/** Creates the client used by the tools (exported for custom integrations). */
export function createMarketTwitsClient(config: MarketTwitsToolsConfig = {}) {
  return createClient({ ...config, userAgent: "x402-markettwits-langchain/0.1" });
}

/** Returns LangChain tools: free catalog tool + one tool per paid route (combo briefs first). */
export function createMarketTwitsTools(config: MarketTwitsToolsConfig = {}): StructuredToolInterface[] {
  const client = createMarketTwitsClient(config);
  const prefix = config.prefix ?? "markettwits_";
  let list = client.listTools();
  if (config.include?.length) list = list.filter((t: any) => config.include!.some((f) => t.path.includes(f)));
  const out: StructuredToolInterface[] = [];

  if (config.includeListTool !== false) {
    out.push(tool(
      async ({ filter }: { filter?: string }) => {
        let l = client.listTools();
        if (filter) { const f = filter.toLowerCase(); l = l.filter((t: any) => `${t.path} ${t.title} ${t.description}`.toLowerCase().includes(f)); }
        return JSON.stringify({ ok: true, paid: false, count: l.length, catalog: catalogText(l) });
      },
      {
        name: `${prefix}list_endpoints`,
        description: "FREE. Lists the paid x402 MarketTwits endpoints with prices (USDC on Base) and parameters. Combo briefs (/crypto/brief, /stock/brief, /macro/brief, /polymarket/brief, /defi/brief, /ru/brief at $0.008, /market/brief at $0.015) bundle several sources in one call.",
        schema: z.object({ filter: z.string().optional().describe("Optional keyword filter, e.g. 'brief', 'moex', 'news'.") }),
      },
    ) as unknown as StructuredToolInterface);
  }

  for (const t of list) {
    out.push(tool(
      async (args: Record<string, unknown>) => JSON.stringify((await client.call(t.path, args || {})).json),
      {
        name: `${prefix}${t.name}`,
        description: `${t.combo_brief ? "COMBO BRIEF. " : ""}${t.description}`,
        schema: schemaFor(t.params),
      },
    ) as unknown as StructuredToolInterface);
  }
  return out;
}

export default createMarketTwitsTools;
