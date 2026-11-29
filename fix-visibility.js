require('dotenv').config();
const { Client } = require('pg');

const DRY_RUN = process.env.DRY_RUN !== 'false';
const SSL = process.env.DB_SSL === 'true' ? { rejectUnauthorized: false } : false;
const NEW_DB_URL = process.env.NEW_DATABASE_URL || process.env.DATABASE_URL || 'postgresql://postgres:12345678@127.0.0.1:5433/tasdeeq';

async function run() {
  const db = new Client({ connectionString: NEW_DB_URL, ssl: SSL });
  await db.connect();

  console.log(`MODE: ${DRY_RUN ? 'DRY RUN' : 'LIVE'}\n`);

  // ═══════════════════════════════════════════════════════════
  // FIX 1: Set isConsumer=false on all migrated companies
  // The admin portal filters by isConsumer=false, so migrated
  // companies with isConsumer=true are invisible
  // ═══════════════════════════════════════════════════════════
  console.log('=== FIX 1: Make migrated companies visible in admin ===');

  const { rows: [{ cnt: migConsumerCount }] } = await db.query(`
    SELECT COUNT(DISTINCT c.id)::int AS cnt
    FROM companies c
    JOIN invoices i ON i."companyId" = c.id AND i."invoiceNumber" LIKE 'MIG-BAL-%'
    WHERE c."isConsumer" = true
  `);
  console.log(`Migrated companies with isConsumer=true: ${migConsumerCount}`);

  if (!DRY_RUN) {
    const { rowCount } = await db.query(`
      UPDATE companies c SET "isConsumer" = false
      FROM invoices i
      WHERE i."companyId" = c.id
        AND i."invoiceNumber" LIKE 'MIG-BAL-%'
        AND c."isConsumer" = true
    `);
    console.log(`  Updated: ${rowCount}`);
  } else {
    console.log(`  [DRY] Would update ${migConsumerCount} companies`);
  }

  // ═══════════════════════════════════════════════════════════
  // FIX 2: Corporate Bridge - transfer MIG-BAL-168031 balance
  // User Cbrmpk@gmail.com is linked to "Usman Mushtaq" (pb=-7000)
  // but MIG-BAL-168031 (7500) is on separate "Corporate Bridge" company
  // ═══════════════════════════════════════════════════════════
  console.log('\n=== FIX 2: Corporate Bridge balance transfer ===');

  const usmanId = 'cmwnhyig66a5e8fba5007d2a2';
  const corpBridgeId = 'cmwpdk2yqc071f569dea0bb28';

  const { rows: [usman] } = await db.query(
    `SELECT name, "paidBalance"::numeric AS pb FROM companies WHERE id = $1`, [usmanId]
  );
  const { rows: [corpBridge] } = await db.query(
    `SELECT name, "paidBalance"::numeric AS pb FROM companies WHERE id = $1`, [corpBridgeId]
  );
  const { rows: migInv } = await db.query(
    `SELECT id, "invoiceNumber", "totalAmount"::numeric AS amt FROM invoices
     WHERE "companyId" = $1 AND "invoiceNumber" LIKE 'MIG-BAL-%'`, [corpBridgeId]
  );

  console.log(`  ${usman.name}: pb=${usman.pb}`);
  console.log(`  ${corpBridge.name}: pb=${corpBridge.pb}`);
  console.log(`  MIG-BAL invoice on Corporate Bridge: ${migInv.map(i => `${i.invoiceNumber} (${i.amt})`).join(', ')}`);

  if (migInv.length && !DRY_RUN) {
    for (const inv of migInv) {
      await db.query(`UPDATE invoices SET "companyId" = $1 WHERE id = $2`, [usmanId, inv.id]);
      await db.query(`UPDATE companies SET "paidBalance" = "paidBalance" + $1 WHERE id = $2`, [inv.amt, usmanId]);
      await db.query(`UPDATE companies SET "paidBalance" = "paidBalance" - $1 WHERE id = $2`, [inv.amt, corpBridgeId]);
      console.log(`  Transferred ${inv.invoiceNumber} (Rs.${inv.amt}) -> ${usman.name}`);
    }

    const { rows: [after] } = await db.query(
      `SELECT "paidBalance"::numeric AS pb FROM companies WHERE id = $1`, [usmanId]
    );
    console.log(`  ${usman.name} new balance: ${after.pb} (${+after.pb / 500} units)`);
  } else if (DRY_RUN) {
    console.log(`  [DRY] Would transfer MIG-BAL from Corporate Bridge to Usman Mushtaq`);
  }

  // ═══════════════════════════════════════════════════════════
  // VERIFY
  // ═══════════════════════════════════════════════════════════
  console.log('\n=== VERIFICATION ===');

  const emails = ['admafohsnm2@gmail.com', 'murtazahashmi65@gmail.com', 'Cbrmpk@gmail.com'];
  for (const email of emails) {
    const { rows } = await db.query(`
      SELECT c.id, c.name, c.email, c."isConsumer", c."paidBalance"::numeric AS pb
      FROM companies c WHERE c.email ILIKE $1
    `, [email]);
    for (const r of rows) {
      console.log(`  ${r.email} -> ${r.name}: pb=${r.pb} (${+r.pb/500} units), isConsumer=${r.isConsumer}`);
    }
  }

  // Check Usman Mushtaq too
  const { rows: [usmanAfter] } = await db.query(
    `SELECT name, "paidBalance"::numeric AS pb, "isConsumer" FROM companies WHERE id = $1`, [usmanId]
  );
  console.log(`  Usman Mushtaq (user's linked company): pb=${usmanAfter.pb} (${+usmanAfter.pb/500} units), isConsumer=${usmanAfter.isConsumer}`);

  await db.end();
}

run().catch(e => { console.error(e); process.exit(1); });
