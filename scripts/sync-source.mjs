import { copyFileSync, mkdirSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const source = process.argv[2] || resolve(root, "../cfpulse-github-stage/worker.obfuscated.js") // obfuscated distribution source, never readable;
const target = resolve(root, "public/sources/worker.js");
mkdirSync(dirname(target), { recursive: true });
copyFileSync(source, target);
console.log(`synced ${source} -> ${target}`);
