require('dotenv').config();
const { Client } = require('pg');

const NEW_DB_URL = 'postgresql://postgres:12345678@127.0.0.1:5433/tasdeeq';

async function run() {
  const db = new Client({ connectionString: NEW_DB_URL });
  await db.connect();

  console.log('Cleaning up migrated-* users...');

  // Remove all FK references first
  const tables = [
    { table: 'corporate_users', col: 'userId' },
    { table: 'accounts', col: 'userId' },
    { table: 'sessions', col: 'userId' },
    { table: 'device_tokens', col: 'userId' },
    { table: 'notifications', col: 'userId' },
    { table: 'web_push_subscriptions', col: 'userId' },
    { table: 'cplc_users', col: 'userId' },
  ];

  for (const { table, col } of tables) {
    const { rowCount } = await db.query(`
      DELETE FROM "${table}" t
      USING users u
      WHERE u.id = t."${col}" AND u.email LIKE 'migrated-%@consumer.tasdeeq.app'
    `);
    if (rowCount > 0) console.log(`  ${table}: deleted ${rowCount}`);
  }

  // Nullify assignedToId on verification_tasks (don't delete tasks)
  const { rowCount: nullified } = await db.query(`
    UPDATE verification_tasks vt SET "assignedToId" = NULL
    FROM users u
    WHERE u.id = vt."assignedToId" AND u.email LIKE 'migrated-%@consumer.tasdeeq.app'
  `);
  if (nullified > 0) console.log(`  verification_tasks.assignedToId nullified: ${nullified}`);

  // Nullify reviewerId on cplc_verification_reviews
  const { rowCount: revNull } = await db.query(`
    UPDATE cplc_verification_reviews vr SET "reviewerId" = NULL
    FROM users u
    WHERE u.id = vr."reviewerId" AND u.email LIKE 'migrated-%@consumer.tasdeeq.app'
  `);
  if (revNull > 0) console.log(`  cplc_verification_reviews.reviewerId nullified: ${revNull}`);

  // Now delete users
  console.log('  Deleting users...');
  const { rowCount: deleted } = await db.query(`
    DELETE FROM users WHERE email LIKE 'migrated-%@consumer.tasdeeq.app'
  `);
  console.log(`  Deleted migrated-* users: ${deleted}`);

  // Verify
  const { rows: [{ remaining }] } = await db.query(
    `SELECT COUNT(*)::int as remaining FROM users WHERE email LIKE 'migrated-%@consumer.tasdeeq.app'`
  );
  console.log(`\nRemaining migrated-* users: ${remaining}`);

  await db.end();
}

run().catch(e => { console.error(e); process.exit(1); });
