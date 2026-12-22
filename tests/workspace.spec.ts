import { test, expect, type Locator, type Page } from "@playwright/test";
import { mkdir } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { parse } from "csv-parse/sync";
import postgres from "postgres";
import { demoMode } from "../lib/config";

async function signIn(page: Page, email = "owner@cedar.example") {
  await page.goto("/sign-in");
  await page.getByLabel("Email address").fill(email);
  await page.getByLabel("Password").fill("Cedar-demo-only-2026");
  await page.getByRole("button", { name: "Sign in", exact: true }).click();
}
async function navigate(page: Page, name: string) {
  await expect(page.locator("#main")).toHaveAttribute("aria-busy", "false");
  await page.getByRole("navigation", { name: "Workspace", exact: true }).getByRole("link", { name, exact: true }).click();
  await expect(page.getByRole("heading", { name, exact: true })).toBeVisible();
  await expect(page.locator("#main")).toHaveAttribute("aria-busy", "false");
}
async function screenshot(page: Page, name: string, fullPage = false) {
  await mkdir("artifacts", { recursive: true });
  await page.screenshot({ path: "artifacts/" + name + ".png", fullPage, animations: "disabled", style: ".toast { visibility: hidden !important; }" });
}

async function controlContrast(control:Locator) {
  return control.evaluate((element) => {
    const luminance = (color:string) => {
      const values = color.match(/\d+/g)!.slice(0,3).map(Number).map(value => {
        const channel = value / 255;
        return channel <= 0.04045 ? channel / 12.92 : Math.pow((channel + 0.055) / 1.055,2.4);
      });
      return values[0]*0.2126 + values[1]*0.7152 + values[2]*0.0722;
    };
    const style = getComputedStyle(element);
    const ratio = (color:string) => (luminance(style.backgroundColor)+0.05)/(luminance(color)+0.05);
    return {border:ratio(style.borderTopColor),focus:ratio(style.outlineColor),outlined:style.outlineStyle!=="none"};
  });
}

async function syntheticDb() {
  process.loadEnvFile(".env.local");
  if (!demoMode()) throw new Error("Run this fixture only in the local synthetic workspace.");
  return postgres(process.env.DATABASE_URL!, {max:1});
}

test("member scope, inquiry, pipeline, template, opt-in, nurture, reply, and approval", async ({ page, request, context }) => {
  test.setTimeout(210_000);
  const uncaught: string[] = [];
  page.on("pageerror", (error) => uncaught.push(error.message));
  await page.goto("/workspace/today");
  await expect(page).toHaveURL(/sign-in/);
  await signIn(page, "visitor@cedar.example");
  await expect(page.getByRole("alert").filter({ hasText: "Ask the owner" })).toBeVisible();
  expect((await request.get("/api/cron/email")).status()).toBe(401);
  expect((await request.post("/api/webhooks/resend", { data: { type: "email.delivered" } })).status()).toBe(401);
  await signIn(page);
  await expect(page.getByRole("heading", { name: "Today", exact: true })).toBeVisible();
  expect((await controlContrast(page.locator(".check-task:not(.checked)").first())).border).toBeGreaterThanOrEqual(3);
  await screenshot(page, "today");
  const lead = "Riley Wilson";
  const recipient = "riley-" + randomUUID().slice(0, 8) + "@cedar.example";
  const visitor = await context.newPage();
  await visitor.goto("/inquiry");
  await visitor.getByLabel("Your name").fill(lead);
  await visitor.getByLabel("Email address").fill(recipient);
  await visitor.getByLabel("How can we help?").fill("I'd like to talk about touring a new home.");
  const permission = visitor.getByRole("checkbox", { name: /Email me occasional updates/ });
  await expect(permission).not.toBeChecked();
  await expect(visitor.getByRole("checkbox", { name: /Email me a receipt/ })).not.toBeChecked();
  await permission.check();
  await screenshot(visitor, "inquiry");
  await visitor.getByRole("button", { name: "Send inquiry" }).click();
  await expect(visitor.getByRole("heading", { name: "Thanks for reaching out" })).toBeVisible();
  await expect(visitor.getByRole("heading", { name: "Thanks for reaching out" })).toBeFocused();
  await expect(visitor.getByText("If confirmation is needed, look for a separate email about updates.")).toBeVisible();
  await visitor.close();

  await navigate(page, "Contacts");
  await page.getByRole("searchbox").fill(recipient);
  await expect(page.getByText("Not opted in", { exact: true })).toBeVisible();
  await page.getByRole("button", { name: "Open " + lead }).click();
  await expect(page.locator(".timeline").getByText("Website inquiry", { exact: true })).toBeVisible();
  await page.getByRole("textbox", { name: "Add a note" }).fill("Ask which weekday works for a walkthrough.");
  await page.getByRole("button", { name: "Add note" }).click();
  await expect(page.getByText("Ask which weekday works for a walkthrough.", { exact: true })).toBeVisible();
  await page.getByRole("button", { name: "Email contact" }).click();
  const emailForm = page.getByRole("dialog", { name: "Email contact" });
  await expect(emailForm).toContainText(recipient);
  await emailForm.getByLabel("Subject").fill("About your walkthrough");
  await emailForm.getByLabel("Message").fill("Thanks for your note. I can discuss a time on Tuesday.");
  await emailForm.getByRole("button", { name: "Queue email" }).click();
  await expect(page.locator(".timeline").getByText("About your walkthrough", { exact: true })).toBeVisible();
  await expect(page.locator(".timeline").getByText("Thanks for your note. I can discuss a time on Tuesday.", { exact: true })).toBeVisible();
  await navigate(page, "Pipeline");
  await page.getByRole("button", { name: "New deal", exact: true }).click();
  const deal = page.getByRole("dialog", { name: "New deal" });
  const dealName = "Home walkthrough " + recipient.slice(6, 14);
  await deal.getByLabel("Deal name").fill(dealName);
  await deal.getByRole("combobox", { name: "Contact", exact: true }).selectOption({ label: lead + " · " + recipient });
  await deal.getByLabel("Value (USD)").fill("1200");
  await deal.getByLabel("Assigned to").selectOption({ label: "Noah Reed" });
  await deal.getByRole("button", { name: "Save", exact: true }).click();
  await page.getByLabel("Stage for " + dealName).selectOption({ label: "Qualified" });
  await expect(page.getByRole("status")).toContainText("Deal moved");
  await screenshot(page, "pipeline");

  await navigate(page, "Campaigns");
  await page.getByRole("button", { name: "Run email simulator" }).click();
  await expect(page.getByRole("row").filter({hasText:"About your walkthrough"}).getByText("Simulated",{exact:true})).toBeVisible();
  const confirmation = page.getByRole("row").filter({ hasText: recipient }).getByRole("link", { name: "Open demo confirmation" });
  await expect(confirmation).toBeVisible();
  const link = await confirmation.getAttribute("href");
  const newsletter = await context.newPage();
  await newsletter.goto(link!);
  await newsletter.getByRole("button", { name: "Confirm subscription" }).click();
  await expect(newsletter.getByRole("heading", { name: "Email preference saved" })).toBeVisible();
  await newsletter.close();
  await page.reload();

  await page.getByRole("button", { name: "Journeys", exact: true }).click();
  await page.locator("article").filter({ has: page.getByRole("heading", { name: "New inquiry follow-up" }) }).getByRole("button", { name: "Open journey" }).click();
  await expect(page.getByLabel("Journey diagram")).toBeVisible();
  await page.getByRole("button", { name: "Enroll contacts", exact: true }).click();
  const picker = page.getByRole("dialog", { name: "Enroll contacts" });
  await picker.getByRole("searchbox").fill(recipient);
  await picker.getByRole("checkbox").check();
  await picker.getByRole("button", { name: "Enroll 1 contact" }).click();
  await expect(picker.getByText("1 enrolled", { exact: false })).toBeVisible();
  await picker.getByRole("button", { name: "Close dialog" }).click();
  await screenshot(page, "journey");
  await page.getByRole("button", { name: "Run email simulator" }).click();
  const sent = page.getByRole("row").filter({ hasText: recipient }).filter({ hasText: "Picking this up" });
  await expect(sent.getByText("Simulated", { exact: true })).toBeVisible();
  await sent.getByRole("button", { name: "Simulate reply" }).click();
  await page.getByRole("button", { name: "Reply inbox", exact: true }).click();
  await expect(page.getByRole("heading", { name: /Re: Picking this up/ })).toBeVisible();
  await expect(page.getByText("Human reply", { exact: true }).first()).toBeVisible();
  await page.getByLabel("Reply in this thread").fill("Tuesday works well. I’ll send a meeting time.");
  await page.getByRole("button", { name: "Queue reply" }).click();
  await expect(page.getByRole("status")).toContainText("Reply queued");
  await screenshot(page, "reply-inbox");
  await page.getByRole("button", { name: "Run email simulator" }).click();
  await expect(page.getByRole("row").filter({ hasText: recipient }).filter({ hasText: /Re: Picking this up/ }).getByText("Simulated", { exact: true })).toBeVisible();
  await page.getByRole("button", { name: "Journeys", exact: true }).click();
  await expect(page.getByText("1 active · 0 finished · 1 stopped", { exact: true })).toBeVisible();

  await page.getByRole("button", { name: "Broadcasts", exact: true }).click();
  await page.getByRole("article").filter({has:page.getByRole("heading",{name:"Local market update draft",exact:true})})
    .getByRole("button", { name: "Review audience", exact: true }).click();
  await page.getByRole("button", { name: "Preview audience" }).click();
  await expect(page.getByRole("dialog").getByText("No marketing permission", { exact: true })).toBeVisible();
  await expect(page.getByRole("dialog").getByText("Eligible", { exact: true }).first()).toBeVisible();
  await expect(page.getByRole("dialog").getByText(/\d+ sends available on \d{4}-\d{2}-\d{2} UTC/)).toBeVisible();
  await screenshot(page, "broadcast");
  await page.getByRole("button", { name: "Close dialog" }).click();

  await page.getByRole("button", { name: "Templates", exact: true }).click();
  await page.getByRole("button", { name: "New template", exact: true }).click();
  const editor = page.getByRole("dialog", { name: "New email template" });
  await editor.getByLabel("Template name").fill("Walkthrough " + recipient.slice(6,14));
  await editor.getByLabel("Subject line").fill("Hello {{first_name}}");
  await editor.getByRole("textbox", { name: "Email body" }).fill("Here are the details we discussed.");
  await editor.getByRole("button", { name: "Save", exact: true }).click();
  await expect(page.getByRole("status")).toContainText("Template saved");
  await page.getByRole("button", { name: "Journeys", exact: true }).click();
  const journeyName = "Welcome workflow " + recipient.slice(6, 14);
  await page.getByRole("button", { name: "All journeys" }).click();
  await page.getByRole("button", { name: "New journey", exact: true }).click();
  await page.getByLabel("Journey name").fill(journeyName);
  await page.getByRole("button", { name: "Add step", exact: true }).click();
  await page.getByRole("button", { name: "Save draft", exact: true }).click();
  await page.locator("article").filter({ has: page.getByRole("heading", { name: journeyName, exact: true }) })
    .getByRole("button", { name: "Open journey" }).click();
  await page.getByRole("button", { name: "Publish and activate" }).click();
  await expect(page.getByText("Version 1", { exact: true })).toBeVisible();
  await navigate(page, "Settings");
  await expect(page.getByText(/All email types share a 100-message limit each UTC day/)).toBeVisible();
  expect(uncaught).toEqual([]);
});

test("public forms provide accessible controls and private preference recovery", async ({page,request}) => {
  for (const width of [390,1280]) {
    await page.setViewportSize({width,height:844});
    for (const path of ["/sign-in","/inquiry"]) {
      await page.goto(path);
      const input = page.getByLabel("Email address");
      expect((await controlContrast(input)).border).toBeGreaterThanOrEqual(3);
      await input.focus();
      const focused = await controlContrast(input);
      expect(focused.outlined).toBeTruthy();
      expect(focused.focus).toBeGreaterThanOrEqual(3);
      await page.keyboard.press("Tab");
      await expect(page.getByLabel(path === "/sign-in" ? "Password" : "Phone")).toBeFocused();
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBeTruthy();
    }
    await expect(page.getByText(/will use your information to respond to your inquiry/)).toBeVisible();
    await expect(page.getByRole("link",{name:"Privacy notice"})).toHaveCount(0);
    await screenshot(page,"inquiry-accessible-"+width);
    // Simulate a delayed request rejection to check the visible busy and recovery states.
    let release!: () => void;
    const pending = new Promise<void>(resolve => { release=resolve; });
    const intake = "**/api/intake";
    await page.route(intake,async (route) => {
      await pending;
      await route.fulfill({status:429,json:{error:"Please wait and try again."}});
    });
    try {
      await page.getByLabel("Your name").fill("Synthetic visitor");
      await page.getByLabel("Email address").fill("synthetic-error@cedar.example");
      await page.getByLabel("How can we help?").fill("Synthetic inquiry");
      await page.getByRole("button",{name:"Send inquiry"}).click();
      await expect(page.getByRole("button",{name:"Submitting…"})).toBeDisabled();
      release();
      await expect(page.getByRole("alert").filter({hasText:"Please wait and try again."})).toBeVisible();
      await expect(page.getByLabel("Your name")).toHaveValue("Synthetic visitor");
      await expect(page.getByRole("button",{name:"Send inquiry"})).toBeEnabled();
      await screenshot(page,"inquiry-error-"+width);
    } finally { release();await page.unroute(intake); }
  }
  for (const mode of ["confirm","property","unsubscribe"]) {
    const response = await request.post("/api/preferences/"+mode,{form:{token:"synthetic-invalid"},maxRedirects:0});
    expect(response.status()).toBe(303);
    expect(response.headers()["cache-control"]).toContain("no-store");
    expect(response.headers()["referrer-policy"]).toBe("no-referrer");
    await page.goto(response.headers().location);
    await expect(page.getByRole("heading",{name:"This link could not be confirmed"})).toBeVisible();
    expect(page.url()).not.toContain("synthetic-invalid");
  }
  await screenshot(page,"preference-link-recovery");
});

test("staff cannot approve messages and mobile navigation fits", async ({ page, request, baseURL }) => {
  const unauthorized = await request.post("/api/workspace", {
    headers: { Origin: baseURL! }, data: { action: "demo.tick" },
  });
  expect(unauthorized.status()).toBe(401);
  await page.setViewportSize({ width: 390, height: 844 });
  await signIn(page, "staff@cedar.example");
  await expect(page.getByRole("heading", { name: "Today", exact: true })).toBeVisible();
  await screenshot(page, "today-mobile");
  await page.getByRole("button", { name: "Open navigation", exact: true }).click();
  await navigate(page, "Campaigns");
  await expect(page.getByRole("heading", { name: "Campaigns", exact: true })).toBeVisible();
  await expect(page.getByRole("button", { name: "Run email simulator" })).toHaveCount(0);
  const signedIn = await page.request.post("/api/workspace", { headers: { Origin: baseURL! }, data: { action: "demo.tick" } });
  expect(signedIn.status()).toBe(403);
  expect((await page.request.get("/api/export/contacts")).status()).toBe(403);
  expect((await page.request.get("/api/export/permission-history")).status()).toBe(403);
  expect((await page.request.get("/api/export/deals")).status()).toBe(403);
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(390);
});

test("owner and manager export deal values and optional listing associations", async ({ browser, request, baseURL }) => {
  expect((await request.get("/api/export/deals")).status()).toBe(401);
  for (const email of ["owner@cedar.example", "manager@cedar.example"]) {
    const context = await browser.newContext({ baseURL });
    try {
      const page = await context.newPage();
      await signIn(page, email);
      await expect(page.getByRole("heading", { name: "Today", exact: true })).toBeVisible();
      const response = await page.request.get("/api/export/deals");
      expect(response.status()).toBe(200);
      expect(response.headers()["content-disposition"]).toContain("real-estate-crm-deals.csv");
      const rows = parse(await response.text(), { columns: true }) as Record<string, string>[];
      const linked = rows.find((row) => row.title === "Maple Court buyer search");
      expect(linked).toMatchObject({ stage: "Touring", amount_usd: "8850", owner: "Avery Brooks", pipeline: "buyer",
        listing: "42 Maple Court, Example City, CA", "custom.closing_plan": "Review offer" });
      expect(linked?.contact_id).toMatch(/^[0-9a-f-]{36}$/i);
      expect(linked?.expected_close).toMatch(/^\d{4}-\d{2}-\d{2}$/);
      expect(rows.find((row) => row.title === "First-home search")).toMatchObject({ listing: "", "custom.closing_plan": "" });
    } finally { await context.close(); }
  }
});

test("CSV mapping supports omitted optional columns and excludes duplicates", async ({ page }) => {
  const email = "csv-" + randomUUID().slice(0, 8) + "@cedar.example";
  await signIn(page);
  await expect(page.getByRole("heading", { name: "Today", exact: true })).toBeVisible();
  await navigate(page, "Contacts");
  await page.getByRole("button", { name: "Import CSV" }).click();
  const sheet = page.getByRole("dialog", { name: "Import contacts" });
  await sheet.getByLabel("CSV file").setInputFiles({
    name: "contacts.csv", mimeType: "text/csv", buffer: Buffer.from("Full name,Email address\nMorgan Lee," + email + "\nDuplicate," + email + "\n"),
  });
  await sheet.getByRole("combobox", { name: "name", exact: true }).selectOption({ label: "Full name" });
  await sheet.getByRole("combobox", { name: "email", exact: true }).selectOption({ label: "Email address" });
  await sheet.getByRole("button", { name: "Refresh mapping preview" }).click();
  await expect(sheet.getByText("1 ready to import · 1 skipped")).toBeVisible();
  await screenshot(page, "csv-import");
  await sheet.getByRole("button", { name: "Import ready contacts" }).click();
  await page.getByRole("searchbox").fill(email);
  const imported = page.getByRole("row").filter({ hasText: email });
  await expect(imported).toHaveCount(1);
  await expect(imported.getByText("Not opted in", { exact: true })).toBeVisible();
});

test("a phone-only lead can become a reported deal and export with its custom data", async ({ page }) => {
  test.setTimeout(110_000);
  const name = "Taylor Kim";
  const title = "Homebuyer consultation";
  const source = "Neighborhood referral";
  await signIn(page);
  await expect(page.getByRole("heading", { name: "Today", exact: true })).toBeVisible();
  await navigate(page, "Contacts");
  await page.getByRole("button", { name: "New contact" }).click();
  const form = page.getByRole("dialog", { name: "New contact" });
  await form.getByLabel("Name", { exact: true }).fill(name);
  await form.getByLabel("Phone", { exact: true }).fill("+1 415-555-0180");
  await form.getByRole("combobox", { name: "Owner", exact: true }).selectOption({ label: "Noah Reed" });
  await form.getByLabel("Source", { exact: true }).fill(source);
  await form.getByRole("combobox", { name: "Consultation interest", exact: true }).selectOption({ label: "Consultation" });
  await form.getByRole("button", { name: "Save", exact: true }).click();
  await expect(page.getByRole("row").filter({ hasText: name }).getByText("Phone only")).toBeVisible();
  await page.getByRole("button", { name: "Open " + name }).click();
  await expect(page.getByRole("heading", { name, exact: true })).toBeVisible();
  await expect(page.getByText("Consultation", { exact: true })).toBeVisible();
  await expect(page.getByRole("button", { name: "Record email permission" })).toHaveCount(0);
  await screenshot(page, "contact-fields");

  const csv = await page.request.get("/api/export/contacts");
  expect(csv.ok()).toBe(true);
  expect(csv.headers()["content-disposition"]).toContain("real-estate-crm-contacts.csv");
  const content = await csv.text();
  expect(content).toContain("custom.counseling_interest");
  expect(content.split(/\r?\n/).find((row) => row.includes(name))).toContain("Consultation");

  await navigate(page, "Leads");
  await page.getByRole("button", { name: "New inquiry" }).click();
  const inquiry = page.getByRole("dialog", { name: "New inquiry" });
  await inquiry.getByRole("combobox", { name: "Contact", exact: true }).selectOption({ label: name + " · +1 415-555-0180" });
  await inquiry.getByLabel("Assigned to").selectOption({ label: "Noah Reed" });
  await inquiry.getByLabel("Source").fill(source);
  await inquiry.getByLabel("Inquiry", { exact: true }).fill("We’d like to book a homebuyer consultation and discuss the next steps.");
  await inquiry.getByRole("button", { name: "Save", exact: true }).click();
  const card = page.locator("article").filter({ has: page.getByRole("heading", { name, exact: true }) });
  await expect(card.getByText("Noah Reed")).toBeVisible();
  await screenshot(page, "lead-inbox");
  await card.getByRole("button", { name: "Convert to deal" }).click();
  const conversion = page.getByRole("dialog", { name: "Convert to deal" });
  await conversion.getByLabel("Deal name").fill(title);
  await conversion.getByLabel("Value (USD)").fill("1280");
  await conversion.getByRole("button", { name: "Create deal" }).click();
  await expect(card).toHaveCount(0);
  await page.getByRole("combobox", { name: "Inquiry status", exact: true }).selectOption("Converted");
  await card.getByRole("link", { name: "Open deal" }).click();
  const deal = page.getByRole("dialog", { name: "Edit deal" });
  await expect(deal.getByLabel("Deal name")).toHaveValue(title);
  await expect(deal.getByLabel("Assigned to").locator("option:checked")).toHaveText("Noah Reed");
  await deal.getByRole("combobox", { name: "Stage", exact: true }).selectOption({ label: "Won" });
  await deal.getByRole("button", { name: "Save", exact: true }).click();
  await expect(page.getByRole("status")).toContainText("Deal updated");

  await navigate(page, "Reports");
  await page.getByRole("combobox", { name: "Owner", exact: true }).selectOption({ label: "Noah Reed" });
  const line = page.getByRole("row").filter({ hasText: source });
  await expect(line.getByRole("cell", { name: "100%", exact: true })).toBeVisible();
  await expect(page.getByText("1 won · 0 lost", { exact: true })).toBeVisible();
  await screenshot(page, "sales-reports");
  await page.setViewportSize({ width: 390, height: 844 });
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(390);
});

test("campaign operators can simulate a draft, pause one contact, and inspect results", async ({ page }) => {
  test.setTimeout(95_000);
  await signIn(page);
  await expect(page.getByRole("heading", { name: "Today", exact: true })).toBeVisible();
  await navigate(page, "Campaigns");
  await page.getByRole("button", { name: "Journeys", exact: true }).click();
  await page.locator("article").filter({ has: page.getByRole("heading", { name: "New inquiry follow-up", exact: true }) })
    .getByRole("button", { name: "Open journey" }).click();
  await page.getByRole("button", { name: "Preview path", exact: true }).click();
  const preview = page.getByRole("dialog", { name: "Preview journey path" });
  await preview.getByRole("combobox", { name: "Contact", exact: true }).selectOption({ label: "Jordan Lee · jordan@fieldnote.example" });
  await preview.getByRole("button", { name: "Simulate path" }).click();
  await expect(preview.getByText("Eligible recipient")).toBeVisible();
  await expect(preview.getByText(/Picking this up, Jordan/)).toBeVisible();
  await expect(preview.getByText(/zero enrollments, emails, or tasks/)).toBeVisible();
  await screenshot(page, "journey-preview");
  await preview.getByRole("button", { name: "Close dialog" }).click();

  await page.getByRole("button", { name: "Enrollment history" }).click();
  const history = page.getByRole("dialog", { name: "Enrollment history" });
  await history.getByRole("searchbox").fill("Jordan Lee");
  await history.getByRole("button", { name: "Load enrollments" }).click();
  const jordan = history.getByRole("row").filter({ hasText: "Jordan Lee" });
  await jordan.getByRole("button", { name: "Pause contact" }).click();
  await expect(jordan.getByText("Paused", { exact: false })).toBeVisible();
  await jordan.getByRole("button", { name: "View log" }).click();
  await expect(history.getByRole("heading", { name: "Run log" })).toBeVisible();
  await expect(history.getByText("Staff action", { exact: true })).toBeVisible();
  await screenshot(page, "enrollment-history");
  await jordan.getByRole("button", { name: "Resume contact" }).click();
  await expect(jordan.getByRole("button", { name: "Pause contact" })).toBeVisible();
  await history.getByRole("button", { name: "Close dialog" }).click();

  await page.getByRole("button", { name: "View results" }).click();
  const results = page.getByRole("dialog", { name: "Campaign results" });
  await results.getByRole("button", { name: "Load campaign results" }).click();
  await expect(results.getByText("Provider accepted")).toBeVisible();
  await expect(results.getByText(/Engagement coverage is unavailable/)).toBeVisible();
  await expect(results.getByRole("row").filter({ hasText: "Jordan Lee" }).getByText("Simulated", { exact: true })).toBeVisible();
  await screenshot(page, "campaign-results");
});

test("a mobile open-house visitor becomes a property lead and an approved marketing contact", async ({ page, browser, request }) => {
  test.setTimeout(120_000);
  await signIn(page);
  await page.goto("/workspace/listings");
  await expect(page.getByRole("heading",{name:"Listings",exact:true})).toBeVisible();
  const property = page.locator("article").filter({hasText:"Maple Court bungalow"});
  await screenshot(page,"realtor-listings");
  const checkIn = (await property.getByRole("link",{name:"View check-in"}).getAttribute("href"))!;
  const qr = (await property.getByRole("link",{name:"Download QR"}).getAttribute("href"))!;
  expect((await request.get(qr)).status()).toBe(401);
  const image = await page.request.get(qr);
  expect(image.ok()).toBe(true);
  expect(image.headers()["content-type"]).toContain("image/png");

  const guest = await browser.newPage({viewport:{width:390,height:844}});
  const email = "open-house-" + randomUUID().slice(0,8) + "@cedar.example";
  const guestName = "Jamie Open House " + email.slice(11,17);
  try {
    const origin = new URL(page.url()).origin;
    for (let check = 0; check < 2; check++) {
      await guest.goto(origin + checkIn);
      await expect(guest.getByRole("heading",{name:"Open-house check-in"})).toBeVisible();
      if (!check) await screenshot(guest,"realtor-open-house-mobile",true);
      await guest.getByLabel("Your name").fill(guestName);
      await guest.getByLabel("Email address").fill(email);
      await guest.getByLabel("Visiting as").selectOption("buyer");
      await guest.getByLabel("Working with an agent?").selectOption("yes");
      if (!check) await guest.getByRole("checkbox",{name:/Email me a receipt/}).check();
      await guest.getByRole("button",{name:"Check in",exact:true}).click();
      await expect(guest.getByRole("heading",{name:"You’re checked in"})).toBeVisible();
      await expect(guest.getByRole("heading",{name:"You’re checked in"})).toBeFocused();
    }
    const inquiryLink = (await property.getByRole("link",{name:"View inquiry link"}).getAttribute("href"))!;
    await guest.goto(origin + inquiryLink);
    await guest.getByLabel("Your name").fill(guestName);
    await guest.getByLabel("Email address").fill(email);
    await guest.getByLabel("How can we help?").fill("Would it be possible to tour the home?");
    const nextWeek = new Date(Date.now()+7*86_400_000).toISOString().slice(0,10);
    await guest.getByLabel("Preferred showing time").fill(nextWeek + "T11:00");
    await guest.getByRole("button",{name:"Send inquiry"}).click();
    await expect(guest.getByRole("heading",{name:"Thanks for reaching out"})).toBeVisible();
    await page.goto("/workspace/campaigns");
    await page.getByRole("button",{name:"Run email simulator"}).click();
    const proof = page.getByRole("row").filter({hasText:email}).getByRole("link",{name:"Open demo property confirmation"});
    await expect(proof).toBeVisible();
    await guest.goto((await proof.getAttribute("href"))!);
    await expect(guest.getByRole("heading",{name:"Confirm your property inquiry"})).toBeVisible();
    await guest.getByRole("button",{name:"Confirm property inquiry"}).click();
    await expect(guest.getByRole("heading",{name:"Property association confirmed"})).toBeVisible();
  } finally { await guest.close(); }

  await page.goto("/workspace/leads");
  await page.getByRole("searchbox",{name:"Search inquiries"}).fill(email);
  await expect(page.locator("article").filter({hasText:guestName})).toHaveCount(2);
  const showing = page.locator("article").filter({hasText:"Showing requested"}).filter({hasText:guestName});
  await showing.getByRole("button",{name:"Manage showing"}).click();
  const modal = page.getByRole("dialog",{name:"Manage showing"});
  await modal.getByLabel("Showing status").selectOption("confirmed");
  await modal.getByRole("button",{name:"Save",exact:true}).click();
  await expect(page.getByText("Showing confirmed",{exact:true})).toBeVisible();
  const association = page.locator("article").filter({hasText:"Showing confirmed"}).filter({hasText:guestName});
  await association.getByRole("button",{name:"Verify property association"}).click();
  await page.getByRole("dialog",{name:"Verify property association"}).getByLabel("Evidence reference").fill("Synthetic showing request record");
  await page.getByRole("button",{name:"Record verification"}).click();
  await expect(association.getByText("Manager verified",{exact:true})).toBeVisible();
  await screenshot(page,"realtor-property-verification");

  await page.getByLabel("Inquiry status").selectOption("All");
  const visit = page.locator("article").filter({hasText:"Open-house check-in"}).filter({hasText:guestName});
  await expect(visit.getByText("Working with an agent",{exact:true})).toBeVisible();
  await expect(visit.getByText("Email confirmed",{exact:true})).toBeVisible();
  await visit.getByRole("button",{name:"Convert to deal"}).click();
  const convert = page.getByRole("dialog",{name:"Convert to deal"});
  await convert.getByLabel("Deal name").fill("Maple Court follow-up");
  await convert.getByRole("button",{name:"Create deal"}).click();
  await visit.getByRole("link",{name:"Open deal"}).click();
  await expect(page.getByRole("dialog",{name:"Edit deal"}).getByLabel("Related listing").locator("option:checked")).toContainText("42 Maple Court");
  await page.getByRole("button",{name:"Close dialog"}).click();
  await screenshot(page,"realtor-buyer-pipeline");
  await page.getByRole("button",{name:"Sellers",exact:true}).click();
  await expect(page.getByRole("heading",{name:"Consultation",exact:true})).toBeVisible();
  await screenshot(page,"realtor-seller-pipeline");

  await page.goto("/workspace/contacts");
  await page.getByRole("button",{name:"Import verified opt-ins"}).click();
  const permission = page.getByRole("dialog",{name:"Import verified opt-ins"});
  const date = new Date(Date.now()-86_400_000).toISOString().slice(0,10);
  await permission.getByLabel("Permission CSV").setInputFiles({ name:"permission.csv",mimeType:"text/csv",
    buffer:Buffer.from("email,permission_date,source,evidence_reference\n" + email + "," + date + ",Synthetic training form,QA consent record") });
  await permission.getByRole("button",{name:"Review permission records"}).click();
  await expect(permission.getByText("1 ready")).toBeVisible();
  await screenshot(page,"realtor-permission-preview");
  await permission.getByLabel("I verified the evidence applies to this sender and these updates.").check();
  await permission.getByRole("button",{name:"Approve permission import"}).click();
  await expect(permission).toBeHidden();
  await page.getByRole("searchbox",{name:"Search contacts or tags"}).fill(email);
  await expect(page.getByRole("row").filter({hasText:email})).toContainText("Opted in");
  const permissions = await page.request.get("/api/export/permission-history");
  expect(permissions.ok()).toBe(true);
  expect((await permissions.text()).split(/\r?\n/).find((line) => line.includes(email))).toContain("QA consent record");
  await navigate(page,"Reports");
  await expect(page.getByRole("heading",{name:"Conversion by listing and open house"})).toBeVisible();
  await expect(page.getByRole("row").filter({hasText:"Maple Court bungalow"}).filter({hasText:/Open house ·/})).toContainText("100%");
});

test("closed published events and report drilldowns preserve the inquiry cohort", async ({page}) => {
  const sql = await syntheticDb();
  const fixture = "Drilldown " + randomUUID().slice(0,8);
  let owner: string;
  try {
    const [staff] = await sql`select id from crm.members where role='staff' limit 1`;
    owner = staff.id;
    const [listing] = await sql`insert into crm.listings (title,address,published) values (${fixture},'100 Synthetic Way',true) returning id`;
    const [event] = await sql`insert into crm.open_houses (listing_id,starts_at,ends_at,published)
      values (${listing.id},'2026-02-02T16:00:00Z','2026-02-02T18:00:00Z',true) returning id`;
    for (const [label,createdAt,assigned] of [
      ["Start","2026-02-02T08:00:00Z",null],["End","2026-02-03T07:59:59Z",null],
      ["Outside","2026-02-03T08:00:00Z",null],["Assigned","2026-02-02T20:00:00Z",owner],
    ] as const) {
      const [contact] = await sql`insert into crm.contacts (name,email) values (${fixture+" "+label},${randomUUID()+"@cedar.example"}) returning id`;
      await sql`insert into crm.inquiries (contact_id,message,listing_id,open_house_id,created_at,owner_id,state)
        values (${contact.id},${label},${listing.id},${event.id},${new Date(createdAt)},${assigned},'closed')`;
    }
  } finally { await sql.end(); }
  await signIn(page);
  await page.goto("/workspace/listings");
  const listing = page.locator("article").filter({hasText:fixture});
  await expect(listing.getByText("Closed",{exact:true})).toBeVisible();
  await expect(listing.getByRole("link",{name:"View check-in"})).toHaveCount(0);
  await expect(listing.getByRole("link",{name:"Download QR"})).toHaveCount(0);
  await screenshot(page,"closed-event");
  await listing.getByRole("link",{name:"View attendees"}).click();
  await expect(page.locator("article").filter({hasText:fixture})).toHaveCount(4);
  await page.goto("/workspace/reports");
  for (const [selected,count] of [["unassigned",2],[owner!,1]] as const) {
    await page.getByLabel("From",{exact:true}).fill("2026-02-02");
    await page.getByLabel("Through",{exact:true}).fill("2026-02-02");
    await page.getByLabel("Owner").selectOption(selected);
    const cohort = page.getByRole("row").filter({hasText:fixture}).filter({hasText:/Open house ·/});
    await expect(cohort.getByRole("cell").nth(2)).toHaveText(String(count));
    await cohort.getByRole("link").click();
    await expect(page.getByLabel("Inquiry owner")).toHaveValue(selected);
    await expect(page.locator("article").filter({hasText:fixture})).toHaveCount(count);
    await expect(page.getByText("Inquiry dates: 2026-02-02 through 2026-02-02",{exact:false})).toBeVisible();
    await screenshot(page,"report-inquiry-cohort-"+selected.slice(0,6));
    await page.goto("/workspace/reports");
  }
});

test("delivery review can recover unresolved outcomes older than recent history", async ({page}) => {
  const sql = await syntheticDb();
  const label = "old-review-" + randomUUID().slice(0,8);
  try {
    await sql`insert into crm.outbox (kind,recipient,payload,state,created_at,attempts,first_attempt_at)
      select 'test',${label} || '-' || n || '@cedar.example',jsonb_build_object('subject','Synthetic outcome'),
        'review','2000-01-01T00:00:00Z'::timestamptz+n*interval '1 minute',1,'2000-01-01T00:00:00Z'::timestamptz
      from generate_series(1,26) n`;
    await sql`insert into crm.outbox (kind,recipient,payload,state,created_at)
      select 'test','history-' || n || '@cedar.example',jsonb_build_object('subject','Synthetic history'),'simulated',
        '2001-01-01T00:00:00Z'::timestamptz+n*interval '1 minute' from generate_series(1,501) n`;
  } finally { await sql.end(); }
  await signIn(page,"manager@cedar.example");
  await page.goto("/workspace/campaigns");
  await page.getByRole("button",{name:"Delivery",exact:true}).click();
  await expect(page.getByRole("row").filter({hasText:label})).toHaveCount(0);
  await page.getByRole("button",{name:"Needs review",exact:true}).click();
  await page.getByRole("searchbox",{name:"Search delivery reviews"}).fill(label);
  await page.getByRole("button",{name:"Search",exact:true}).click();
  await expect(page.getByText("26 matching · Page 1",{exact:true})).toBeVisible();
  await page.getByRole("button",{name:"Next",exact:true}).click();
  await expect(page.getByText("26 matching · Page 2",{exact:true})).toBeVisible();
  const oldest = page.getByRole("row").filter({hasText:label+"-1@cedar.example"});
  await expect(oldest).toBeVisible();
  await screenshot(page,"delivery-review-page2");
  await page.setViewportSize({width:390,height:844});
  const deliveryRegion = page.getByRole("region",{name:"Delivery messages"});
  await expect(deliveryRegion).toBeVisible();
  expect(await deliveryRegion.evaluate(element=>element.scrollWidth>element.clientWidth)).toBeTruthy();
  expect(await page.evaluate(()=>document.documentElement.scrollWidth<=window.innerWidth)).toBeTruthy();
  const reviewAction = oldest.getByRole("button",{name:"Review outcome"});
  expect(await reviewAction.evaluate(element=>getComputedStyle(element).whiteSpace==="nowrap" && element.getBoundingClientRect().height<60)).toBeTruthy();
  await reviewAction.scrollIntoViewIfNeeded();
  await expect(reviewAction).toBeInViewport();
  await screenshot(page,"delivery-review-mobile-page2");
  await page.setViewportSize({width:1440,height:920});
  await oldest.getByRole("button",{name:"Review outcome"}).click();
  const dialog = page.getByRole("dialog",{name:"Resolve delivery outcome"});
  await dialog.getByLabel("I checked the provider’s records.").check();
  await dialog.getByRole("button",{name:"Record outcome"}).click();
  await expect(page.getByText("25 matching · Page 1",{exact:true})).toBeVisible();
  await expect(oldest).toHaveCount(0);
});
