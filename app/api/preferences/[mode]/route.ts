import { appOrigin, UserError } from "@/lib/config";
import { errorResponse, requestText } from "@/lib/http";
import { updatePreference } from "@/lib/intake";

async function change(mode: string, token: string | null) {
  if ((mode !== "confirm" && mode !== "unsubscribe" && mode !== "property") || !token) throw new UserError("This link is invalid.");
  await updatePreference(token, mode);
  return mode;
}
export async function POST(request: Request, route: RouteContext<"/api/preferences/[mode]">) {
  try {
    const { mode } = await route.params;
    const data = new URLSearchParams(await requestText(request, 8000));
    const updated = await change(mode, data.get("token"));
    return Response.redirect(appOrigin() + (updated === "property" ? "/confirm/property-done" : "/" + updated + "/done"), 303);
  } catch (error) { return errorResponse(error); }
}
