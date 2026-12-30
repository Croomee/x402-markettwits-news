/**
 * Coinbase AgentKit action provider for the x402 MarketTwits API.
 *
 * One AgentKit action per paid GET route (generated from the API's OpenAPI document), plus
 * `markettwits_list_endpoints` (free catalog) and `markettwits_call` (call any route by path).
 * Payments: x402 v2 exact scheme, USDC on Base. Signed by the AgentKit EVM wallet provider when one is
 * passed to AgentKit; otherwise by the wallet in X402_PRIVATE_KEY.
 */
import "reflect-metadata";
import { z } from "zod";
import { ActionProvider, CreateAction, EvmWalletProvider } from "@coinbase/agentkit";
import type { Action, Network, WalletProvider } from "@coinbase/agentkit";
import { createClient, catalogText, COMBO_BRIEFS } from "./shared/client.mjs";
import { zodObjectFor, type ParamInfo } from "./schemas.js";

export { COMBO_BRIEFS };

export interface MarketTwitsActionProviderConfig {
  /** Payer private key. Default: X402_PRIVATE_KEY (or the file in X402_PRIVATE_KEY_FILE). Ignored when the AgentKit wallet is an EVM wallet and useAgentWallet is true. */
  privateKey?: string;
  /** Pay with the AgentKit EVM wallet provider (CDP, viem, Privy...). Default: true. */
  useAgentWallet?: boolean;
  /** API base URL. Default: X402_BASE_URL or https://x402-markettwits-news.onrender.com */
  baseUrl?: string;
  /** Refuse to pay more than this per call, in USD. Default: X402_MAX_PAYMENT_USD or 0.10. Premium reports cost up to $0.10; set X402_MAX_PAYMENT_USD=0.02 to restrict to cheap routes. */
  maxUsd?: number;
  /** CAIP-2 network. Default: eip155:8453 (Base). */
  network?: string;
  /** Custom fetch (tests). */
  fetchImpl?: typeof fetch;
  /** OpenAPI document to build actions from. Default: bundled snapshot of /openapi.json. */
  spec?: unknown;
  /** Environment to read settings from. Default: process.env. */
  env?: Record<string, string | undefined>;
}

interface ToolInfo { name: string; path: string; title: string; price_usd: number; combo_brief: boolean; params: ParamInfo[]; description: string }

const ListSchema = z.object({
  filter: z.string().optional().describe("Optional keyword to filter endpoints, e.g. 'brief', 'crypto', 'moex', 'news'."),
});

const CallSchema = z.object({
  endpoint: z.string().describe("Endpoint path, e.g. /crypto/brief, or its action name, e.g. get_crypto_brief."),
  params: z.record(z.union([z.string(), z.number(), z.boolean()])).optional().describe("Query parameters for the endpoint, e.g. { symbol: 'BTC' }."),
});

export class MarketTwitsActionProvider extends ActionProvider<WalletProvider> {
  private readonly config: MarketTwitsActionProviderConfig;
  private readonly envKeyClient: ReturnType<typeof createClient>;
  private readonly walletClients = new WeakMap<object, ReturnType<typeof createClient>>();

  constructor(config: MarketTwitsActionProviderConfig = {}) {
    super("x402-markettwits", []);
    this.config = config;
    this.envKeyClient = createClient({
      privateKey: config.privateKey,
      baseUrl: config.baseUrl,
      maxUsd: config.maxUsd,
      network: config.network,
      fetchImpl: config.fetchImpl,
      spec: config.spec,
      env: config.env,
      userAgent: "x402-markettwits-agentkit/0.1",
    });
  }

  supportsNetwork(network: Network): boolean {
    // The API itself is paid on Base; the agent's wallet must be an EVM wallet on Base unless X402_PRIVATE_KEY is used.
    return !network?.protocolFamily || network.protocolFamily === "evm";
  }

  /** Picks the paying client: the AgentKit EVM wallet if available, else the X402_PRIVATE_KEY client. */
  clientFor(walletProvider?: WalletProvider): ReturnType<typeof createClient> {
    const useWallet = this.config.useAgentWallet !== false && walletProvider instanceof EvmWalletProvider;
    if (!useWallet) return this.envKeyClient;
    const wp = walletProvider as EvmWalletProvider;
    let c = this.walletClients.get(wp);
    if (!c) {
      c = createClient({
        signer: wp.toSigner(),
        baseUrl: this.config.baseUrl,
        maxUsd: this.config.maxUsd,
        network: this.config.network,
        fetchImpl: this.config.fetchImpl,
        spec: this.config.spec,
        env: this.config.env,
        userAgent: "x402-markettwits-agentkit/0.1",
      });
      this.walletClients.set(wp, c);
    }
    return c;
  }

  @CreateAction({
    name: "markettwits_list_endpoints",
    description:
      "FREE. Lists the paid x402 MarketTwits endpoints (path, price in USDC on Base, parameters). " +
      "Combo briefs (/crypto/brief, /stock/brief, /macro/brief, /polymarket/brief, /defi/brief, /ru/brief, $0.008 each; /market/brief $0.015) return several data sources in one call. Call this before paying if unsure which endpoint to use.",
    schema: ListSchema,
  })
  async listEndpoints(_walletProvider: EvmWalletProvider, args: z.infer<typeof ListSchema>): Promise<string> {
    let list = this.envKeyClient.listTools() as ToolInfo[];
    if (args?.filter) {
      const f = args.filter.toLowerCase();
      list = list.filter((t) => `${t.path} ${t.title} ${t.description}`.toLowerCase().includes(f));
    }
    return JSON.stringify({ ok: true, paid: false, count: list.length, catalog: catalogText(list) }, null, 2);
  }

  @CreateAction({
    name: "markettwits_call",
    description:
      "Calls any x402 MarketTwits endpoint by path and pays for it automatically in USDC on Base via x402 ($0.001-$0.10 per call; only successful responses are charged). " +
      "Best value: combo briefs /crypto/brief, /stock/brief, /macro/brief, /polymarket/brief, /defi/brief, /ru/brief ($0.008), /market/brief ($0.015).",
    schema: CallSchema,
  })
  async callEndpoint(walletProvider: EvmWalletProvider, args: z.infer<typeof CallSchema>): Promise<string> {
    const r = await this.clientFor(walletProvider).call(args.endpoint, args.params || {});
    return JSON.stringify(r.json, null, 2);
  }

  /** Decorator actions (list, call) + one generated action per paid route in the OpenAPI document. */
  getActions(walletProvider: WalletProvider): Action[] {
    const base = super.getActions(walletProvider);
    const generated: Action[] = (this.envKeyClient.listTools() as ToolInfo[]).map((t) => ({
      name: `markettwits_${t.name}`,
      description: `${t.combo_brief ? "COMBO BRIEF. " : ""}${t.description}`.replace(/paid automatically via x402 on Base/, "paid automatically via x402 on Base by this action"),
      schema: zodObjectFor(t.params),
      invoke: async (args: Record<string, unknown>) => JSON.stringify((await this.clientFor(walletProvider).call(t.path, args || {})).json, null, 2),
    }));
    return [...base, ...generated];
  }
}

/** Factory, mirroring AgentKit's own `xxxActionProvider()` helpers. */
export function marketTwitsActionProvider(config: MarketTwitsActionProviderConfig = {}): MarketTwitsActionProvider {
  return new MarketTwitsActionProvider(config);
}

export default marketTwitsActionProvider;
