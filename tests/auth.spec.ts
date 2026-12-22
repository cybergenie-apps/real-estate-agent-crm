import { test, expect, type BrowserContext } from "@playwright/test";
import { createChunks } from "@supabase/ssr";
import postgres from "postgres";
import { demoMode } from "../lib/config";

const sessionCookie = /^sb-.*-auth-token(?:\.\d+)?$/;

async function expireSession(context:BrowserContext) {
  const original = (await context.cookies()).filter(cookie => sessionCookie.test(cookie.name)).sort((a,b) => a.name.localeCompare(b.name));
  expect(original.length).toBeGreaterThan(0);
  const encoded = original.map(cookie => cookie.value).join("");
  expect(encoded.startsWith("base64-")).toBeTruthy();
  const stored = JSON.parse(Buffer.from(encoded.slice(7),"base64url").toString("utf8"));
  stored.expires_at = Math.floor(Date.now()/1000)-60;
  const key = original[0].name.replace(/\.\d+$/,"");
  await context.clearCookies({name:sessionCookie});
  const {name:unusedName,value:unusedValue,...attributes} = original[0];
  void unusedName; void unusedValue;
  await context.addCookies(createChunks(key,"base64-"+Buffer.from(JSON.stringify(stored)).toString("base64url")).map(chunk => ({...attributes,...chunk})));
}

async function expectRefreshedSession(context:BrowserContext) {
  const renewed = (await context.cookies()).filter(cookie => sessionCookie.test(cookie.name)).sort((a,b)=>a.name.localeCompare(b.name));
  expect(renewed.length).toBeGreaterThan(0);
  expect(renewed.every(cookie=>cookie.httpOnly && cookie.sameSite==="Lax")).toBeTruthy();
  const renewedSession = JSON.parse(Buffer.from(renewed.map(cookie=>cookie.value).join("").slice(7),"base64url").toString("utf8"));
  expect(renewedSession.expires_at > Date.now()/1000).toBeTruthy();
}

test("server sessions refresh, enforce membership and report failed sign-out",async ({page,context,baseURL}) => {
  process.loadEnvFile(".env.local");
  if (!demoMode()) throw new Error("Use an isolated synthetic workspace.");
  await page.goto("/sign-in");
  await page.getByLabel("Email address").fill("manager@cedar.example");
  await page.getByLabel("Password").fill("Cedar-demo-only-2026");
  const login = page.waitForResponse(response => response.url().endsWith("/auth/session") && response.request().method()==="POST");
  await page.getByRole("button",{name:"Sign in",exact:true}).click();
  expect((await login).headers()["cache-control"]).toContain("no-store");
  await expect(page).toHaveURL(/workspace\/today/);
  const original = (await context.cookies()).filter(cookie => sessionCookie.test(cookie.name)).sort((a,b) => a.name.localeCompare(b.name));
  expect(original.length).toBeGreaterThan(0);
  expect(original.every(cookie => cookie.httpOnly && cookie.sameSite === "Lax")).toBeTruthy();
  expect(await page.evaluate(() => !document.cookie.includes("-auth-token"))).toBeTruthy();

  // Expire only the local session metadata to exercise both server route and proxy refresh.
  await expireSession(context);
  const apiFailure = await page.request.get("/api/export/unknown");
  expect(apiFailure.status()).toBe(404);
  expect(apiFailure.headers()["cache-control"]).toContain("no-store");
  await expectRefreshedSession(context);
  await expireSession(context);
  const refreshed = await page.goto("/workspace/today");
  expect(refreshed?.headers()["cache-control"]).toContain("no-store");
  await expect(page.getByRole("heading",{name:"Today",exact:true})).toBeVisible();
  await expectRefreshedSession(context);

  const sql = postgres(process.env.DATABASE_URL!,{max:1});
  try {
    await sql`update crm.members set active=false where role='manager' and name='Morgan Flores'`;
    expect((await page.request.get("/api/export/deals")).status()).toBe(401);
    await page.goto("/workspace/today");
    await expect(page).toHaveURL(/sign-in/);
  } finally {
    await sql`update crm.members set active=true where role='manager' and name='Morgan Flores'`;
    await sql.end();
  }
  await page.goto("/workspace/today");
  await expect(page.getByRole("heading",{name:"Today",exact:true})).toBeVisible();
  const intercept = "**/auth/session";
  await page.route(intercept,route=>route.request().method()==="DELETE"
    ? route.fulfill({status:503,json:{error:"Could not sign out. Try again."}}) : route.continue());
  await page.getByRole("button",{name:"Sign out"}).click();
  await expect(page.getByText("Could not sign out. Try again.",{exact:true})).toBeVisible();
  await expect(page).toHaveURL(/workspace\/today/);
  await page.unroute(intercept);
  const logout = page.waitForResponse(response=>response.url().endsWith("/auth/session") && response.request().method()==="DELETE");
  await page.getByRole("button",{name:"Sign out"}).click();
  const response = await logout;
  expect(response.ok()).toBeTruthy();
  expect(response.headers()["cache-control"]).toContain("no-store");
  await expect(page).toHaveURL(/sign-in/);
  expect((await context.cookies()).filter(cookie=>sessionCookie.test(cookie.name)).length).toBe(0);
  expect((await page.request.post("/api/workspace",{headers:{Origin:baseURL!},data:{action:"outbox.reviews"}})).status()).toBe(401);
});

test("OAuth initiation retains server-side PKCE and safe callback recovery",async ({request,baseURL,context}) => {
  const init = await context.request.post("/auth/oauth",{headers:{Origin:baseURL!},maxRedirects:0});
  expect(init.status()).toBe(303);
  expect(init.headers()["cache-control"]).toContain("no-store");
  const destination = new URL(init.headers().location);
  if (process.env.GOOGLE_SIGN_IN_ENABLED === "true") {
    expect(destination.pathname).toBe("/auth/v1/authorize");
    expect(destination.searchParams.get("provider")).toBe("google");
    expect(destination.searchParams.get("redirect_to")).toBe(baseURL+"/auth/callback");
    expect(destination.searchParams.get("code_challenge_method")?.toLowerCase()).toBe("s256");
    const verifier = (await context.cookies()).filter(cookie=>cookie.name.endsWith("-code-verifier"));
    expect(verifier.length).toBeGreaterThan(0);
    expect(verifier.every(cookie=>cookie.httpOnly && cookie.sameSite==="Lax")).toBeTruthy();
    const rejected = await context.request.get("/auth/callback?code=synthetic-rejected-code",{maxRedirects:0});
    expect(rejected.status()).toBe(303);
    expect(rejected.headers()["cache-control"]).toContain("no-store");
    expect(new URL(rejected.headers().location).searchParams.get("error")).toBe("oauth");
  } else {
    expect(destination.pathname).toBe("/sign-in");
  }
  const callback = await request.get("/auth/callback",{maxRedirects:0});
  expect(callback.status()).toBe(303);
  expect(callback.headers()["cache-control"]).toContain("no-store");
  expect(new URL(callback.headers().location).pathname).toBe("/sign-in");
});
