export const COMBO_BRIEFS: string[];
export interface ClientOptions {
  privateKey?: string | null;
  signer?: { address: string; signTypedData: (...args: any[]) => Promise<`0x${string}`> } | null;
  baseUrl?: string;
  maxUsd?: number;
  network?: string;
  timeoutMs?: number;
  fetchImpl?: typeof fetch;
  spec?: unknown;
  env?: Record<string, string | undefined>;
  userAgent?: string;
}
export interface ToolResult { isError: boolean; json: Record<string, any> }
export interface MarketTwitsClient {
  address: string | null;
  baseUrl: string;
  tools: any[];
  spec: any;
  call(pathOrName: string, args?: Record<string, unknown>): Promise<ToolResult>;
  listTools(): any[];
  refreshTools(opts?: { mode?: string }): Promise<{ source: string; count: number }>;
  findTool(name: string): any | null;
}
export function createClient(options?: ClientOptions): MarketTwitsClient;
export function catalogText(list: any[]): string;
export function toolsFromSpec(spec?: unknown): any[];
export function bundledSpec(): any;
