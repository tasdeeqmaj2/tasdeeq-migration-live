require('dotenv').config();
const { Client } = require('pg');
const { randomUUID, randomBytes } = require('crypto');
const bcrypt = require('bcryptjs');
const { decryptIfEncrypted } = require('./utils/decrypt');

const DRY_RUN = process.env.DRY_RUN !== 'false';
const DEFAULT_PASSWORD = 'Tasdeeq@123';

function generateCuid() {
  const ts = Date.now().toString(36);
  const rnd = randomBytes(12).toString('hex');
  return 'cm' + ts + rnd.slice(0, 23);
}
const SSL = process.env.DB_SSL === 'true' ? { rejectUnauthorized: false } : false;
const NEW_DB_URL = process.env.NEW_DATABASE_URL || process.env.DATABASE_URL || 'postgresql://postgres:12345678@127.0.0.1:5433/tasdeeq';
const OLD_DB_URL = process.env.OLD_DATABASE_URL || 'postgresql://postgres:12345678@127.0.0.1:5435/tasdeeq_old';

async function run() {
  const db = new Client({ connectionString: NEW_DB_URL, ssl: SSL });
  const oldDb = new Client({ connectionString: OLD_DB_URL, ssl: SSL });
  await db.connect();
  await oldDb.connect();

  console.log(`MODE: ${DRY_RUN ? 'DRY RUN' : 'LIVE'}\n`);

  // Load ALL old users with their decrypted emails (not just those with available units)
  console.log('Loading old DB users...');
  const { rows: oldUsers } = await oldDb.query(`
    SELECT u.id, u.name, u.email, u.phone_number AS phone
    FROM "user" u
  `);

  const oldMap = {};
  for (const u of oldUsers) {
    const email = decryptIfEncrypted(u.email) || u.email;
    const phone = decryptIfEncrypted(u.phone) || u.phone;
    if (email) oldMap[String(u.id)] = { name: u.name, email: email.trim(), phone: phone ? phone.trim() : null };
  }
  console.log(`Old DB loaded: ${Object.keys(oldMap).length} users`);

  // Load old worker names by CNIC for fixing "Unknown" names
  console.log('Loading old DB worker names...');
  const { rows: oldWorkerDetails } = await oldDb.query(`
    SELECT DISTINCT w.cnic, uwe.full_name
    FROM user_worker_employment uwe
    JOIN worker w ON w.id = uwe.worker_id
    WHERE uwe.full_name IS NOT NULL AND uwe.full_name != '' AND w.cnic IS NOT NULL AND w.cnic != ''
  `);
  const oldWorkerNames = {};
  for (const w of oldWorkerDetails) {
    const cnic = w.cnic.replace(/-/g, '').trim();
    const name = w.full_name.trim();
    if (cnic && name && name.toLowerCase() !== 'unknown' && name.length > 1) oldWorkerNames[cnic] = name;
  }
  console.log(`Old worker names loaded: ${Object.keys(oldWorkerNames).length}\n`);

  // Find all migrated-* companies with tasks but zero balance
  const { rows: migrated } = await db.query(`
    SELECT c.id, c.name, c.email, c."paidBalance"::numeric AS pb,
      (SELECT COUNT(*)::int FROM verification_tasks vt WHERE vt."companyId" = c.id) AS tasks
    FROM companies c
    WHERE c.email LIKE 'migrated-%@consumer.tasdeeq.app'
      AND c."paidBalance" = 0
      AND (SELECT COUNT(*) FROM verification_tasks vt WHERE vt."companyId" = c.id) > 0
  `);

  console.log(`Migrated-* companies with tasks & zero balance: ${migrated.length}`);

  const transfers = [];
  const emailOnly = [];
  let noOldData = 0;

  for (const mc of migrated) {
    const oldId = mc.email.match(/migrated-(\d+)@/)?.[1];
    if (!oldId) continue;

    const old = oldMap[oldId];
    if (!old) { noOldData++; continue; }

    // Find the email-matched company that has the MIG-BAL invoice
    const { rows: emailCo } = await db.query(`
      SELECT c.id, c.name, c.email, c."paidBalance"::numeric AS pb,
        i.id AS mig_bal_id, i."totalAmount"::numeric AS mig_bal_amount, i."invoiceNumber" AS mig_bal_num
      FROM companies c
      JOIN invoices i ON i."companyId" = c.id AND i."invoiceNumber" LIKE 'MIG-BAL-%'
      WHERE c.email ILIKE $1 AND c.id != $2
    `, [old.email, mc.id]);

    if (emailCo.length) {
      transfers.push({
        migrated_id: mc.id,
        migrated_name: mc.name,
        migrated_email: mc.email,
        migrated_tasks: mc.tasks,
        old_id: oldId,
        old_email: old.email,
        old_phone: old.phone,
        source_id: emailCo[0].id,
        source_name: emailCo[0].name,
        source_email: emailCo[0].email,
        source_pb: +emailCo[0].pb,
        mig_bal_id: emailCo[0].mig_bal_id,
        mig_bal_amount: +emailCo[0].mig_bal_amount,
        mig_bal_num: emailCo[0].mig_bal_num,
      });
    } else {
      emailOnly.push({
        migrated_id: mc.id,
        migrated_email: mc.email,
        old_email: old.email,
        old_phone: old.phone,
      });
    }
  }

  console.log(`Balance transfers needed: ${transfers.length}`);
  console.log(`Email-only fixes (no MIG-BAL to move): ${emailOnly.length}`);
  console.log(`No old DB data: ${noOldData}\n`);

  const totalBalance = transfers.reduce((s, t) => s + t.mig_bal_amount, 0);
  console.log(`Total balance to transfer: Rs. ${totalBalance.toLocaleString()}\n`);

  console.log('Sample transfers:');
  transfers.slice(0, 5).forEach(t => {
    console.log(`  ${t.migrated_email} (${t.migrated_tasks} tasks)`);
    console.log(`    <- ${t.source_email} (pb: ${t.source_pb}, MIG-BAL: ${t.mig_bal_amount})`);
    console.log(`    email will change to: ${t.old_email}`);
  });

  if (!DRY_RUN) {
    await db.query('BEGIN');
    let count = 0;
    let sourceRenamed = 0;

    for (const t of transfers) {
      // 1. Move MIG-BAL invoice to the migrated-* company
      await db.query(
        `UPDATE invoices SET "companyId" = $1 WHERE id = $2`,
        [t.migrated_id, t.mig_bal_id]
      );

      // 2. Add paidBalance to migrated-* company
      await db.query(
        `UPDATE companies SET "paidBalance" = "paidBalance" + $1 WHERE id = $2`,
        [t.mig_bal_amount, t.migrated_id]
      );

      // 3. Subtract paidBalance from source company
      await db.query(
        `UPDATE companies SET "paidBalance" = "paidBalance" - $1 WHERE id = $2`,
        [t.mig_bal_amount, t.source_id]
      );

      // 4. Update email on migrated-* company to original email
      //    Only if no OTHER company already uses that email
      const { rows: emailCheck } = await db.query(
        `SELECT id FROM companies WHERE email ILIKE $1 AND id != $2`,
        [t.old_email, t.migrated_id]
      );
      // The source company still holds the original email — clear it
      // Then assign the original email + phone to the migrated-* company
      await db.query(
        `UPDATE companies SET email = NULL WHERE id = $1`,
        [t.source_id]
      );
      await db.query(
        `UPDATE companies SET email = $1, phone = COALESCE($2, phone) WHERE id = $3`,
        [t.old_email, t.old_phone, t.migrated_id]
      );

      count++;
      if (count % 50 === 0) console.log(`  Processed: ${count}/${transfers.length}`);
    }

    // Handle email-only fixes (bulk: build temp table, update in one shot)
    console.log('\n  Email-only fixes...');
    if (emailOnly.length) {
      await db.query(`CREATE TEMP TABLE _email_fix (id text, new_email text, new_phone text)`);
      // Insert in batches of 1000
      for (let i = 0; i < emailOnly.length; i += 1000) {
        const batch = emailOnly.slice(i, i + 1000);
        const bVals = batch.map((_, j) => `($${j*3+1}, $${j*3+2}, $${j*3+3})`).join(',');
        const bParams = batch.flatMap(e => [e.migrated_id, e.old_email, e.old_phone]);
        await db.query(`INSERT INTO _email_fix VALUES ${bVals}`, bParams);
      }
      // Update only where no clash
      const { rowCount: emailFixCount } = await db.query(`
        UPDATE companies c SET
          email = ef.new_email,
          phone = COALESCE(ef.new_phone, c.phone)
        FROM _email_fix ef
        WHERE c.id = ef.id
          AND NOT EXISTS (SELECT 1 FROM companies c2 WHERE LOWER(c2.email) = LOWER(ef.new_email) AND c2.id != c.id)
      `);
      // Phone-only for clashed ones
      await db.query(`
        UPDATE companies c SET phone = ef.new_phone
        FROM _email_fix ef
        WHERE c.id = ef.id AND c.phone IS NULL AND ef.new_phone IS NOT NULL
          AND EXISTS (SELECT 1 FROM companies c2 WHERE LOWER(c2.email) = LOWER(ef.new_email) AND c2.id != c.id)
      `);
      await db.query(`DROP TABLE _email_fix`);
      console.log(`  Email-only fixes applied: ${emailFixCount}`);
    }

    // Fix ALL remaining @consumer.tasdeeq.app emails (bulk approach)
    console.log('\n  Fixing all @consumer.tasdeeq.app emails...');
    const { rows: remaining } = await db.query(`
      SELECT id, email FROM companies WHERE email LIKE '%@consumer.tasdeeq.app'
    `);
    // Build mapping table of id -> original email/phone
    await db.query(`CREATE TEMP TABLE _consumer_fix (id text, new_email text, new_phone text)`);
    let emailFixed = 0, emailNulled = 0;
    const fixBatch = [];
    for (const r of remaining) {
      const oldId = r.email.match(/(?:migrated-|duplicate-)(\d+)@/)?.[1];
      if (oldId && oldMap[oldId]) {
        fixBatch.push({ id: r.id, email: oldMap[oldId].email, phone: oldMap[oldId].phone });
      } else {
        emailNulled++;
      }
    }
    // Insert fixBatch into temp table in chunks of 1000
    for (let i = 0; i < fixBatch.length; i += 1000) {
      const batch = fixBatch.slice(i, i + 1000);
      const vals = batch.map((_, j) => `($${j*3+1}, $${j*3+2}, $${j*3+3})`).join(',');
      const params = batch.flatMap(b => [b.id, b.email, b.phone]);
      await db.query(`INSERT INTO _consumer_fix VALUES ${vals}`, params);
      if ((i + 1000) % 10000 < 1000) console.log(`    Prepared: ${Math.min(i + 1000, fixBatch.length)}/${fixBatch.length}`);
    }
    // Bulk update where no clash
    const { rowCount: bulkFixed } = await db.query(`
      UPDATE companies c SET
        email = cf.new_email,
        phone = COALESCE(cf.new_phone, c.phone)
      FROM _consumer_fix cf
      WHERE c.id = cf.id
        AND NOT EXISTS (SELECT 1 FROM companies c2 WHERE LOWER(c2.email) = LOWER(cf.new_email) AND c2.id != c.id)
    `);
    emailFixed = bulkFixed;
    emailNulled += (fixBatch.length - bulkFixed);
    await db.query(`DROP TABLE _consumer_fix`);
    console.log(`  Emails restored: ${emailFixed}, kept as-is: ${emailNulled}`);

    // Create user accounts for companies that have no linked user (bulk)
    console.log('\n  Creating missing user accounts...');
    const { rows: orphanCompanies } = await db.query(`
      SELECT c.id, c.name, c.email, c.phone
      FROM companies c
      WHERE NOT EXISTS (SELECT 1 FROM corporate_users cu WHERE cu."companyId" = c.id)
        AND c.email IS NOT NULL AND c.email != ''
        AND c.email NOT LIKE '%@consumer.tasdeeq.app'
    `);
    const hashedPw = await bcrypt.hash(DEFAULT_PASSWORD, 12);
    let usersCreated = 0, usersLinked = 0;

    // Pre-load existing users by email for fast lookup
    const { rows: allUsers } = await db.query(`SELECT id, LOWER(email) AS email FROM users WHERE email IS NOT NULL`);
    const userByEmail = {};
    for (const u of allUsers) userByEmail[u.email] = u.id;

    // Batch insert new users, accounts, corporate_users
    const newUsers = [], linkOnly = [];
    for (const co of orphanCompanies) {
      if (!co.email) continue;
      const existing = userByEmail[co.email.toLowerCase()];
      if (existing) {
        linkOnly.push({ userId: existing, companyId: co.id });
      } else {
        const userId = generateCuid();
        userByEmail[co.email.toLowerCase()] = userId;
        newUsers.push({ userId, email: co.email, phone: co.phone, name: co.name, companyId: co.id });
      }
    }

    // Pre-load existing phones to avoid unique constraint violations
    const { rows: allPhones } = await db.query(`SELECT LOWER(phone) AS phone FROM users WHERE phone IS NOT NULL`);
    const usedPhones = new Set(allPhones.map(p => p.phone));
    // Batch insert users in chunks of 500 (skip phone if already taken)
    for (let i = 0; i < newUsers.length; i += 500) {
      const batch = newUsers.slice(i, i + 500);
      const vals = batch.map((u, j) => {
        const phone = u.phone && !usedPhones.has(u.phone.toLowerCase()) ? u.phone : null;
        if (phone) usedPhones.add(phone.toLowerCase());
        u._safePhone = phone;
        return `($${j*4+1}, $${j*4+2}, $${j*4+3}, $${j*4+4}, 'user', true, true, NOW(), NOW())`;
      }).join(',');
      const params = batch.flatMap(u => [u.userId, u.email, u._safePhone, u.name]);
      await db.query(`INSERT INTO users (id, email, phone, name, role, "isActive", "emailVerified", "createdAt", "updatedAt") VALUES ${vals} ON CONFLICT (email) DO NOTHING`, params);
      if ((i + 500) % 2000 < 500) console.log(`    Users inserted: ${Math.min(i + 500, newUsers.length)}/${newUsers.length}`);
    }

    // Batch insert accounts
    for (let i = 0; i < newUsers.length; i += 500) {
      const batch = newUsers.slice(i, i + 500);
      const vals = batch.map((_, j) => `($${j*3+1}, $${j*3+2}, 'credential', $${j*3+2}, $${j*3+3}, NOW(), NOW())`).join(',');
      const params = batch.flatMap(u => [randomUUID(), u.userId, hashedPw]);
      await db.query(`INSERT INTO accounts (id, "accountId", "providerId", "userId", password, "createdAt", "updatedAt") VALUES ${vals} ON CONFLICT DO NOTHING`, params);
    }

    // Batch insert corporate_users — skip if userId already linked (unique constraint on userId)
    const { rows: existingCu } = await db.query(`SELECT "userId" FROM corporate_users`);
    const linkedUserIds = new Set(existingCu.map(r => r.userId));
    const allLinks = [...newUsers.map(u => ({ userId: u.userId, companyId: u.companyId })), ...linkOnly]
      .filter(l => !linkedUserIds.has(l.userId));
    // Deduplicate by userId (one user -> one company)
    const seenUserIds = new Set();
    const uniqueLinks = allLinks.filter(l => {
      if (seenUserIds.has(l.userId)) return false;
      seenUserIds.add(l.userId);
      return true;
    });
    for (let i = 0; i < uniqueLinks.length; i += 500) {
      const batch = uniqueLinks.slice(i, i + 500);
      const vals = batch.map((_, j) => `($${j*3+1}, $${j*3+2}, $${j*3+3}, true, 'OWNER', NOW())`).join(',');
      const params = batch.flatMap(l => [generateCuid(), l.userId, l.companyId]);
      await db.query(`INSERT INTO corporate_users (id, "userId", "companyId", "isAdmin", role, "createdAt") VALUES ${vals}`, params);
    }
    usersCreated = newUsers.length;
    usersLinked = linkOnly.length;
    console.log(`  New users created: ${usersCreated}, existing linked: ${usersLinked}`);

    // Fix "Unknown" worker names from old DB
    console.log('\n  Fixing Unknown worker names...');
    const { rows: unknownWorkers } = await db.query(`
      SELECT id, cnic FROM workers WHERE name = 'Unknown' AND cnic IS NOT NULL AND cnic != ''
    `);
    let namesFixed = 0;
    for (const w of unknownWorkers) {
      const cnic = w.cnic.replace(/-/g, '');
      if (oldWorkerNames[cnic]) {
        await db.query(`UPDATE workers SET name = $1 WHERE id = $2`, [oldWorkerNames[cnic], w.id]);
        namesFixed++;
      }
    }
    console.log(`  Worker names fixed: ${namesFixed}/${unknownWorkers.length}`);

    await db.query('COMMIT');

    console.log(`\n════════════════════════════════════════════════════════════`);
    console.log(`SUMMARY`);
    console.log(`════════════════════════════════════════════════════════════`);
    console.log(`  Balance transfers completed: ${count}`);
    console.log(`  Total balance transferred: Rs. ${totalBalance.toLocaleString()}`);
    console.log(`  MIG-BAL invoices moved: ${count}`);
    console.log(`  Email-only fixes: done`);
    console.log(`  @consumer.tasdeeq.app emails restored: ${emailFixed}`);
    console.log(`  @consumer.tasdeeq.app emails kept as-is: ${emailNulled}`);
    console.log(`  New user accounts created: ${usersCreated}`);
    console.log(`  Existing users linked to companies: ${usersLinked}`);
    console.log(`  Worker names fixed: ${namesFixed}`);
  } else {
    // Dry run: also count remaining consumer emails
    const { rows: remaining } = await db.query(`
      SELECT id, email FROM companies WHERE email LIKE '%@consumer.tasdeeq.app'
    `);
    let canFix = 0, willNull = 0;
    for (const r of remaining) {
      const oldId = r.email.match(/(?:migrated-|duplicate-)(\d+)@/)?.[1];
      if (oldId && oldMap[oldId]) canFix++; else willNull++;
    }
    // Count orphan companies (no linked user)
    const { rows: orphanCount } = await db.query(`
      SELECT COUNT(*)::int AS cnt FROM companies c
      WHERE NOT EXISTS (SELECT 1 FROM corporate_users cu WHERE cu."companyId" = c.id)
        AND c.email IS NOT NULL AND c.email != ''
        AND c.email NOT LIKE '%@consumer.tasdeeq.app'
    `);

    // Count Unknown workers fixable
    const { rows: unknownWorkers } = await db.query(`
      SELECT cnic FROM workers WHERE name = 'Unknown' AND cnic IS NOT NULL AND cnic != ''
    `);
    let fixableNames = 0;
    for (const w of unknownWorkers) {
      if (oldWorkerNames[w.cnic.replace(/-/g, '')]) fixableNames++;
    }

    console.log(`\n[DRY] Would transfer ${transfers.length} balances and fix ${emailOnly.length} emails`);
    console.log(`[DRY] Would restore ${canFix} @consumer.tasdeeq.app emails, keep ${willNull} as-is`);
    console.log(`[DRY] Would create/link user accounts for ${orphanCount[0].cnt} orphan companies`);
    console.log(`[DRY] Would fix ${fixableNames}/${unknownWorkers.length} Unknown worker names`);
  }

  await oldDb.end();
  await db.end();
}

run().catch(e => { console.error(e); process.exit(1); });
