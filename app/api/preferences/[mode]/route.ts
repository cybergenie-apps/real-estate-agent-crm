import { appOrigin, UserError } from "@/lib/config";
import { errorResponse, requestText } from "@/lib/http";
import { updatePreference } from "@/lib/intake";

async function change(mode: string, token: string | null) {
  if ((mode !== "confirm" && mode !== "unsubscribe" && mode !== "property") || !token) throw new UserError("This link is invalid.");
  await updatePreference(token, mode);
  return mode;
}
export async function POST(request: Request, route: RouteContext<"/api/preferences/[mode]">) {
  const { mode } = await route.params;
  let destination: string;
  try {
    const data = new URLSearchParams(await requestText(request, 8000));
    const updated = await change(mode, data.get("token"));
    destination = updated === "property" ? "/confirm/property-done" : "/" + updated + "/done";
  } catch (error) {
    errorResponse(error);
    destination = mode === "unsubscribe" ? "/unsubscribe/error" : "/confirm/error";
  }
  return new Response(null,{status:303,headers:{
    Location:appOrigin()+destination,"Cache-Control":"private, no-store","Referrer-Policy":"no-referrer","X-Robots-Tag":"noindex",
  }});
}
