import { sql } from '../src/db.js';

async function main() {
  const r = await sql`DELETE FROM sessions WHERE user_id = '820f37c2-19a6-4f16-a542-5c03fcda89b9'`;
  console.log(`Cleared ${r.count} session(s) for enterprise user`);
  process.exit(0);
}
main().catch(e => { console.error(e); process.exit(1); });