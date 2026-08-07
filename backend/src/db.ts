import postgres from 'postgres';
import { config } from './config.js';

export const sql = postgres(config.DATABASE_URL, {
  max: config.NODE_ENV === 'test' ? 2 : 10,
  idle_timeout: 20,
  connect_timeout: 10,
  transform: postgres.camel
});

export async function closeDatabase(): Promise<void> {
  await sql.end({ timeout: 5 });
}
