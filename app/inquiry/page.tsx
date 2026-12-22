import { database } from "@/lib/db";
import { emailMode, privacyNoticeUrl } from "@/lib/config";
import { InquiryForm } from "@/components/public-forms";

export const dynamic = "force-dynamic";

export default async function InquiryPage() {
  const [business] = await database()`select name from crm.settings`;
  return <InquiryForm business={business.name} optInAvailable={emailMode() !== "disabled"} privacyNotice={privacyNoticeUrl()} />;
}
