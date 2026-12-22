import { z } from "zod";
import { authClient, currentMember, signOutSession } from "@/lib/auth";
import { checkOrigin, errorResponse, requestText } from "@/lib/http";
import { appOrigin } from "@/lib/config";

export async function POST(request: Request) {
  try {
    checkOrigin(request);
    const form = new URLSearchParams(await requestText(request, 4096));
    const input = z.object({ email: z.email(), password: z.string().min(1).max(200) })
      .safeParse({ email: form.get("email"), password: form.get("password") });
    const login = (reason: string) => Response.redirect(appOrigin() + "/sign-in?error=" + reason, 303);
    if (!input.success) return login("credentials");
    const client = await authClient();
    const { error } = await client.auth.signInWithPassword(input.data);
    if (error) return login("credentials");
    if (!await currentMember()) {
      await client.auth.signOut();
      return login("membership");
    }
    return Response.redirect(appOrigin() + "/workspace/today", 303);
  } catch (error) { return errorResponse(error); }
}

export async function DELETE(request: Request) {
  try {
    checkOrigin(request);
    await signOutSession((await authClient()).auth);
    return Response.json({ ok: true });
  } catch (error) { return errorResponse(error); }
}
