import { timingSafeEqual } from "node:crypto";
import { env } from "node:process";
import { demoEndpoints, isLocal } from "./demo-profile.mjs";

export class UserError extends Error {
  constructor(message: string, readonly status = 400) { super(message); }
}

export { isLocal };

export function appOrigin() {
  const url = new URL(process.env.APP_URL ?? "http://127.0.0.1:4374");
  if (!isLocal(url.hostname) && url.protocol !== "https:") throw new Error("APP_URL must be HTTPS.");
  return url.origin;
}

export function demoMode() {
  return env.EMAIL_MODE === "demo" && !!demoEndpoints(env);
}

export function requireLocalDemo() {
  if (env.EMAIL_MODE === "demo" && !demoMode()) throw new Error("Demo mode requires loopback Auth and Postgres.");
}

export function supabaseAuthSettings() {
  requireLocalDemo();
  // Read these on the server at request time so an optimized build cannot freeze the Auth target.
  const { NEXT_PUBLIC_SUPABASE_URL: url, NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY: key } = env;
  return url && key ? { url, key } : null;
}

export function emailMode(): "disabled" | "demo" | "live" {
  if (demoMode()) return "demo";
  const { EMAIL_MODE, VERCEL, VERCEL_ENV, VERCEL_TARGET_ENV, APP_LINK_SECRET, CRON_SECRET } = process.env;
  const vercelNonProduction = [VERCEL_ENV, VERCEL_TARGET_ENV].some((value) => value && value !== "production")
    || (VERCEL === "1" && VERCEL_ENV !== "production");
  if (EMAIL_MODE !== "live" || vercelNonProduction || isLocal(new URL(appOrigin()).hostname)) return "disabled";
  if ((APP_LINK_SECRET?.trim().length ?? 0) < 32 || (CRON_SECRET?.trim().length ?? 0) < 32 || APP_LINK_SECRET === CRON_SECRET) return "disabled";
  const complete = ["EMAIL_FROM", "RESEND_API_KEY", "RESEND_INBOUND_DOMAIN", "RESEND_WEBHOOK_SECRET"]
    .every((key) => process.env[key]?.trim());
  return complete ? "live" : "disabled";
}

export function secretEqual(value: string, secret: string | undefined) {
  if (!secret || Buffer.byteLength(value) !== Buffer.byteLength(secret)) return false;
  return timingSafeEqual(Buffer.from(value), Buffer.from(secret));
}

export const idempotencyHours = 23;
