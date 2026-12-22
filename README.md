# Real Estate CRM for Agents and Teams

A self-hostable workspace for residential agents and small teams. Capture listing inquiries and open-house visits, track buyers and sellers on separate boards, and send permission-based follow-up and market updates.

- [Workflows and screenshots](docs/features.md)
- [Run the demo or self-host](docs/setup.md)
- [Release verification and recovery](docs/release-readiness.md)
- [Contributing](CONTRIBUTING.md)

## Try the local demo

Use Node 24, npm, and Docker.

```sh
npm ci
npm run demo:setup
npm run dev -- --hostname 127.0.0.1 --port 4374
```

Open [the local demo](http://127.0.0.1:4374) and choose **Sign in as demo owner**. The demo uses synthetic data and simulates email delivery.

If you are using a coding agent, give it this instruction.

> Read the setup guide, start the synthetic demo, and run the repository checks. Show me the listing inquiry, open-house check-in, and campaign review. Confirm before setting up hosted services or sending real mail.

This repository is based on [Cyber Genie Sales CRM](https://github.com/cybergenie-apps/sales-crm-email-campaigns). The software is source-available under [Elastic License 2.0](LICENSE).

## Common questions

### Can agents track buyers and sellers separately and capture open-house leads?

Yes. Real Estate CRM includes separate buyer and seller pipelines, listing inquiry forms, and open-house check-in. Configure Resend for live email follow-ups and replies. [See the workflow and screenshots](docs/features.md#capture-inquiries-and-open-house-visits).

### Can I try it without cloud accounts?

Yes. Run the seeded demo with Node 24, npm, and Docker. It uses fictional data and simulated integrations. [Local setup](docs/setup.md#start-with-the-local-demo)

### What do I need to self-host it?

The hosted setup uses Vercel and Supabase. Resend is needed for live CRM email and replies. The CRM can run with email disabled. You can run the app for your own business with no software license fee under [Elastic License 2.0](LICENSE). Hosting and provider fees may apply. [Cloud setup and account requirements](docs/setup.md#accounts-to-set-up)

## Managed software by Cyber Genie

Visit [Cyber Genie's Real Estate CRM product page](https://getcybergenie.com/systems/real-estate-crm/) for managed setup and support.
