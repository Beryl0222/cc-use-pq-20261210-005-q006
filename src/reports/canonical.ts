import { digest } from "../exchange/csv.js";
import { order } from "../rights/check.js";

export type Json = null | boolean | number | string | Json[] | { [key: string]: Json };

/** Serialise a report value with a stable key order so digests do not depend on JSON property order. */
export function canonical(value: unknown): string {
  if (value === undefined || typeof value === "function" || typeof value === "symbol") {
    throw new Error("unsupported value in report");
  }
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return "[" + value.map(item => canonical(item)).join(",") + "]";
  const entries = Object.entries(value).sort(([a], [b]) => order(a, b));
  return "{" + entries.map(([key, item]) => JSON.stringify(key) + ":" + canonical(item)).join(",") + "}";
}

export function fingerprint(value: unknown) {
  return digest(canonical(value));
}
