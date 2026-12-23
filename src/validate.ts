import { loadConfig } from "./main.js";

const file = process.argv[2] ?? ".github/openreview.yml";
const { config: cfg } = await loadConfig(file, true);
console.log(`OK: ${file} — version ${cfg.version}, ${cfg.reviews.length} review(s): ${cfg.reviews.map((r) => r.id).join(", ")}`);
for (const [name, p] of Object.entries(cfg.providers))
  console.log(`  provider ${name}: kind=${p.kind} model=${p.model}`);
