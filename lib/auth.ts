import { createServerClient } from "@supabase/ssr";
import { cookies } from "next/headers";
import { database } from "./db";
import { authCookieOptions, UserError } from "./config";

export type Member = { id: string; name: string; role: "owner" | "manager" | "staff" };

export async function authClient() {
  const url = process.env.NEXT_PUBLIC_SUPABASE_URL;
  const key = process.env.NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY;
  if (!url || !key) throw new UserError("Complete the Supabase setup before signing in.", 503);
  const jar = await cookies();
  return createServerClient(url, key, {
    cookieOptions:authCookieOptions(),
    cookies: {
      getAll: () => jar.getAll(),
      setAll: (items) => {
        try { items.forEach(({ name, value, options }) => jar.set(name, value, options)); }
        catch { /* Server components read cookies. Proxy refreshes them. */ }
      },
    },
  });
}

export async function signOutSession(auth:Pick<Awaited<ReturnType<typeof authClient>>["auth"],"signOut">) {
  const {error} = await auth.signOut();
  if (error) throw new UserError("Could not sign out. Try again.",503);
}

export async function currentMember() {
  if (!process.env.NEXT_PUBLIC_SUPABASE_URL || !process.env.NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY) return null;
  const auth = await authClient();
  const { data, error } = await auth.auth.getUser();
  if (error || !data.user) return null;
  const sql = database();
  const [member] = await sql<Member[]>`select id, name, role from crm.members where id = ${data.user.id} and active`;
  return member ?? null;
}

export async function requireMember() {
  const member = await currentMember();
  if (!member) throw new UserError("Sign in to a workspace account.", 401);
  return member;
}

export function requireManager(member: Member) {
  if (member.role === "staff") throw new UserError("An owner or manager must approve this action.", 403);
}

export function requireOwner(member: Member) {
  if (member.role !== "owner") throw new UserError("Only the owner can manage access.", 403);
}
