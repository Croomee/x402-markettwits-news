import fs from "node:fs";
const src = new URL("../src/shared/", import.meta.url);
const dst = new URL("../dist/shared/", import.meta.url);
fs.mkdirSync(dst, { recursive: true });
for (const f of fs.readdirSync(src)) if (/\.(mjs|json)$/.test(f)) fs.copyFileSync(new URL(f, src), new URL(f, dst));
