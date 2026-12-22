import { timingSafeEqual } from "node:crypto";

export class UserError extends Error {
  constructor(message: string, readonly status = 400) { super(message); }
}

export const isLocal = (hostname: string) => ["localhost", "127.0.0.1", "[::1]"].includes(hostname);

export function appOrigin() {
  const url = new URL(process.env.APP_URL ?? "http://127.0.0.1:4374");
  if (!isLocal(url.hostname) && url.protocol !== "https:") throw new Error("APP_URL must be HTTPS.");
  return url.origin;
}

export function privacyNoticeUrl() {
  if (!process.env.PRIVACY_NOTICE_URL) return undefined;
  try {
    const url = new URL(process.env.PRIVACY_NOTICE_URL);
    if (url.protocol === "https:" && !url.username && !url.password) return url.href;
  } catch { /* An operator must supply a valid notice URL. */ }
}

export function authCookieOptions() {
  return {httpOnly:true,sameSite:"lax" as const,secure:new URL(appOrigin()).protocol === "https:"};
}

export function demoMode() {
  if (process.env.EMAIL_MODE !== "demo") return false;
  return isLocal(new URL(appOrigin()).hostname) && !!process.env.DATABASE_URL
    && isLocal(new URL(process.env.DATABASE_URL).hostname);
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
