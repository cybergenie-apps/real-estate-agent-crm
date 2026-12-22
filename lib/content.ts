import type { PropertyContext } from "./properties";
import { createHmac } from "node:crypto";
import sanitizeHtml from "sanitize-html";
import { appOrigin, secretEqual, UserError } from "./config";
import type { Contact, TemplateContent } from "./domain";
import type { Settings } from "./schedule";

const allowed = {
  allowedTags: ["p","br","strong","em","u","s","ul","ol","li","h2","h3","blockquote","a"],
  allowedAttributes: { a: ["href", "rel"] },
  allowedSchemes: ["https"],
  allowProtocolRelative: false,
  transformTags: { a: sanitizeHtml.simpleTransform("a", { rel: "noopener noreferrer" }) },
};
export const cleanHtml = (html: string) => sanitizeHtml(html, allowed);
export const escapeHtml = (value: string) => value.replace(/[&<>"']/g, (char) => ({
  "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;",
}[char] ?? char));

type Token = {
  purpose: "confirm" | "property" | "unsubscribe" | "broadcast" | "permission";
  contactId?: string; email?: string; issuedAt: number; expiresAt?: number; messageId?: string; fingerprint?: string; change?: string;
  inquiryId?: string; propertyLabel?: string;
};
export const confirmationValidityMs = 48 * 60 * 60 * 1000;
function sign(data: string) {
  const secret = process.env.APP_LINK_SECRET;
  if (!secret || secret.length < 32) throw new Error("APP_LINK_SECRET must be at least 32 characters.");
  return createHmac("sha256", secret).update(data).digest("base64url");
}

export function makeToken(token: Token) {
  const data = Buffer.from(JSON.stringify(token)).toString("base64url");
  return data + "." + sign(data);
}

export function readToken(value: string, purpose: Token["purpose"] | Token["purpose"][], now = Date.now()): Token {
  if (value.length > 4096) throw new UserError("This link is invalid or expired.");
  const [data, signature, extra] = value.split(".");
  if (!data || !signature || extra !== undefined || !secretEqual(signature, sign(data))) throw new UserError("This link is invalid or expired.");
  const token = JSON.parse(Buffer.from(data, "base64url").toString("utf8")) as Token;
  const matches = Array.isArray(purpose) ? purpose.includes(token.purpose) : token.purpose === purpose;
  if (!matches || (token.expiresAt !== undefined && token.expiresAt <= now)) throw new UserError("This link is invalid or expired.");
  return token;
}

export function mergeTemplate(template: TemplateContent, contact: Pick<Contact,"name"|"email"> & Partial<Pick<Contact,"custom">>, businessName: string, property?: PropertyContext) {
  const fields: Record<string, string> = {
    name: contact.name, first_name: contact.name.split(/\s+/)[0], email: contact.email, business_name: businessName,
  };
  if (property) {
    fields.listing_address = property.address;
    if (property.eventDate) fields.event_date = property.eventDate;
  }
  const replace = (source: string, format: (value: string) => string) =>
    source.replace(/\{\{\s*([a-z_][a-z0-9_.]*)\s*\}\}/g, (match, field: string) => {
      if (field.startsWith("custom.")) {
        const key = field.slice(7);
        return format(Object.hasOwn(contact.custom ?? {}, key) ? String(contact.custom?.[key] ?? "") : "");
      }
      return Object.hasOwn(fields, field) ? format(fields[field]) : match;
    });
  return {
    subject: replace(template.subject, (value) => value.replace(/[\r\n]/g, " ")).slice(0, 250),
    html: cleanHtml(replace(template.html, escapeHtml)),
  };
}
export type Mail = { from: string; to: string[]; subject: string; html?: string; text?: string; reply_to?: string; headers?: Record<string, string> };

function sender() {
  return process.env.EMAIL_MODE === "demo" ? "Real Estate CRM <hello@real-estate-crm.example>" : process.env.EMAIL_FROM ?? "";
}

export function marketingMail(template: TemplateContent, contact: Contact, settings: Settings, now: Date, messageId?: string, property?: PropertyContext): Mail {
  const content = mergeTemplate(template, contact, settings.name, property);
  const token = makeToken({ purpose: "unsubscribe", contactId: contact.id, email: contact.email, issuedAt: now.getTime(), messageId });
  const url = appOrigin() + "/unsubscribe/" + token;
  const footer = `<p>${escapeHtml(settings.name)} · ${escapeHtml(settings.mailing_address)}<br><a href="${url}">Unsubscribe</a></p>`;
  return {
    ...content, html: content.html + footer,
    from: sender(), to: [contact.email],
    headers: { "List-Unsubscribe": "<" + url + ">", "List-Unsubscribe-Post": "List-Unsubscribe=One-Click" },
  };
}

export function plainMail(recipient: string, subject: string, text: string, headers?: Mail["headers"]): Mail {
  return { from: sender(), to: [recipient], subject, text, headers };
}

export function needsProperty(template: TemplateContent, context?: PropertyContext) {
  const copy = template.subject + " " + template.html;
  return (/\{\{\s*listing_address\s*\}\}/.test(copy) && !context?.address)
    || (/\{\{\s*event_date\s*\}\}/.test(copy) && !context?.eventDate);
}
