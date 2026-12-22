import { notFound } from "next/navigation";
import { InquiryForm } from "@/components/public-forms";
import { emailMode, privacyNoticeUrl } from "@/lib/config";
import { database } from "@/lib/db";
import { id } from "@/lib/domain";
import { publicProperty } from "@/lib/properties";

export const dynamic = "force-dynamic";
export const metadata = { robots: { index: false, follow: false } };

export default async function PropertyInquiryPage({ params }: PageProps<"/inquiry/[slug]">) {
  const slug = id.safeParse((await params).slug);
  if (!slug.success) notFound();
  const property = await publicProperty(slug.data,new Date());
  if (!property) notFound();
  const [business] = await database()<{ name: string; timezone: string }[]>`select name,timezone from crm.settings`;
  const eventTime = property.starts_at ? new Intl.DateTimeFormat("en-US",{
    dateStyle:"full",timeStyle:"short",timeZone:business.timezone,
  }).format(property.starts_at) : undefined;
  return <InquiryForm business={business.name} optInAvailable={emailMode() !== "disabled"} privacyNotice={privacyNoticeUrl()}
    property={{slug:property.slug,title:property.title,address:property.address,eventTime,timezone:business.timezone}}/>;
}
