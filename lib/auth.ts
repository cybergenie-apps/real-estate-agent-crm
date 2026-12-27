import { createServerClient } from "@supabase/ssr";
import { cookies } from "next/headers";
import { database } from "./db";
import { supabaseAuthSettings, UserError } from "./config";

export type Member = { id: string; name: string; role: "owner" | "manager" | "staff" };

export async function authClient() {
  const settings = supabaseAuthSettings();
  if (!settings) throw new UserError("Complete the Supabase setup before signing in.", 503);
  const jar = await cookies();
  return createServerClient(settings.url, settings.key, {
    cookies: {
      getAll: () => jar.getAll(),
      setAll: (items) => {
        try { items.forEach(({ name, value, options }) => jar.set(name, value, options)); }
        catch { /* Server components read cookies. Proxy refreshes them. */ }
      },
    },
  });
}

export async function currentMember() {
  if (!supabaseAuthSettings()) return null;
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
