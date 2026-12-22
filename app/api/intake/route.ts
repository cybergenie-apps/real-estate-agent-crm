import { checkOrigin, errorResponse, requestJson } from "@/lib/http";
import { intakeInput, submitInquiry } from "@/lib/intake";

export async function POST(request: Request) {
  try {
    checkOrigin(request);
    const input = intakeInput.parse(await requestJson(request));
    const address = process.env.VERCEL === "1" ? request.headers.get("x-vercel-forwarded-for") : null;
    await submitInquiry(input, address);
    return Response.json({ ok: true });
  } catch (error) { return errorResponse(error); }
}
