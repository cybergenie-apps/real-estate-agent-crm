# Workflows in Real Estate CRM

Real Estate CRM serves one residential agent or a small shared team. Owners configure access. Owners and managers control marketing permission, approved audiences, and sending. Staff can work inquiries, showings, deals, tasks, and campaign drafts.

## Capture inquiries and open-house visits

In **Listings**, add a property, choose its agent, and publish the inquiry link. Add an open house with a start and end time, then download its QR code for guests. Closed events retain their attendee history. Each form records the reported property and gives the contact a follow-up task. A new contact inherits the assigned listing agent when that teammate is active. Guests can optionally share whether they are buying or selling and whether they are working with an agent. Repeat check-ins at the same event share the original visit and follow-up.

The property page accepts a preferred showing time. Staff can confirm, complete, or cancel the showing in **Leads**. The public form explains who receives the inquiry and offers a request receipt and a separate marketing preference. A property receipt can include a link to confirm the recipient's association with the inquiry. A new marketing confirmation can verify both the preference and the property association. Receipt confirmation leaves the marketing preference as it is.

Property records show **Reported association**, **Email confirmed**, **Member recorded**, **Manager verified**, or **Verification unknown**. Email confirmation establishes an email address's association with the specific inquiry. An owner or manager can record reviewed evidence from the Leads card, and staff-entered listing inquiries record their member provenance. Existing historical records may have unknown verification. The evidence is separate from marketing permission and from physical attendance.

![Listings workspace and QR controls](screenshots/realtor-listings.png)

![Open-house check-in on a mobile screen](screenshots/realtor-open-house-mobile.png)

## Work leads and deals

**Today** shows new inquiries, requested showings, and due follow-up. **Leads** contains manual and public inquiries alongside their property and source. Convert a qualified inquiry to a Buyer or Seller deal. The new deal keeps the contact, property, and follow-up task.

Both pipeline boards support list and board views, expected close dates, and Won and Lost outcomes. Add an agent-entered deal value if it helps with forecasting. Marking a deal Won adds the Past client tag when the record has an available tag slot. The same contact can have deals on both boards.

Use custom fields for target area, budget, and moving timeline. Standard contact CSV import leaves permission unset. Managers can export core records using CSV.

From a contact with an open inquiry or active deal, use **Email contact** to queue a personal response. The composer displays the verified recipient and records the selected inquiry or deal. The contact timeline and **Campaigns → Delivery** show the result. Replies arrive in **Reply inbox**. Campaigns continue to require separate marketing permission.

In **Reports**, compare conversion by source, listing, or open house for the selected period and owner. Listing and event links carry the selected owner and date range into Leads, using the business time zone.

![Buyer pipeline](screenshots/realtor-buyer-pipeline.png)

![Seller pipeline](screenshots/realtor-seller-pipeline.png)

## Review marketing permissions

In **Contacts**, import contact records first. Then open **Import verified opt-ins** to upload a separate permission CSV. Use a current email address, a permission date, the source, and a reference to the original evidence. For example:

```csv
email,permission_date,source,evidence_reference
sample@customer.example,2026-01-15,Signed intake form,Permission record 77
```

Review the exclusions and confirm the evidence applies to the sender and updates. Import changes eligibility and records the approver. Use an approved campaign or journey enrollment to send. **Export permissions** downloads the recorded consent history and proof references for a manager. A newer withdrawal takes precedence over an older opt-in.

![Permission CSV preview](screenshots/realtor-permission-preview.png)

## Follow up and send market updates

Edit the starter drafts for listing inquiry follow-up, open-house follow-up, buyer nurture, seller nurture, post-close check-in, and a market update. Bind property-specific drafts to a listing or open house and review the intended recipients. For automatic entry, select **New inquiry or check-in for the selected property** on the Start step. A manager publishes and activates the journey. Automatic property entry requires fresh email-confirmed association and valid marketing permission. For the property-inquiry trigger, the original inquiry must be from the selected form after activation. Manager-reviewed and member-recorded associations can be used in new manual enrollments and broadcast reviews. Verification preserves the inquiry history. A published journey keeps its listing text and templates with its version. Publishing a new version of a paused journey preserves the pause until a manager selects **Resume**.

For a broadcast, choose a saved segment and template, select the intended start time, and open **Review audience**. Approval reserves the eligible audience within the scheduled UTC quota day and the business sending window. The app caps all outgoing message types at **100 per UTC day**. It also accounts for incoming activity it has observed. Marketing is limited to one message per address per local day. A same-day broadcast requires enough capacity for the entire selected audience. [Resend quota behavior](https://resend.com/docs/api-reference/rate-limit)

![Broadcast audience review and remaining UTC email capacity](screenshots/realtor-broadcast.png)

The campaign results show provider acceptance, confirmed delivery, replies, unsubscribe, and messages that missed the approved window. Search or page through the full results, and export them as a manager. The reply inbox holds ambiguous replies for review and recognized human replies stop the linked journey.
