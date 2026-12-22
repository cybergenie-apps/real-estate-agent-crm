import { appOrigin } from "@/lib/config";
import { escapeHtml, readToken } from "@/lib/content";
import { errorResponse, requestText } from "@/lib/http";
import { updatePreference } from "@/lib/intake";

export async function GET(_request: Request, route: RouteContext<"/unsubscribe/[token]">) {
  const { token } = await route.params;
  if (token === "done") return page("You’re unsubscribed", "Campaign emails to this address have been turned off.");
  if (token === "error") return page("This link could not be confirmed", "Try the unsubscribe link again or contact the business to update your preference.",undefined,400);
  try {
    readToken(token, "unsubscribe");
    return page("Unsubscribe from campaign emails", "Confirm below to stop future campaign emails.", token);
  } catch { return page("This link could not be opened", "Check the address from the email.", undefined, 400); }
}
export async function POST(request: Request, route: RouteContext<"/unsubscribe/[token]">) {
  try {
    const { token } = await route.params;
    const type = request.headers.get("content-type") ?? "";
    const posted = type.startsWith("multipart/form-data")
      ? (await new Request(request.url, { method: "POST", headers: { "content-type": type },
        body: await requestText(request, 8000) }).formData()).get("List-Unsubscribe")
      : new URLSearchParams(await requestText(request, 8000)).get("List-Unsubscribe");
    if (posted !== "One-Click") return new Response("Invalid unsubscribe request.", { status: 400 });
    await updatePreference(token, "unsubscribe");
    return new Response(null, { status: 204 });
  } catch (error) { return errorResponse(error); }
}

function page(title: string, detail: string, token?: string, status = 200) {
  return new Response(`<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
  <title>${title}</title><style>body{color:#18342c;background:#f5f8f5;font:16px system-ui;margin:0;padding:8vw}main{max-width:520px;margin:auto;background:white;border:1px solid #d6e3d9;border-radius:18px;padding:2rem}button{font:inherit;border:0;border-radius:8px;padding:.75rem 1rem;color:white;background:#195747;cursor:pointer}h1{font-size:1.6rem}</style>
  <main><h1>${title}</h1><p>${detail}</p>${token ? `<form action="${appOrigin()}/api/preferences/unsubscribe" method="post"><input type="hidden" name="token" value="${escapeHtml(token)}"><button>Unsubscribe</button></form>` : ""}</main></html>`,
  { status, headers: { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "private, no-store", "Referrer-Policy":"no-referrer", "X-Robots-Tag": "noindex" } });
}
