// Builds zod (v3, as used by AgentKit) input schemas from the OpenAPI query parameters.
import { z } from "zod";

export interface ParamInfo { name: string; required: boolean; description: string; schema: Record<string, any> }

export function zodForParam(p: ParamInfo): z.ZodTypeAny {
  const s = p.schema || {};
  let t: z.ZodTypeAny;
  if (Array.isArray(s.enum)) t = z.enum(s.enum.map(String) as [string, ...string[]]);
  else if (s.type === "integer" || s.type === "number") {
    let n = s.type === "integer" ? z.number().int() : z.number();
    if (s.minimum !== undefined) n = n.min(s.minimum);
    if (s.maximum !== undefined) n = n.max(s.maximum);
    t = n;
  } else if (s.type === "boolean") t = z.boolean();
  else {
    let str = z.string();
    if (s.minLength !== undefined) str = str.min(s.minLength);
    if (s.maxLength !== undefined) str = str.max(s.maxLength);
    t = str;
  }
  const desc = [p.description, s.default !== undefined ? `Default: ${s.default}.` : ""].filter(Boolean).join(" ");
  if (desc) t = t.describe(desc);
  return p.required ? t : t.optional();
}

export function zodObjectFor(params: ParamInfo[]): z.ZodObject<Record<string, z.ZodTypeAny>> {
  return z.object(Object.fromEntries(params.map((p) => [p.name, zodForParam(p)])));
}
