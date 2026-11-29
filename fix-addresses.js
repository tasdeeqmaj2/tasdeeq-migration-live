require('dotenv').config();
const { Client } = require('pg');
const { decryptIfEncrypted } = require('./utils/decrypt');

const DRY_RUN = process.env.DRY_RUN !== 'false';
const SSL = process.env.DB_SSL === 'true' ? { rejectUnauthorized: false } : false;
const NEW_DB_URL = process.env.NEW_DATABASE_URL || process.env.DATABASE_URL || 'postgresql://postgres:12345678@127.0.0.1:5433/tasdeeq';
const OLD_DB_URL = process.env.OLD_DATABASE_URL || 'postgresql://postgres:12345678@127.0.0.1:5435/tasdeeq_old';

async function run() {
  const db = new Client({ connectionString: NEW_DB_URL, ssl: SSL });
  const oldDb = new Client({ connectionString: OLD_DB_URL, ssl: SSL });
  await db.connect();
  await oldDb.connect();

  console.log(`MODE: ${DRY_RUN ? 'DRY RUN' : 'LIVE'}\n`);

  // Step 1: Load old addresses keyed by (user_id, cnic)
  console.log('Loading old worker addresses...');
  const { rows: oldData } = await oldDb.query(`
    SELECT uwe.user_id, w.cnic, uwe.address, uwe.city
    FROM user_worker_employment uwe
    JOIN worker w ON w.id = uwe.worker_id
    WHERE uwe.address IS NOT NULL AND uwe.address != ''
  `);
  console.log(`Old employment records with addresses: ${oldData.length}`);

  const oldAddrMap = {};
  for (const r of oldData) {
    const addr = [r.address, r.city].filter(Boolean).join(', ');
    if (addr) oldAddrMap[`${r.user_id}:${r.cnic}`] = addr;
  }

  // Step 2: Map companies to old user IDs (MIG-BAL + email matching)
  console.log('Loading company -> old user mapping...');
  const { rows: migInvs } = await db.query(`
    SELECT "companyId", "invoiceNumber" FROM invoices WHERE "invoiceNumber" LIKE 'MIG-BAL-%'
  `);
  const companyToOldUsers = {};
  for (const inv of migInvs) {
    const oldId = inv.invoiceNumber.replace('MIG-BAL-', '');
    if (!companyToOldUsers[inv.companyId]) companyToOldUsers[inv.companyId] = [];
    companyToOldUsers[inv.companyId].push(oldId);
  }

  // Email-based matching
  const { rows: oldUsers } = await oldDb.query(`SELECT id, email FROM "user"`);
  const oldUserByEmail = {};
  for (const u of oldUsers) {
    const email = (decryptIfEncrypted(u.email) || u.email || '').trim().toLowerCase();
    if (email && email.includes('@')) {
      if (!oldUserByEmail[email]) oldUserByEmail[email] = [];
      oldUserByEmail[email].push(String(u.id));
    }
  }

  const { rows: companies } = await db.query(`SELECT id, LOWER(email) AS email FROM companies WHERE email IS NOT NULL`);
  for (const co of companies) {
    if (companyToOldUsers[co.id]) continue;
    if (co.email && oldUserByEmail[co.email]) {
      companyToOldUsers[co.id] = oldUserByEmail[co.email];
    }
  }

  // User email matching
  const { rows: cuLinks } = await db.query(`
    SELECT DISTINCT cu."companyId", LOWER(u.email) AS email
    FROM corporate_users cu JOIN users u ON u.id = cu."userId"
    WHERE u.email IS NOT NULL
  `);
  for (const link of cuLinks) {
    if (companyToOldUsers[link.companyId]) continue;
    if (link.email && oldUserByEmail[link.email]) {
      companyToOldUsers[link.companyId] = oldUserByEmail[link.email];
    }
  }
  console.log(`Companies mapped: ${Object.keys(companyToOldUsers).length}`);

  // Step 3: Load forms with Unknown address + their worker CNIC and company
  console.log('Loading forms with Unknown address...');
  const { rows: unknownForms } = await db.query(`
    SELECT cvf.id, cvf."taskId", vt."companyId", w.cnic
    FROM criminal_verification_forms cvf
    JOIN verification_tasks vt ON vt.id = cvf."taskId"
    JOIN workers w ON w.id = vt."workerId"
    WHERE cvf."currentAddress" = 'Unknown'
  `);
  console.log(`Forms with Unknown address: ${unknownForms.length}`);

  // Step 4: Match and build updates
  let matched = 0, noOldUser = 0, noAddr = 0;
  const updates = []; // [{id, address}]

  for (const form of unknownForms) {
    const oldUserIds = companyToOldUsers[form.companyId];
    if (!oldUserIds) { noOldUser++; continue; }

    let addr = null;
    for (const uid of oldUserIds) {
      addr = oldAddrMap[`${uid}:${form.cnic}`];
      if (addr) break;
    }
    if (!addr) { noAddr++; continue; }

    updates.push({ id: form.id, address: addr });
    matched++;
  }

  console.log(`\nMatched: ${matched}`);
  console.log(`No old user mapping: ${noOldUser}`);
  console.log(`No address in old data: ${noAddr}`);

  if (!DRY_RUN) {
    console.log('\nApplying updates...');

    // Use temp table for bulk update
    await db.query(`CREATE TEMP TABLE _addr_fix (id text, addr text)`);

    for (let i = 0; i < updates.length; i += 5000) {
      const batch = updates.slice(i, i + 5000);
      const vals = batch.map((_, j) => `($${j * 2 + 1}, $${j * 2 + 2})`).join(',');
      const params = batch.flatMap(u => [u.id, u.address]);
      await db.query(`INSERT INTO _addr_fix (id, addr) VALUES ${vals}`, params);
      if ((i + 5000) % 25000 < 5000) console.log(`  Loaded: ${Math.min(i + 5000, updates.length)}/${updates.length}`);
    }

    const { rowCount } = await db.query(`
      UPDATE criminal_verification_forms cvf
      SET "currentAddress" = af.addr, "permanentAddress" = af.addr, "updatedAt" = NOW()
      FROM _addr_fix af
      WHERE cvf.id = af.id AND cvf."currentAddress" = 'Unknown'
    `);

    await db.query(`DROP TABLE _addr_fix`);

    console.log(`\n════════════════════════════════════════════════════════════`);
    console.log(`SUMMARY`);
    console.log(`════════════════════════════════════════════════════════════`);
    console.log(`  Addresses updated: ${rowCount}`);
    console.log(`  No old user mapping: ${noOldUser}`);
    console.log(`  No address in old data: ${noAddr}`);
  } else {
    console.log(`\n[DRY] Would update ${matched} addresses`);
  }

  await oldDb.end();
  await db.end();
}

run().catch(e => { console.error(e); process.exit(1); });
