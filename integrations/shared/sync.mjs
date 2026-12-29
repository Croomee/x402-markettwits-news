// x402.mjs here is a copy of mcp/src/x402.mjs extended with an optional external signer (AgentKit wallet); it is not auto-copied from mcp/. tools.mjs is mcp/src/tools.mjs with the snapshot path changed to ./openapi.snapshot.json.
// Copies the OpenAPI tool builder and snapshot (kept in sync with mcp/) into each JS package.
// Usage: node integrations/shared/sync.mjs [--check]
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
const here = path.dirname(fileURLToPath(import.meta.url));
const repo = path.resolve(here, "../..");
const check = process.argv.includes("--check");
const pairs = [
  ["mcp/openapi.snapshot.json", "integrations/shared/openapi.snapshot.json"],
  ["mcp/test/fixtures/challenge-ru-fx.json", "integrations/shared/challenge-ru-fx.json"],
];
const targets = ["integrations/agentkit/src/shared", "integrations/langchain/js/src/shared", "integrations/elizaos/src/shared"];
let drift = 0;
function sync(src, dst) {
  const a = fs.readFileSync(src);
  const b = fs.existsSync(dst) ? fs.readFileSync(dst) : null;
  if (b && a.equals(b)) return;
  drift++;
  if (check) console.log(`drift: ${path.relative(repo, dst)}`);
  else { fs.mkdirSync(path.dirname(dst), { recursive: true }); fs.writeFileSync(dst, a); console.log(`updated: ${path.relative(repo, dst)}`); }
}
for (const [s, d] of pairs) sync(path.join(repo, s), path.join(repo, d));
for (const t of targets) {
  for (const f of ["x402.mjs", "tools.mjs", "client.mjs", "openapi.snapshot.json"]) sync(path.join(here, f), path.join(repo, t, f));
  sync(path.join(here, "challenge-ru-fx.json"), path.join(repo, t, "../../test/fixtures/challenge-ru-fx.json"));
}
sync(path.join(here, "openapi.snapshot.json"), path.join(repo, "integrations/langchain/python/src/x402_markettwits_langchain/openapi.snapshot.json"));
if (check && drift) process.exit(1);
console.log(drift ? `${drift} file(s) ${check ? "out of sync" : "synced"}` : "all in sync");
