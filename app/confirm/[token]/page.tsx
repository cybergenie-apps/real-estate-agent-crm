import { readToken } from "@/lib/content";
import { Brand, PublicFrame } from "@/components/public-forms";

export default async function ConfirmPage({ params }: PageProps<"/confirm/[token]">) {
  const { token } = await params;
  if (token === "done") return <PublicFrame><Brand /><h1>Email preference saved</h1><p>You’ll receive updates from this business.</p></PublicFrame>;
  if (token === "property-done") return <PublicFrame><Brand /><h1>Property association confirmed</h1><p>Your email address has been confirmed for this inquiry.</p></PublicFrame>;
  if (token === "error") return <PublicFrame><Brand /><h1>This link could not be confirmed</h1><p>Request a fresh email from the business to confirm your details.</p></PublicFrame>;
  let proof;
  try { proof = readToken(token, ["confirm","property"]); }
  catch { return <PublicFrame><Brand /><h1>This link expired</h1><p>Request a fresh email from the business to confirm your details.</p></PublicFrame>; }
  const property = proof.purpose === "property";
  return <PublicFrame><Brand />
    <h1>{property ? "Confirm your property inquiry" : "Confirm your email preferences"}</h1>
    {proof.propertyLabel && <p>Confirm that this email address is associated with your inquiry for {proof.propertyLabel}.</p>}
    <p>{property ? "Your marketing preference stays as it is." : "Choose to receive occasional updates from this business."}</p>
    <form method="post" action={property ? "/api/preferences/property" : "/api/preferences/confirm"}>
      <input type="hidden" name="token" value={token} /><button className="button primary">{property ? "Confirm property inquiry" : proof.propertyLabel ? "Confirm inquiry and subscription" : "Confirm subscription"}</button>
    </form></PublicFrame>;
}
