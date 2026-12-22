# Real Estate CRM release verification

Real Estate CRM is distributed under [Elastic License 2.0](../LICENSE). An owner can use and modify the software for their own business. Read the license for the restrictions on offering the software as a hosted service.

## Verify a candidate

| Gate | What to verify |
| --- | --- |
| Build and dependencies | On Node 24, run `npm ci`, `npm run check`, and `npm audit`. CI checks out the exact PR head and runs the dependency audit, lint, type checks, unit tests, and an optimized production build. |
| Database and upgrade | Run `npm run demo:setup` followed by `npm run test:db` on a fresh local stack. When upgrading, apply the new SQL to an isolated populated fixture. Verify prior consent, inquiry history, approved audiences, reservations, and the data behind delivery counts. Older closed deals have no inferred close date. Older property verification, tracking and opt-out attribution remain unknown unless the application recorded them. |
| Browser | Reset the local synthetic fixture with `npm run demo:setup -- --reset`. Run `PLAYWRIGHT_PRODUCTION=1 npm run test:e2e` after the optimized build to exercise sign-in, roles and refresh, intake, property verification, conversion, contact import and export, pipeline, report drilldowns, journey and delivery review, broadcast, and reply simulation. |
| Data and access | Verify `.env.local` is ignored, scan the retained Git history and Actions logs for secret patterns, and use the restricted database login. CI publishes synthetic screenshots. Keep browser traces with cookies on the machine that generated them. Browser APIs require membership. Public forms use rate limits and provider routes require signed authentication. |
| Self-hosting | Follow [Setup](setup.md) using a clean checkout. Verify the app starts with email disabled. Secure the exact app origin, session redirect, trusted ingress and server credentials. Provision Supabase Auth users and their workspace membership. Verify actual HTTPS session cookies, callback and logout behavior, the public inquiry notice, and the configured Google sign-in flow if enabled. |
| Live email | With approved test recipients, verify sender domain, scheduled worker and webhook authentication, delivery, inbound and threaded reply, suppression and unsubscribe. Explicitly review sending access, confirmation copy and the mailing address before approving a campaign. |
| Public release | Review the chosen commit, license, and retained history, including Actions logs and artifacts. Confirm the visibility decision with the owner. After approval, verify the public repo signed out and only then add a link to the marketing site. |

The browser check includes mobile property capture, repeat visits, showing confirmation, public form recovery, a personal email and contact timeline, consent history export, property conversion reporting and delivery review. The database suite tests recipient-confirmed property attribution and fresh consent, shared-network check-in, and a mixed queue with a broadcast, journey, personal email, test message, and inbound event against the 100-message UTC cap. It also covers throttling, immutable confirmation expiry, cutoff, and later-day dispatch.

Before release, review the exact proposed commit and confirm the required CI checks and branch protection are effective on the target repository. Record the evidence for the intended deployment and the separate authorized provider check. Local simulations establish application behavior with synthetic data.

The local demo and CI use synthetic data. Unit tests mock the Resend HTTP contract. In email-disabled mode an unauthorized worker request should return 401 and an authorized invocation should process zero messages. Live email requires an isolated approved deployment, verified sender, and controlled inboxes so scheduled processing, provider delivery, a threaded reply, and unsubscribe can be checked. Follow the [setup guide](setup.md) for those live checks.

## Upgrade and recover

1. Back up the target Supabase database. Verify the destination project and make a restore point before applying migrations.
2. Stop dispatch while deploying a schema or application change by setting EMAIL_MODE=disabled. Review any provider messages already in flight.
3. Apply the migrations and deploy the matching commit. Recheck Auth, crawl the main workspace screens, and run the email smoke test on approved addresses before reenabling dispatch.
4. If you must roll back, keep dispatch disabled. Restore a verified database backup into an isolated project before switching the runtime connection and application revision. Reconcile provider acceptances and replies that took place after the backup before attempting another send.

Report vulnerabilities following the [security instructions](../SECURITY.md).
