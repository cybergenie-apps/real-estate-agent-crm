import postgres from "postgres";
import { requireLocalDemo } from "./config";

let connection: ReturnType<typeof postgres> | undefined;
export function database() {
  requireLocalDemo();
  const url = process.env.DATABASE_URL;
  if (!url) throw new Error("DATABASE_URL is required.");
  connection ??= postgres(url, { prepare: false, max: 4, idle_timeout: 15, connect_timeout: 8 });
  return connection;
}
export type Tx = postgres.TransactionSql;
export const transaction = <T>(run: (sql: Tx) => Promise<T>) => database().begin(run);

export async function lockWorkspace(sql: Tx) {
  await sql`select pg_advisory_xact_lock(218414906)`;
}
