import { existsSync, readFileSync } from "node:fs";
import { parseEnv } from "node:util";

export const demoDatabaseRole = "sales_crm_local";
export const demoProfilePath = ".env.local";

/** @returns {Record<string, string>} */
export function readDemoFile() {
  return existsSync(demoProfilePath) ? parseEnv(readFileSync(demoProfilePath, "utf8")) : {};
}

/** @param {string} hostname */
export function isLocal(hostname) {
  return ["127.0.0.1", "localhost", "[::1]"].includes(hostname);
}

/** @param {string | undefined} value @param {string[]} protocols */
export function localUrl(value, protocols) {
  if (!value) return undefined;
  try {
    const url = new URL(value);
    return isLocal(url.hostname) && protocols.includes(url.protocol) ? url : undefined;
  } catch { return undefined; }
}
