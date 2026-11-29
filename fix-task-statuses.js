require('dotenv').config();
const { Client } = require('pg');

const DRY_RUN = process.env.DRY_RUN !== 'false';
const SSL = process.env.DB_SSL === 'true' ? { rejectUnauthorized: false } : false;
const NEW_DB_URL = process.env.NEW_DATABASE_URL || process.env.DATABASE_URL || 'postgresql://postgres:12345678@127.0.0.1:5433/tasdeeq';
const OLD_DB_URL = process.env.OLD_DATABASE_URL || 'postgresql://postgres:12345678@127.0.0.1:5435/tasdeeq_old';

const STATUS_MAP = {
  approved: 'COMPLETED',
  pending: 'PENDING',
  rejected: 'CANCELLED',
  skipped: 'COMPLETED',
};

async function run() {
  const db = new Client({ connectionString: NEW_DB_URL, ssl: SSL });
  const oldDb = new Client({ connectionString: OLD_DB_URL, ssl: SSL });
  await db.connect();
  await oldDb.connect();

  console.log(`MODE: ${DRY_RUN ? 'DRY RUN' : 'LIVE'}\n`);

  // Step 1: Load old user_worker_employment with statuses, keyed by (user_id, cnic)
  console.log('Loading old worker employment statuses...');
  const { rows: oldData } = await oldDb.query(`
    SELECT uwe.user_id, w.cnic, uwe.cplc_verification_status AS status
    FROM user_worker_employment uwe
    JOIN worker w ON w.id = uwe.worker_id
    WHERE uwe.cplc_verification_status IS NOT NULL
  `);
  console.log(`Old employment records: ${oldData.length}`);

  // Index: { "userId:cnic" -> status }
  const oldStatusMap = {};
  for (const r of oldData) {
    oldStatusMap[`${r.user_id}:${r.cnic}`] = r.status;
  }

  // Step 2a: Load MIG-BAL invoices to map company -> old user ID
  console.log('Loading MIG-BAL company -> old user mapping...');
  const { rows: migInvs } = await db.query(`
    SELECT "companyId", "invoiceNumber"
    FROM invoices WHERE "invoiceNumber" LIKE 'MIG-BAL-%'
  `);
  const companyToOldUsers = {};
  for (const inv of migInvs) {
    const oldId = inv.invoiceNumber.replace('MIG-BAL-', '');
    if (!companyToOldUsers[inv.companyId]) companyToOldUsers[inv.companyId] = [];
    companyToOldUsers[inv.companyId].push(oldId);
  }
  console.log(`Companies with MIG-BAL: ${Object.keys(companyToOldUsers).length}`);

  // Step 2b: Load old user emails to map company email -> old user IDs
  console.log('Loading old user emails for email-based matching...');
  const { decryptIfEncrypted } = require('./utils/decrypt');
  const { rows: oldUsers } = await oldDb.query(`SELECT id, email FROM "user"`);
  const oldUserByEmail = {};
  for (const u of oldUsers) {
    const email = (decryptIfEncrypted(u.email) || u.email || '').trim().toLowerCase();
    if (email && email.includes('@')) {
      if (!oldUserByEmail[email]) oldUserByEmail[email] = [];
      oldUserByEmail[email].push(String(u.id));
    }
  }
  console.log(`Old users with emails: ${Object.keys(oldUserByEmail).length}`);

  // Step 2c: Load new company emails for companies with DRAFT tasks
  const { rows: draftCompanies } = await db.query(`
    SELECT DISTINCT c.id, LOWER(c.email) AS email
    FROM companies c
    JOIN verification_tasks vt ON vt."companyId" = c.id AND vt.status = 'DRAFT'
    WHERE c.email IS NOT NULL
  `);
  for (const co of draftCompanies) {
    if (companyToOldUsers[co.id]) continue;
    if (co.email && oldUserByEmail[co.email]) {
      companyToOldUsers[co.id] = oldUserByEmail[co.email];
    }
  }
  console.log(`After company email match: ${Object.keys(companyToOldUsers).length}`);

  // Step 2d: Match via corporate_users linked user email
  const { rows: cuLinks } = await db.query(`
    SELECT DISTINCT cu."companyId", LOWER(u.email) AS email
    FROM corporate_users cu
    JOIN users u ON u.id = cu."userId"
    JOIN verification_tasks vt ON vt."companyId" = cu."companyId" AND vt.status = 'DRAFT'
    WHERE u.email IS NOT NULL
  `);
  for (const link of cuLinks) {
    if (companyToOldUsers[link.companyId]) continue;
    if (link.email && oldUserByEmail[link.email]) {
      companyToOldUsers[link.companyId] = oldUserByEmail[link.email];
    }
  }
  console.log(`After user email match: ${Object.keys(companyToOldUsers).length}`);

  // Step 3: Load all DRAFT verification tasks with worker CNIC
  console.log('Loading DRAFT verification tasks...');
  const { rows: draftTasks } = await db.query(`
    SELECT vt.id, vt."companyId", w.cnic
    FROM verification_tasks vt
    JOIN workers w ON w.id = vt."workerId"
    WHERE vt.status = 'DRAFT'
  `);
  console.log(`DRAFT tasks: ${draftTasks.length}`);

  // Step 4: Match and build updates
  const updates = { COMPLETED: [], PENDING: [], CANCELLED: [] };
  let matched = 0, noOldUser = 0, noOldStatus = 0;

  for (const task of draftTasks) {
    const oldUserIds = companyToOldUsers[task.companyId];
    if (!oldUserIds) { noOldUser++; continue; }

    let oldStatus = null;
    for (const uid of oldUserIds) {
      oldStatus = oldStatusMap[`${uid}:${task.cnic}`];
      if (oldStatus) break;
    }
    if (!oldStatus) { noOldStatus++; continue; }

    const newStatus = STATUS_MAP[oldStatus];
    if (newStatus && newStatus !== 'DRAFT') {
      updates[newStatus].push(task.id);
      matched++;
    }
  }

  console.log(`\nMatched: ${matched}`);
  console.log(`  -> COMPLETED: ${updates.COMPLETED.length}`);
  console.log(`  -> PENDING: ${updates.PENDING.length}`);
  console.log(`  -> CANCELLED: ${updates.CANCELLED.length}`);
  console.log(`No old user (no MIG-BAL): ${noOldUser}`);
  console.log(`No old status match: ${noOldStatus}`);

  if (!DRY_RUN) {
    console.log('\nApplying updates...');
    let totalUpdated = 0;

    for (const [status, ids] of Object.entries(updates)) {
      if (!ids.length) continue;

      // Batch update in chunks of 5000
      for (let i = 0; i < ids.length; i += 5000) {
        const batch = ids.slice(i, i + 5000);
        const placeholders = batch.map((_, j) => `$${j + 2}`).join(',');
        const { rowCount } = await db.query(
          `UPDATE verification_tasks SET status = $1, "updatedAt" = NOW() WHERE id IN (${placeholders}) AND status = 'DRAFT'`,
          [status, ...batch]
        );
        totalUpdated += rowCount;
        if ((i + 5000) % 25000 < 5000) {
          console.log(`  ${status}: ${Math.min(i + 5000, ids.length)}/${ids.length}`);
        }
      }
      console.log(`  ${status}: done (${ids.length})`);
    }

    console.log(`\n════════════════════════════════════════════════════════════`);
    console.log(`SUMMARY`);
    console.log(`════════════════════════════════════════════════════════════`);
    console.log(`  Total tasks updated: ${totalUpdated}`);
    console.log(`  COMPLETED: ${updates.COMPLETED.length}`);
    console.log(`  PENDING: ${updates.PENDING.length}`);
    console.log(`  CANCELLED: ${updates.CANCELLED.length}`);
    console.log(`  Unmatched (no MIG-BAL): ${noOldUser}`);
    console.log(`  Unmatched (no old status): ${noOldStatus}`);
  } else {
    console.log(`\n[DRY] Would update ${matched} tasks`);
  }

  await oldDb.end();
  await db.end();
}

run().catch(e => { console.error(e); process.exit(1); });
