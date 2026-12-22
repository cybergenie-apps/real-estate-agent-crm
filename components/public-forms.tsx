"use client";

import { workspaceInstant } from "@/lib/schedule";
import { ArrowRight, Check, Layers3, LockKeyhole, Send } from "lucide-react";
import Link from "next/link";
import { useEffect, useRef, useState, type FormEvent, type ReactNode } from "react";

export function Brand() {
  return <span className="brand"><span className="brand-icon"><Layers3 size={20} aria-hidden="true" /></span>
    <span>Real Estate CRM<small>by Cyber Genie</small></span></span>;
}

export function PublicFrame({ children }: { children: ReactNode }) {
  return <main className="public-frame"><div className="public-card">{children}</div></main>;
}

export async function post<T>(path: string, body: unknown, method = "POST") {
  const result = await fetch(path, { method, headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
  const data = await result.json();
  if (!result.ok) throw new Error(data.error || "Could not complete this request.");
  return data as T;
}

export function SignIn({ demo, google, oauthError }: { demo: boolean; google: boolean; oauthError: string }) {
  return <main className="sign-in-page"><section className="sign-in-side"><Brand />
    <div><h1>Make the next move.</h1><p>See who needs a follow-up, what’s moving through your pipeline, and how your emails are doing.</p></div>
    <span className="sign-in-foot"><LockKeyhole size={15} /> Private team workspace</span>
  </section><section className="sign-in-form">
    <div className="public-card">
      <h2>Sign in to Real Estate CRM</h2>
      <form className="form-stack" method="post" action="/auth/session">
        <label>Email address<input name="email" type="email" autoComplete="username" required /></label>
        <label>Password<input name="password" type="password" autoComplete="current-password" required /></label>
                {oauthError && <p className="form-error" role="alert">{oauthError}</p>}
        <button className="button primary">Sign in<ArrowRight size={17}/></button>
      </form>
      {google && <form method="post" action="/auth/oauth"><button className="button">Continue with Google</button></form>}
            {demo && <form className="demo-login" method="post" action="/auth/session">
        <input type="hidden" name="email" value="owner@cedar.example" />
        <input type="hidden" name="password" value="Cedar-demo-only-2026" />
        <button className="button">Sign in as demo owner</button>
        <p className="notice">Email delivery is simulated in the demo.</p>
      </form>}
    </div>
  </section></main>;
}

export function InquiryForm({ business, optInAvailable, property, privacyNotice }: { business: string; optInAvailable: boolean; privacyNotice?: string;
  property?: {slug: string; title: string; address: string; eventTime?: string; timezone: string} }) {
  const submissionId = useRef("");
  const [status, setStatus] = useState<"ready"|"busy"|"done">("ready");
  const [error, setError] = useState("");
  const [confirmation, setConfirmation] = useState(false);
  const [receipt, setReceipt] = useState(false);
  const completion = useRef<HTMLHeadingElement>(null);
  useEffect(() => { if (status === "done") completion.current?.focus(); }, [status]);
  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setStatus("busy");
    setError("");
    const form = new FormData(event.currentTarget);
    submissionId.current ||= crypto.randomUUID();
    try {
      const preferred = form.get("preferred");
      const representation = form.get("representation");
      await post("/api/intake", {
        submissionId: submissionId.current, name: form.get("name"), email: form.get("email"),
        phone: form.get("phone"), message: property?.eventTime ? (String(form.get("message") || "").trim() || "Open-house check-in") : form.get("message"),
        propertySlug:property?.slug, preferredAt:typeof preferred === "string" && preferred && property ? workspaceInstant(preferred,property.timezone) : null,
        visitorRole:form.get("visitorRole") || null,hasAgent:representation === "yes" ? true : representation === "no" ? false : null,
        receipt:form.has("receipt"),optIn: form.get("optIn") === "on", website: form.get("website"),
      });
      setConfirmation(form.has("optIn"));
      setReceipt(form.has("receipt"));
      setStatus("done");
    } catch (failure) { setError((failure as Error).message); setStatus("ready"); }
  }
  return <PublicFrame>
    {status === "done" ? <><span className="public-icon"><Check size={23}/></span><h1 ref={completion} tabIndex={-1}>{property?.eventTime ? "You’re checked in" : "Thanks for reaching out"}</h1>
      <p>{business} received your {property?.eventTime ? "check-in" : "inquiry"}.</p>
      {receipt && <p>If a receipt is available, it will arrive by email.{property && " Use the property confirmation link if included."}</p>}{confirmation && <p>If confirmation is needed, look for a separate email about updates.</p>}</>
      : <><span className="public-icon"><Send size={22}/></span><h1>{property?.eventTime ? "Open-house check-in" : property ? property.title : "Contact " + business}</h1>
        {property ? <p>{property.address}{property.eventTime && <><br/>{property.eventTime} · {property.timezone}</>}</p>
          : <p>Tell us about your real estate plans.</p>}
        <form className="form-stack" onSubmit={submit} aria-busy={status === "busy"}>
          <label>Your name<input name="name" autoComplete="name" maxLength={120} required /></label>
          <label>Email address<input name="email" type="email" autoComplete="email" required /></label>
          <label>Phone <small>Optional</small><input name="phone" type="tel" autoComplete="tel" /></label>
          {property?.eventTime && <div className="form-grid">
            <label>Visiting as <small>Optional</small><select name="visitorRole" defaultValue="">
              <option value="">Choose a role</option><option value="buyer">Buyer</option><option value="seller">Seller</option>
              <option value="neighbor">Neighbor</option><option value="other">Other</option>
            </select></label>
            <label>Working with an agent? <small>Optional</small><select name="representation" defaultValue="">
              <option value="">Choose an answer</option><option value="yes">Yes</option><option value="no">No</option>
            </select></label>
          </div>}
          <label>How can we help? {property?.eventTime && <small>Optional</small>}
            <textarea name="message" rows={property?.eventTime ? 2 : 4} maxLength={3000} required={!property?.eventTime}/></label>
          {property && !property.eventTime && <label>Preferred showing time <small>Optional · {property.timezone}</small>
            <input name="preferred" type="datetime-local"/></label>}
          <div className="trap" aria-hidden="true"><label>Website<input name="website" tabIndex={-1} autoComplete="off" /></label></div>
          {optInAvailable && <label className="check-label"><input type="checkbox" name="receipt"/> {property ? "Email me a receipt to confirm my property inquiry." : "Email me a receipt for this request."}</label>}
          {optInAvailable && <label className="check-label"><input type="checkbox" name="optIn" /> Email me occasional updates from {business}.</label>}
          <p className="notice">{business} will use your information to respond to your inquiry.{privacyNotice && <> See the <a href={privacyNotice}>Privacy notice</a>.</>}</p>
          {error && <p className="form-error" role="alert">{error}</p>}
          <button className="button primary" disabled={status === "busy"}>{status === "busy" ? "Submitting…" : property?.eventTime ? "Check in" : "Send inquiry"}<ArrowRight size={17}/></button>
        </form></>}
    <Link className="public-credit" href="/sign-in">Powered by Real Estate CRM</Link>
  </PublicFrame>;
}
