require('dotenv').config();
const { Client } = require('pg');

const DRY_RUN = process.env.DRY_RUN !== 'false';
const SSL = process.env.DB_SSL === 'true' ? { rejectUnauthorized: false } : false;
const NEW_DB_URL = process.env.NEW_DATABASE_URL || process.env.DATABASE_URL || 'postgresql://postgres:12345678@127.0.0.1:5433/tasdeeq';

async function run() {
  const db = new Client({ connectionString: NEW_DB_URL, ssl: SSL });
  await db.connect();

  console.log(`MODE: ${DRY_RUN ? 'DRY RUN' : 'LIVE'}\n`);

  // Step 1: Find all companies with MIG-BAL invoices and balance
  console.log('Finding companies with MIG-BAL invoices...');
  const { rows: migBalCompanies } = await db.query(`
    SELECT c.id, LOWER(c.email) AS email, c."paidBalance"::numeric AS pb,
      i.id AS inv_id, i."totalAmount"::numeric AS amt, i."invoiceNumber", c.name
    FROM companies c
    JOIN invoices i ON i."companyId" = c.id AND i."invoiceNumber" LIKE 'MIG-BAL-%'
    WHERE c.email IS NOT NULL AND c."paidBalance" > 0
  `);
  console.log(`Companies with MIG-BAL and balance: ${migBalCompanies.length}`);

  // Index by email
  const migBalByEmail = {};
  for (const m of migBalCompanies) {
    if (!migBalByEmail[m.email]) migBalByEmail[m.email] = [];
    migBalByEmail[m.email].push(m);
  }

  // Step 2: Find companies with tasks but zero balance, check if duplicate email has MIG-BAL
  console.log('Finding task companies with zero balance...');
  const { rows: taskCompanies } = await db.query(`
    SELECT c.id, c.name, LOWER(c.email) AS email,
      (SELECT COUNT(*)::int FROM verification_tasks vt WHERE vt."companyId" = c.id) AS tasks
    FROM companies c
    WHERE c."paidBalance" = 0
      AND c.email IS NOT NULL AND c.email != ''
      AND (SELECT COUNT(*) FROM verification_tasks vt WHERE vt."companyId" = c.id) > 0
  `);

  // Filter to only those whose email has a MIG-BAL duplicate
  const filtered = taskCompanies.filter(tc => {
    const dups = migBalByEmail[tc.email];
    return dups && dups.some(d => d.id !== tc.id);
  });

  console.log(`Companies with tasks but no balance (dup has MIG-BAL): ${filtered.length}`);

  const transfers = [];
  for (const tc of filtered) {
    const dups = migBalByEmail[tc.email].filter(d => d.id !== tc.id);
    if (dups.length) {
      const d = dups[0];
      transfers.push({
        target_id: tc.id, target_name: tc.name, target_tasks: tc.tasks,
        source_id: d.id, source_name: d.name,
        inv_id: d.inv_id, inv_num: d.invoiceNumber,
        amount: +d.amt, source_pb: +d.pb,
        email: tc.email,
      });
    }
  }

  const totalBal = transfers.reduce((s, t) => s + t.amount, 0);
  console.log(`Transfers to execute: ${transfers.length}`);
  console.log(`Total balance to move: Rs. ${totalBal.toLocaleString()}\n`);

  console.log('Top 10:');
  transfers.sort((a, b) => b.target_tasks - a.target_tasks);
  transfers.slice(0, 10).forEach(t => {
    console.log(`  ${t.target_name} (${t.target_tasks} tasks) <- Rs.${t.amount} from ${t.source_name}`);
  });

  if (!DRY_RUN) {
    await db.query('BEGIN');
    let count = 0;

    for (const t of transfers) {
      // Move MIG-BAL invoice to the company with tasks
      await db.query(`UPDATE invoices SET "companyId" = $1 WHERE id = $2`, [t.target_id, t.inv_id]);
      // Transfer balance
      await db.query(`UPDATE companies SET "paidBalance" = "paidBalance" + $1 WHERE id = $2`, [t.amount, t.target_id]);
      await db.query(`UPDATE companies SET "paidBalance" = "paidBalance" - $1 WHERE id = $2`, [t.amount, t.source_id]);
      // Clear email on the now-empty source company to avoid confusion
      await db.query(`UPDATE companies SET email = NULL WHERE id = $1 AND "paidBalance" <= 0`, [t.source_id]);
      count++;
    }

    await db.query('COMMIT');

    console.log(`\n════════════════════════════════════════════════════════════`);
    console.log(`SUMMARY`);
    console.log(`════════════════════════════════════════════════════════════`);
    console.log(`  Balance transfers completed: ${count}`);
    console.log(`  Total balance transferred: Rs. ${totalBal.toLocaleString()}`);
  } else {
    console.log(`\n[DRY] Would transfer ${transfers.length} balances (Rs. ${totalBal.toLocaleString()})`);
  }

  await db.end();
}

run().catch(e => { console.error(e); process.exit(1); });
