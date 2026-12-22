import { appOrigin } from "@/lib/config";
import { authClient, currentMember } from "@/lib/auth";

export async function GET(request: Request) {
  try {
    const code = new URL(request.url).searchParams.get("code");
    if (!code) return Response.redirect(appOrigin() + "/sign-in?error=oauth", 303);
    const client = await authClient();
    const { error } = await client.auth.exchangeCodeForSession(code);
    if (error) return Response.redirect(appOrigin() + "/sign-in?error=oauth", 303);
    if (await currentMember()) return Response.redirect(appOrigin() + "/workspace/today", 303);
    await client.auth.signOut();
    return Response.redirect(appOrigin() + "/sign-in?error=membership", 303);
  } catch {
    return Response.redirect(appOrigin() + "/sign-in?error=oauth", 303);
  }
}
