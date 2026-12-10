import { readFileSync } from "node:fs";
import { join } from "node:path";
import YAML from "yaml";
import { ROOT } from "./env.ts";

export interface TokenCfg { coin_id: string; symbol: string; mint: string }

export function loadTokens(): TokenCfg[] {
  return YAML.parse(readFileSync(join(ROOT, "config/tokens.yaml"), "utf8")).tokens;
}
