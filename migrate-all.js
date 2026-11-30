/**
 * CONSOLIDATED MIGRATION FIX SCRIPT
 * Runs all fixes in the correct order on the live database.
 *
 * Usage:
 *   DRY_RUN=false node migrate-all.js
 *
 * Required .env:
 *   NEW_DATABASE_URL  - live new DB
 *   OLD_DATABASE_URL  - old DB
 *   OLD_PHONE_ENCRYPTION_SECRET - for decrypting old emails/phones
 */
require('dotenv').config();
const { Client } = require('pg');
const { decryptIfEncrypted } = require('./utils/decrypt');

const DRY_RUN = process.env.DRY_RUN !== 'false';
const SSL = process.env.DB_SSL === 'true' ? { rejectUnauthorized: false } : false;
const NEW_DB_URL = process.env.NEW_DATABASE_URL || 'postgresql://postgres:12345678@127.0.0.1:5433/tasdeeq';
const OLD_DB_URL = process.env.OLD_DATABASE_URL || 'postgresql://postgres:12345678@127.0.0.1:5435/tasdeeq_old';

const STATUS_MAP = { approved: 'COMPLETED', pending: 'PENDING', rejected: 'CANCELLED', skipped: 'COMPLETED' };

let db, oldDb;

// ─── Helpers ───────────────────────────────────────────────────────
function log(msg) { console.log(`  ${msg}`); }
function phase(name) { console.log(`\n${'═'.repeat(60)}\n  ${name}\n${'═'.repeat(60)}`); }

async function buildCompanyMapping() {
  log('Building company → old user ID mapping...');
  const { rows: migInvs } = await db.query(`
    SELECT "companyId", "invoiceNumber", id as inv_id FROM invoices WHERE "invoiceNumber" LIKE 'MIG-BAL-%'
  `);
  const companyToOldUsers = {};
  const companyToMigInvId = {};
  for (const inv of migInvs) {
    const oldId = inv.invoiceNumber.replace('MIG-BAL-', '');
    if (!companyToOldUsers[inv.companyId]) companyToOldUsers[inv.companyId] = [];
    companyToOldUsers[inv.companyId].push(oldId);
    if (!companyToMigInvId[inv.companyId]) companyToMigInvId[inv.companyId] = inv.inv_id;
  }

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
    if (co.email && oldUserByEmail[co.email]) companyToOldUsers[co.id] = oldUserByEmail[co.email];
  }

  const { rows: cuLinks } = await db.query(`
    SELECT DISTINCT cu."companyId", LOWER(u.email) AS email
    FROM corporate_users cu JOIN users u ON u.id = cu."userId" WHERE u.email IS NOT NULL
  `);
  for (const link of cuLinks) {
    if (companyToOldUsers[link.companyId]) continue;
    if (link.email && oldUserByEmail[link.email]) companyToOldUsers[link.companyId] = oldUserByEmail[link.email];
  }

  log(`Companies mapped: ${Object.keys(companyToOldUsers).length}`);
  return { companyToOldUsers, companyToMigInvId, oldUserByEmail };
}

// ─── PHASE 1: Fix Task Statuses ───────────────────────────────────
async function fixTaskStatuses(mapping) {
  phase('PHASE 1: Fix Task Statuses (DRAFT → COMPLETED/CANCELLED)');

  const { rows: oldData } = await oldDb.query(`
    SELECT uwe.user_id, w.cnic, uwe.cplc_verification_status AS status
    FROM user_worker_employment uwe JOIN worker w ON w.id = uwe.worker_id
    WHERE uwe.cplc_verification_status IS NOT NULL
  `);
  const oldStatusMap = {};
  for (const r of oldData) oldStatusMap[`${r.user_id}:${r.cnic}`] = r.status;
  log(`Old status records: ${Object.keys(oldStatusMap).length}`);

  const { rows: draftTasks } = await db.query(`
    SELECT vt.id, vt."companyId", w.cnic
    FROM verification_tasks vt JOIN workers w ON w.id = vt."workerId"
    WHERE vt.status = 'DRAFT'
  `);
  log(`DRAFT tasks: ${draftTasks.length}`);

  const updates = { COMPLETED: [], PENDING: [], CANCELLED: [] };
  let matched = 0;
  for (const task of draftTasks) {
    const oldUserIds = mapping.companyToOldUsers[task.companyId];
    if (!oldUserIds) continue;
    let oldStatus = null;
    for (const uid of oldUserIds) { oldStatus = oldStatusMap[`${uid}:${task.cnic}`]; if (oldStatus) break; }
    if (!oldStatus) continue;
    const newStatus = STATUS_MAP[oldStatus];
    if (newStatus && newStatus !== 'DRAFT') { updates[newStatus].push(task.id); matched++; }
  }

  log(`Matched: ${matched} (COMPLETED: ${updates.COMPLETED.length}, CANCELLED: ${updates.CANCELLED.length}, PENDING: ${updates.PENDING.length})`);

  if (!DRY_RUN) {
    for (const [status, ids] of Object.entries(updates)) {
      for (let i = 0; i < ids.length; i += 5000) {
        const batch = ids.slice(i, i + 5000);
        const ph = batch.map((_, j) => `$${j + 2}`).join(',');
        await db.query(`UPDATE verification_tasks SET status = $1, "updatedAt" = NOW() WHERE id IN (${ph}) AND status = 'DRAFT'`, [status, ...batch]);
      }
      if (ids.length) log(`${status}: ${ids.length} updated`);
    }
  }
}

// ─── PHASE 2: Fix Addresses ──────────────────────────────────────
async function fixAddresses(mapping) {
  phase('PHASE 2: Fix Addresses');

  const { rows: oldData } = await oldDb.query(`
    SELECT uwe.user_id, w.cnic, uwe.address, uwe.city
    FROM user_worker_employment uwe JOIN worker w ON w.id = uwe.worker_id
    WHERE uwe.address IS NOT NULL AND uwe.address != ''
  `);
  const oldAddrMap = {};
  for (const r of oldData) {
    const addr = [r.address, r.city].filter(Boolean).join(', ');
    if (addr) oldAddrMap[`${r.user_id}:${r.cnic}`] = addr;
  }

  const { rows: unknownForms } = await db.query(`
    SELECT cvf.id, vt."companyId", w.cnic
    FROM criminal_verification_forms cvf
    JOIN verification_tasks vt ON vt.id = cvf."taskId"
    JOIN workers w ON w.id = vt."workerId"
    WHERE cvf."currentAddress" = 'Unknown'
  `);
  log(`Forms with Unknown address: ${unknownForms.length}`);

  const updates = [];
  for (const form of unknownForms) {
    const oldUserIds = mapping.companyToOldUsers[form.companyId];
    if (!oldUserIds) continue;
    let addr = null;
    for (const uid of oldUserIds) { addr = oldAddrMap[`${uid}:${form.cnic}`]; if (addr) break; }
    if (addr) updates.push({ id: form.id, address: addr });
  }
  log(`Addresses matched: ${updates.length}`);

  if (!DRY_RUN) {
    await db.query(`CREATE TEMP TABLE _addr_fix (id text, addr text)`);
    for (let i = 0; i < updates.length; i += 5000) {
      const batch = updates.slice(i, i + 5000);
      const vals = batch.map((_, j) => `($${j*2+1}, $${j*2+2})`).join(',');
      await db.query(`INSERT INTO _addr_fix (id, addr) VALUES ${vals}`, batch.flatMap(u => [u.id, u.address]));
    }
    const { rowCount } = await db.query(`
      UPDATE criminal_verification_forms cvf
      SET "currentAddress" = af.addr, "permanentAddress" = af.addr, "updatedAt" = NOW()
      FROM _addr_fix af WHERE cvf.id = af.id AND cvf."currentAddress" = 'Unknown'
    `);
    await db.query(`DROP TABLE _addr_fix`);
    log(`Addresses updated: ${rowCount}`);

    // Set remaining Unknown to empty
    const { rowCount: cleared } = await db.query(`
      UPDATE criminal_verification_forms SET "currentAddress" = '', "permanentAddress" = '', "updatedAt" = NOW()
      WHERE "currentAddress" = 'Unknown'
    `);
    log(`Remaining Unknown addresses cleared: ${cleared}`);
  }
}

// ─── PHASE 3: Fix Father Names ───────────────────────────────────
async function fixFatherNames(mapping) {
  phase('PHASE 3: Fix Father Names');

  const { rows: oldData } = await oldDb.query(`
    SELECT uwe.user_id, w.cnic, uwe.father_name
    FROM user_worker_employment uwe JOIN worker w ON w.id = uwe.worker_id
  `);
  const oldFatherMap = {};
  for (const r of oldData) {
    if (r.father_name && r.father_name !== '') oldFatherMap[`${r.user_id}:${r.cnic}`] = r.father_name;
  }

  const { rows: forms } = await db.query(`
    SELECT cvf.id, vt."companyId", w.cnic
    FROM criminal_verification_forms cvf
    JOIN verification_tasks vt ON vt.id = cvf."taskId"
    JOIN workers w ON w.id = vt."workerId"
    WHERE cvf."fatherName" = 'Unknown'
  `);
  log(`Forms with Unknown father name: ${forms.length}`);

  const updates = [];
  for (const form of forms) {
    const oldUserIds = mapping.companyToOldUsers[form.companyId];
    if (!oldUserIds) continue;
    let fname = null;
    for (const uid of oldUserIds) { fname = oldFatherMap[`${uid}:${form.cnic}`]; if (fname) break; }
    if (fname) updates.push({ formId: form.id, fatherName: fname });
  }
  log(`Father names matched: ${updates.length}`);

  if (!DRY_RUN) {
    await db.query(`CREATE TEMP TABLE _fname_fix (id text, fname text)`);
    for (let i = 0; i < updates.length; i += 5000) {
      const batch = updates.slice(i, i + 5000);
      const vals = batch.map((_, j) => `($${j*2+1}, $${j*2+2})`).join(',');
      await db.query(`INSERT INTO _fname_fix (id, fname) VALUES ${vals}`, batch.flatMap(u => [u.formId, u.fatherName]));
    }
    const { rowCount } = await db.query(`
      UPDATE criminal_verification_forms cvf
      SET "fatherName" = ff.fname, "updatedAt" = NOW()
      FROM _fname_fix ff WHERE cvf.id = ff.id
    `);
    await db.query(`DROP TABLE _fname_fix`);
    log(`Father names updated: ${rowCount}`);

    const { rowCount: cleared } = await db.query(`
      UPDATE criminal_verification_forms SET "fatherName" = '', "updatedAt" = NOW()
      WHERE "fatherName" = 'Unknown'
    `);
    log(`Remaining Unknown father names cleared: ${cleared}`);
  }
}

// ─── PHASE 3a2: Fix contactPerson (phone → user name) ────────────
async function fixContactPerson() {
  phase('PHASE 3a2: Fix contactPerson (phone number → user name)');

  const { rows: [{ cnt }] } = await db.query(
    `SELECT COUNT(*)::int as cnt FROM companies WHERE "contactPerson" ~ '^03[0-9]{9,}'`
  );
  log(`Companies with phone as contactPerson: ${cnt}`);

  if (!DRY_RUN && cnt > 0) {
    const { rowCount } = await db.query(`
      UPDATE companies c
      SET "contactPerson" = u.name, "updatedAt" = NOW()
      FROM corporate_users cu
      JOIN users u ON u.id = cu."userId"
      WHERE cu."companyId" = c.id
      AND c."contactPerson" ~ '^03[0-9]{9,}'
      AND u.name IS NOT NULL AND u.name != ''
    `);
    log(`contactPerson fixed: ${rowCount}`);

    // Clear any remaining (no linked user)
    const { rowCount: cleared } = await db.query(`
      UPDATE companies SET "contactPerson" = '', "updatedAt" = NOW()
      WHERE "contactPerson" ~ '^03[0-9]{9,}'
    `);
    log(`Remaining phone contactPerson cleared: ${cleared}`);
  }
}

// ─── PHASE 3b: Fix Worker Names (Unknown → old DB full_name) ─────
async function fixWorkerNames(mapping) {
  phase('PHASE 3b: Fix Worker/Form Names (Unknown → old DB)');

  const { rows: oldData } = await oldDb.query(`
    SELECT uwe.user_id, w.cnic, uwe.full_name
    FROM user_worker_employment uwe JOIN worker w ON w.id = uwe.worker_id
    WHERE uwe.full_name IS NOT NULL AND uwe.full_name != ''
  `);
  const oldNameMap = {};
  for (const r of oldData) oldNameMap[`${r.user_id}:${r.cnic}`] = r.full_name;

  // Fix workers.name = 'Unknown'
  const { rows: unknownWorkers } = await db.query(`
    SELECT w.id, w.cnic, w."companyId" FROM workers w WHERE w.name ILIKE 'unknown%'
  `);
  log(`Workers with Unknown name: ${unknownWorkers.length}`);

  const workerUpdates = [];
  for (const w of unknownWorkers) {
    const oldUserIds = mapping.companyToOldUsers[w.companyId];
    if (!oldUserIds) continue;
    let name = null;
    for (const uid of oldUserIds) { name = oldNameMap[`${uid}:${w.cnic}`]; if (name) break; }
    if (name) workerUpdates.push({ id: w.id, name });
  }
  log(`Worker names matched: ${workerUpdates.length}`);

  // Fix criminal_verification_forms.fullName = 'Unknown'
  const { rows: unknownForms } = await db.query(`
    SELECT cvf.id, vt."companyId", w.cnic
    FROM criminal_verification_forms cvf
    JOIN verification_tasks vt ON vt.id = cvf."taskId"
    JOIN workers w ON w.id = vt."workerId"
    WHERE cvf."fullName" ILIKE 'unknown%'
  `);
  log(`Forms with Unknown fullName: ${unknownForms.length}`);

  const formUpdates = [];
  for (const form of unknownForms) {
    const oldUserIds = mapping.companyToOldUsers[form.companyId];
    if (!oldUserIds) continue;
    let name = null;
    for (const uid of oldUserIds) { name = oldNameMap[`${uid}:${form.cnic}`]; if (name) break; }
    if (name) formUpdates.push({ id: form.id, name });
  }
  log(`Form fullNames matched: ${formUpdates.length}`);

  if (!DRY_RUN) {
    for (const u of workerUpdates) {
      await db.query(`UPDATE workers SET name = $1, "updatedAt" = NOW() WHERE id = $2 AND name ILIKE 'unknown%'`, [u.name, u.id]);
    }
    log(`Worker names updated: ${workerUpdates.length}`);

    if (formUpdates.length) {
      await db.query(`CREATE TEMP TABLE _name_fix (id text, fname text)`);
      for (let i = 0; i < formUpdates.length; i += 5000) {
        const batch = formUpdates.slice(i, i + 5000);
        const vals = batch.map((_, j) => `($${j*2+1}, $${j*2+2})`).join(',');
        await db.query(`INSERT INTO _name_fix (id, fname) VALUES ${vals}`, batch.flatMap(u => [u.id, u.name]));
      }
      const { rowCount } = await db.query(`
        UPDATE criminal_verification_forms cvf
        SET "fullName" = nf.fname, "updatedAt" = NOW()
        FROM _name_fix nf WHERE cvf.id = nf.id AND cvf."fullName" ILIKE 'unknown%'
      `);
      await db.query(`DROP TABLE _name_fix`);
      log(`Form fullNames updated: ${rowCount}`);
    }

    // Clear remaining Unknown names
    const { rowCount: wCleared } = await db.query(`UPDATE workers SET name = '', "updatedAt" = NOW() WHERE name ILIKE 'unknown%'`);
    const { rowCount: fCleared } = await db.query(`UPDATE criminal_verification_forms SET "fullName" = '', "updatedAt" = NOW() WHERE "fullName" ILIKE 'unknown%'`);
    log(`Remaining Unknown worker names cleared: ${wCleared}, form names cleared: ${fCleared}`);
  }
}

// ─── PHASE 4: Fix Worker Types ───────────────────────────────────
async function fixWorkerTypes() {
  phase('PHASE 4: Fix Worker Types (by CNIC)');

  const { rows: oldTypes } = await oldDb.query(`
    SELECT w.cnic, uwe.worker_type_id
    FROM user_worker_employment uwe
    JOIN worker w ON w.id = uwe.worker_id
    WHERE uwe.worker_type_id IS NOT NULL AND w.cnic IS NOT NULL
  `);
  // Build cnic → type_id map (use first match)
  const cnicToType = {};
  for (const r of oldTypes) {
    if (!cnicToType[r.cnic]) cnicToType[r.cnic] = parseInt(r.worker_type_id);
  }
  log(`Old CNIC→type mappings: ${Object.keys(cnicToType).length}`);

  // Group by type_id for batch updates
  const typeGroups = {};
  const { rows: nullTypeWorkers } = await db.query(`SELECT id, cnic FROM workers WHERE "workerTypeId" IS NULL AND cnic IS NOT NULL`);
  log(`Workers with NULL type: ${nullTypeWorkers.length}`);

  let matched = 0;
  for (const w of nullTypeWorkers) {
    const tid = cnicToType[w.cnic];
    if (tid) {
      if (!typeGroups[tid]) typeGroups[tid] = [];
      typeGroups[tid].push(w.id);
      matched++;
    }
  }
  log(`Matched to old type: ${matched}`);

  if (!DRY_RUN) {
    let updated = 0;
    for (const [typeId, ids] of Object.entries(typeGroups)) {
      for (let i = 0; i < ids.length; i += 5000) {
        const batch = ids.slice(i, i + 5000);
        const ph = batch.map((_, j) => `$${j + 2}`).join(',');
        const { rowCount } = await db.query(
          `UPDATE workers SET "workerTypeId" = $1, "updatedAt" = NOW() WHERE id IN (${ph}) AND "workerTypeId" IS NULL`,
          [parseInt(typeId), ...batch]
        );
        updated += rowCount;
      }
    }
    log(`Worker types updated: ${updated}`);
  }
}

// ─── PHASE 4b: Deduplicate Workers (same CNIC + same company) ────
async function deduplicateWorkers() {
  phase('PHASE 4b: Deduplicate Workers (same CNIC in same company)');

  const { rows: dups } = await db.query(`
    SELECT cnic, "companyId", COUNT(*)::int as cnt,
      ARRAY_AGG(id ORDER BY "createdAt") as worker_ids
    FROM workers
    WHERE cnic IS NOT NULL
    GROUP BY cnic, "companyId"
    HAVING COUNT(*) > 1
  `);
  log(`CNIC+company pairs with duplicate workers: ${dups.length}`);

  let totalWorkersDeleted = 0, totalTasksReassigned = 0;

  if (!DRY_RUN) {
    for (let i = 0; i < dups.length; i++) {
      const d = dups[i];
      const keepId = d.worker_ids[0];
      const deleteIds = d.worker_ids.slice(1);

      // Reassign tasks from duplicate workers to the kept one
      const ph = deleteIds.map((_, j) => `$${j + 2}::text`).join(',');
      const { rowCount } = await db.query(
        `UPDATE verification_tasks SET "workerId" = $1 WHERE "workerId" IN (${ph})`,
        [keepId, ...deleteIds]
      );
      totalTasksReassigned += rowCount;

      // Delete duplicate workers
      const delPh = deleteIds.map((_, j) => `$${j + 1}::text`).join(',');
      const { rowCount: deleted } = await db.query(
        `DELETE FROM workers WHERE id IN (${delPh})`,
        deleteIds
      );
      totalWorkersDeleted += deleted;

      if ((i + 1) % 1000 === 0) log(`Progress: ${i + 1}/${dups.length}`);
    }
  } else {
    let totalExtra = 0;
    for (const d of dups) totalExtra += d.cnt - 1;
    log(`Would delete ${totalExtra} duplicate workers`);
  }

  log(`Tasks reassigned: ${totalTasksReassigned}, Workers deleted: ${totalWorkersDeleted}`);
}

// ─── PHASE 4c: Deduplicate Verification Tasks ───────────────────
async function deduplicateTasks() {
  phase('PHASE 4c: Deduplicate Verification Tasks (same worker+company)');

  // For each worker+company pair with multiple tasks, keep the best one:
  // Priority: non-DRAFT (user-created) over DRAFT (migrated), then COMPLETED > PENDING > ASSIGNED > CANCELLED > DRAFT
  // The kept task preserves user activity; duplicates (usually DRAFT from migration) are removed
  const { rows: dups } = await db.query(`
    SELECT vt."workerId", vt."companyId", COUNT(*)::int as cnt,
      ARRAY_AGG(vt.id ORDER BY
        CASE vt.status WHEN 'COMPLETED' THEN 1 WHEN 'PENDING' THEN 2 WHEN 'ASSIGNED' THEN 3 WHEN 'CANCELLED' THEN 4 ELSE 5 END,
        CASE WHEN vt."invoiceId" IS NOT NULL THEN 0 ELSE 1 END,
        vt."createdAt"
      ) as task_ids
    FROM verification_tasks vt
    GROUP BY vt."workerId", vt."companyId"
    HAVING COUNT(*) > 1
  `);
  log(`Worker+company pairs with duplicate tasks: ${dups.length}`);

  let totalExtra = 0;
  for (const d of dups) totalExtra += d.cnt - 1;
  log(`Extra tasks to remove: ${totalExtra}`);

  if (!DRY_RUN) {
    let deleted = 0;
    for (let i = 0; i < dups.length; i++) {
      const d = dups[i];
      const deleteIds = d.task_ids.slice(1);

      const ph = deleteIds.map((_, j) => `$${j + 1}::text`).join(',');
      await db.query(`DELETE FROM invoice_items WHERE "taskId" IN (${ph})`, deleteIds);
      await db.query(`DELETE FROM criminal_verification_forms WHERE "taskId" IN (${ph})`, deleteIds);
      await db.query(`DELETE FROM cplc_verification_reviews WHERE "taskId" IN (${ph})`, deleteIds);
      const { rowCount } = await db.query(`DELETE FROM verification_tasks WHERE id IN (${ph})`, deleteIds);
      deleted += rowCount;

      if ((i + 1) % 5000 === 0) log(`Progress: ${i + 1}/${dups.length}`);
    }
    log(`Duplicate tasks deleted: ${deleted}`);
  }
}

// ─── PHASE 5: Merge Duplicate Companies ──────────────────────────
async function mergeCompanies(mapping) {
  phase('PHASE 5a: Merge migrated-* consumer companies into real companies');

  const { rows: migCos } = await db.query(`
    SELECT c.id, c.email, c.name
    FROM companies c
    WHERE c.email LIKE 'migrated-%@consumer.tasdeeq.app'
    AND (SELECT COUNT(*) FROM verification_tasks WHERE "companyId" = c.id) > 0
  `);
  log(`Migrated-* companies with tasks: ${migCos.length}`);

  let totalTasksMoved = 0, totalWorkersMoved = 0, totalWorkersDeleted = 0, mergeCount = 0;

  for (let mi = 0; mi < migCos.length; mi++) {
    const mc = migCos[mi];
    const oldId = mc.email.match(/migrated-(\d+)@/)?.[1];
    if (!oldId || !mapping.oldUserByEmail) continue;

    // Find old user email
    const { rows: oldUserRows } = await oldDb.query(`SELECT email FROM "user" WHERE id = $1`, [oldId]);
    if (!oldUserRows.length) continue;
    const realEmail = (decryptIfEncrypted(oldUserRows[0].email) || oldUserRows[0].email || '').trim().toLowerCase();
    if (!realEmail || !realEmail.includes('@')) continue;

    // Find real company
    let { rows: realCos } = await db.query(
      `SELECT id FROM companies WHERE LOWER(email) = $1 AND "isConsumer" = false AND id != $2 LIMIT 1`,
      [realEmail, mc.id]
    );
    if (!realCos.length) {
      ({ rows: realCos } = await db.query(`
        SELECT c.id FROM companies c JOIN invoices i ON i."companyId" = c.id
        WHERE i."invoiceNumber" = 'MIG-BAL-' || $1 AND c."isConsumer" = false AND c.id != $2 LIMIT 1
      `, [oldId, mc.id]));
    }
    if (!realCos.length) continue;
    const realId = realCos[0].id;
    if (realId === mc.id) continue;

    if (!DRY_RUN) {
      const { rows: migWorkers } = await db.query(`SELECT id, cnic FROM workers WHERE "companyId" = $1`, [mc.id]);
      const { rows: realWorkers } = await db.query(`SELECT id, cnic FROM workers WHERE "companyId" = $1`, [realId]);
      const realByCnic = {};
      for (const w of realWorkers) if (w.cnic) realByCnic[w.cnic] = w.id;

      for (const mw of migWorkers) {
        const realWorkerId = mw.cnic ? realByCnic[mw.cnic] : null;
        if (realWorkerId) {
          const { rowCount } = await db.query(
            `UPDATE verification_tasks SET "workerId" = $1, "companyId" = $2 WHERE "workerId" = $3 AND "companyId" = $4`,
            [realWorkerId, realId, mw.id, mc.id]
          );
          totalTasksMoved += rowCount;
          await db.query(`DELETE FROM workers WHERE id = $1`, [mw.id]);
          totalWorkersDeleted++;
        } else {
          await db.query(`UPDATE workers SET "companyId" = $1 WHERE id = $2`, [realId, mw.id]);
          await db.query(`UPDATE verification_tasks SET "companyId" = $1 WHERE "workerId" = $2 AND "companyId" = $3`, [realId, mw.id, mc.id]);
          totalWorkersMoved++;
        }
      }
      const { rowCount: rem } = await db.query(`UPDATE verification_tasks SET "companyId" = $1 WHERE "companyId" = $2`, [realId, mc.id]);
      if (rem > 0) totalTasksMoved += rem;
      await db.query(`UPDATE companies SET "isConsumer" = true WHERE id = $1`, [mc.id]);
      mergeCount++;
    }
    if ((mi + 1) % 50 === 0) log(`Progress: ${mi + 1}/${migCos.length}`);
  }
  log(`Merged: ${mergeCount}, Tasks moved: ${totalTasksMoved}, Workers moved: ${totalWorkersMoved}, Workers deleted: ${totalWorkersDeleted}`);

  // ─── PHASE 5b: Merge MIG-BAL companies duplicating via user email ───
  phase('PHASE 5b: Merge MIG-BAL companies duplicating existing companies');

  const { rows: dupPairs } = await db.query(`
    SELECT c1.id as mig_id, c1.email as mig_email, c1."paidBalance"::numeric as mig_pb,
      c2.id as real_id, c2.email as real_email, c2."paidBalance"::numeric as real_pb
    FROM companies c1, companies c2, corporate_users cu, users u
    WHERE c1."isConsumer" = false AND c2."isConsumer" = false
    AND c1.id != c2.id
    AND cu."companyId" = c2.id AND u.id = cu."userId"
    AND LOWER(c1.email) = LOWER(u.email)
    AND EXISTS (SELECT 1 FROM invoices i WHERE i."companyId" = c1.id AND i."invoiceNumber" LIKE 'MIG-BAL-%')
    AND NOT EXISTS (SELECT 1 FROM invoices i WHERE i."companyId" = c2.id AND i."invoiceNumber" LIKE 'MIG-BAL-%')
  `);
  log(`MIG-BAL companies duplicating via user email: ${dupPairs.length}`);

  if (!DRY_RUN) {
    for (const m of dupPairs) {
      const { rows: migWorkers } = await db.query(`SELECT id, cnic FROM workers WHERE "companyId" = $1`, [m.mig_id]);
      const { rows: realWorkers } = await db.query(`SELECT id, cnic FROM workers WHERE "companyId" = $1`, [m.real_id]);
      const realByCnic = {};
      for (const w of realWorkers) if (w.cnic) realByCnic[w.cnic] = w.id;

      for (const mw of migWorkers) {
        const rwId = mw.cnic ? realByCnic[mw.cnic] : null;
        if (rwId) {
          await db.query(`UPDATE verification_tasks SET "workerId" = $1, "companyId" = $2 WHERE "workerId" = $3 AND "companyId" = $4`, [rwId, m.real_id, mw.id, m.mig_id]);
          await db.query(`DELETE FROM workers WHERE id = $1`, [mw.id]);
        } else {
          await db.query(`UPDATE workers SET "companyId" = $1 WHERE id = $2`, [m.real_id, mw.id]);
          await db.query(`UPDATE verification_tasks SET "companyId" = $1 WHERE "workerId" = $2 AND "companyId" = $3`, [m.real_id, mw.id, m.mig_id]);
        }
      }
      await db.query(`UPDATE verification_tasks SET "companyId" = $1 WHERE "companyId" = $2`, [m.real_id, m.mig_id]);
      await db.query(`UPDATE invoices SET "companyId" = $1 WHERE "companyId" = $2 AND "invoiceNumber" LIKE 'MIG-BAL-%'`, [m.real_id, m.mig_id]);
      if (!m.real_email) await db.query(`UPDATE companies SET email = $1 WHERE id = $2 AND email IS NULL`, [m.mig_email, m.real_id]);
      await db.query(`UPDATE companies SET "isConsumer" = true, "paidBalance" = 0 WHERE id = $1`, [m.mig_id]);
      log(`Merged ${m.mig_email} → real company`);
    }
  }
}

// ─── PHASE 6: Remove migrated-* Users ────────────────────────────
async function removeMigratedUsers() {
  phase('PHASE 6: Remove migrated-* placeholder users');

  const { rows: [{ cnt }] } = await db.query(`SELECT COUNT(*)::int as cnt FROM users WHERE email LIKE 'migrated-%@consumer.tasdeeq.app'`);
  log(`Migrated-* users to remove: ${cnt}`);

  if (!DRY_RUN && cnt > 0) {
    // Clean FK references
    const fkTables = ['corporate_users', 'accounts', 'sessions', 'device_tokens', 'notifications', 'web_push_subscriptions', 'cplc_users'];
    for (const table of fkTables) {
      const { rowCount } = await db.query(`
        DELETE FROM "${table}" t USING users u
        WHERE u.id = t."userId" AND u.email LIKE 'migrated-%@consumer.tasdeeq.app'
      `);
      if (rowCount > 0) log(`${table}: deleted ${rowCount}`);
    }

    // Nullify FK references that shouldn't be deleted
    await db.query(`
      UPDATE verification_tasks vt SET "assignedToId" = NULL
      FROM users u WHERE u.id = vt."assignedToId" AND u.email LIKE 'migrated-%@consumer.tasdeeq.app'
    `);
    await db.query(`
      UPDATE cplc_verification_reviews vr SET "reviewerId" = NULL
      FROM users u WHERE u.id = vr."reviewerId" AND u.email LIKE 'migrated-%@consumer.tasdeeq.app'
    `);

    // Delete users
    log('Deleting users (this may take a few minutes)...');
    const { rowCount } = await db.query(`DELETE FROM users WHERE email LIKE 'migrated-%@consumer.tasdeeq.app'`);
    log(`Deleted: ${rowCount}`);
  }
}

// ─── PHASE 7: Fix Visibility & User Roles ────────────────────────
async function fixVisibility() {
  phase('PHASE 7: Fix Visibility & User Roles');

  // Make MIG-BAL companies visible (isConsumer=false)
  // But skip empty shells (no tasks, no workers)
  if (!DRY_RUN) {
    const { rowCount } = await db.query(`
      UPDATE companies c SET "isConsumer" = false
      FROM invoices i
      WHERE i."companyId" = c.id AND i."invoiceNumber" LIKE 'MIG-BAL-%'
      AND c."isConsumer" = true
      AND (SELECT COUNT(*) FROM verification_tasks WHERE "companyId" = c.id) > 0
    `);
    log(`Companies made visible: ${rowCount}`);

    // Hide empty shell MIG-BAL companies (no tasks AND no workers)
    const { rowCount: hidden } = await db.query(`
      UPDATE companies c SET "isConsumer" = true
      WHERE c."isConsumer" = false
      AND EXISTS (SELECT 1 FROM invoices i WHERE i."companyId" = c.id AND i."invoiceNumber" LIKE 'MIG-BAL-%')
      AND (SELECT COUNT(*) FROM verification_tasks WHERE "companyId" = c.id) = 0
      AND (SELECT COUNT(*) FROM workers WHERE "companyId" = c.id) = 0
    `);
    log(`Empty shell companies hidden: ${hidden}`);

    // Hide duplicate MIG-BAL companies (same email as another visible company with tasks)
    const { rowCount: hiddenDups } = await db.query(`
      UPDATE companies c SET "isConsumer" = true
      WHERE c."isConsumer" = false
      AND EXISTS (SELECT 1 FROM invoices i WHERE i."companyId" = c.id AND i."invoiceNumber" LIKE 'MIG-BAL-%')
      AND EXISTS (
        SELECT 1 FROM companies c2
        WHERE c2.email = c.email AND c2.id != c.id AND c2."isConsumer" = false
        AND (SELECT COUNT(*) FROM verification_tasks WHERE "companyId" = c2.id) > 0
      )
    `);
    log(`Duplicate companies hidden: ${hiddenDups}`);

    // Fix user roles: CONSUMER → CORPORATE_USER for users linked to visible companies
    const { rowCount: rolesFixed } = await db.query(`
      UPDATE users u SET role = 'CORPORATE_USER'
      FROM corporate_users cu
      JOIN companies c ON c.id = cu."companyId" AND c."isConsumer" = false
      WHERE cu."userId" = u.id AND u.role = 'CONSUMER'
    `);
    log(`User roles fixed (CONSUMER → CORPORATE_USER): ${rolesFixed}`);
  }
}

// ─── PHASE 8: Fix Balances ───────────────────────────────────────
async function fixBalances() {
  phase('PHASE 8: Fix Balances');

  // Step 1: Link ALL migrated COMPLETED/CANCELLED tasks to MIG-BAL invoices
  log('Linking migrated COMPLETED/CANCELLED tasks to MIG-BAL invoices...');
  if (!DRY_RUN) {
    const { rowCount } = await db.query(`
      UPDATE verification_tasks vt
      SET "invoiceId" = sub.inv_id
      FROM (
        SELECT DISTINCT ON (i."companyId") i."companyId", i.id as inv_id
        FROM invoices i WHERE i."invoiceNumber" LIKE 'MIG-BAL-%'
        ORDER BY i."companyId", i.id
      ) sub
      WHERE vt."companyId" = sub."companyId"
        AND vt.status IN ('COMPLETED', 'CANCELLED')
        AND vt."invoiceId" IS NULL
    `);
    log(`Linked COMPLETED/CANCELLED: ${rowCount}`);
  }

  // Step 2: Link migrated PENDING tasks (from old DB) to MIG-BAL invoices
  log('Linking migrated PENDING tasks to MIG-BAL invoices...');
  const { rows: oldPending } = await oldDb.query(`
    SELECT uwe.user_id, w.cnic
    FROM user_worker_employment uwe JOIN worker w ON w.id = uwe.worker_id
    WHERE uwe.cplc_verification_status = 'pending'
  `);
  const oldPendingSet = new Set(oldPending.map(r => `${r.user_id}:${r.cnic}`));

  const { rows: migInvs } = await db.query(`
    SELECT "companyId", "invoiceNumber", id as inv_id FROM invoices WHERE "invoiceNumber" LIKE 'MIG-BAL-%'
  `);
  const companyToOldUsers = {};
  const companyToMigInvId = {};
  for (const inv of migInvs) {
    const oldId = inv.invoiceNumber.replace('MIG-BAL-', '');
    if (!companyToOldUsers[inv.companyId]) companyToOldUsers[inv.companyId] = [];
    companyToOldUsers[inv.companyId].push(oldId);
    if (!companyToMigInvId[inv.companyId]) companyToMigInvId[inv.companyId] = inv.inv_id;
  }

  const { rows: pendingTasks } = await db.query(`
    SELECT vt.id, vt."companyId", w.cnic
    FROM verification_tasks vt JOIN workers w ON w.id = vt."workerId"
    WHERE vt.status = 'PENDING' AND vt."invoiceId" IS NULL
    AND EXISTS (SELECT 1 FROM invoices i WHERE i."companyId" = vt."companyId" AND i."invoiceNumber" LIKE 'MIG-BAL-%')
  `);

  const toLink = [];
  for (const t of pendingTasks) {
    const oldUserIds = companyToOldUsers[t.companyId] || [];
    for (const uid of oldUserIds) {
      if (oldPendingSet.has(`${uid}:${t.cnic}`)) {
        toLink.push({ taskId: t.id, invId: companyToMigInvId[t.companyId] });
        break;
      }
    }
  }

  if (!DRY_RUN && toLink.length) {
    for (const t of toLink) {
      await db.query(`UPDATE verification_tasks SET "invoiceId" = $1 WHERE id = $2`, [t.invId, t.taskId]);
    }
  }
  log(`Linked migrated PENDING: ${toLink.length}`);

  // Step 3: Set paidBalance = old_available_verification × 500
  log('Setting paidBalance from old available_verification...');
  const { rows: oldAvail } = await oldDb.query(`
    SELECT user_id, available_verification FROM user_available_verification WHERE is_active = true
  `);
  const oldUnitsMap = {};
  for (const r of oldAvail) oldUnitsMap[r.user_id] = r.available_verification;

  const { rows: migCompanies } = await db.query(`
    SELECT c.id, c."paidBalance"::numeric as pb,
      ARRAY_AGG(DISTINCT REPLACE(i."invoiceNumber", 'MIG-BAL-', '')) as old_user_ids
    FROM companies c
    JOIN invoices i ON i."companyId" = c.id AND i."invoiceNumber" LIKE 'MIG-BAL-%'
    WHERE c."isConsumer" = false
    GROUP BY c.id
  `);

  let balUpdated = 0;
  if (!DRY_RUN) {
    for (const co of migCompanies) {
      let totalOldAvail = 0;
      for (const uid of co.old_user_ids) totalOldAvail += (oldUnitsMap[uid] || 0);
      const correctPb = totalOldAvail * 500;
      if (+co.pb !== correctPb) {
        await db.query(`UPDATE companies SET "paidBalance" = $1 WHERE id = $2`, [correctPb, co.id]);
        balUpdated++;
      }
    }
  }
  log(`paidBalance updated: ${balUpdated}`);
}

// ─── MAIN ────────────────────────────────────────────────────────
async function main() {
  console.log(`\n${'█'.repeat(60)}`);
  console.log(`  TASDEEQ MIGRATION FIX - ${DRY_RUN ? 'DRY RUN' : 'LIVE'}`);
  console.log(`${'█'.repeat(60)}`);
  console.log(`  New DB: ${NEW_DB_URL.replace(/:[^:@]+@/, ':***@')}`);
  console.log(`  Old DB: ${OLD_DB_URL.replace(/:[^:@]+@/, ':***@')}`);

  db = new Client({ connectionString: NEW_DB_URL, ssl: SSL });
  oldDb = new Client({ connectionString: OLD_DB_URL, ssl: SSL });
  await db.connect();
  await oldDb.connect();

  const mapping = await buildCompanyMapping();

  await fixTaskStatuses(mapping);
  await fixAddresses(mapping);
  await fixFatherNames(mapping);
  await fixContactPerson();
  await fixWorkerNames(mapping);
  await fixWorkerTypes();
  await deduplicateWorkers();
  await deduplicateTasks();
  await mergeCompanies(mapping);
  await removeMigratedUsers();
  await fixVisibility();
  await fixBalances();

  // ─── FINAL VERIFICATION ──────────────────────────────────────
  phase('FINAL VERIFICATION');

  const { rows: [stats] } = await db.query(`
    SELECT
      (SELECT COUNT(*)::int FROM companies WHERE "isConsumer" = false) as visible_companies,
      (SELECT COUNT(*)::int FROM companies WHERE email LIKE 'migrated-%@consumer.tasdeeq.app' AND "isConsumer" = false) as visible_migrated,
      (SELECT COUNT(*)::int FROM users WHERE email LIKE 'migrated-%@consumer.tasdeeq.app') as migrated_users,
      (SELECT COUNT(*)::int FROM verification_tasks WHERE status = 'DRAFT') as draft_tasks,
      (SELECT COUNT(*)::int FROM criminal_verification_forms WHERE "currentAddress" = 'Unknown') as unknown_addresses,
      (SELECT COUNT(*)::int FROM criminal_verification_forms WHERE "fatherName" = 'Unknown') as unknown_fathers,
      (SELECT COUNT(*)::int FROM workers WHERE name ILIKE 'unknown%') as unknown_worker_names,
      (SELECT COUNT(*)::int FROM criminal_verification_forms WHERE "fullName" ILIKE 'unknown%') as unknown_form_names
  `);
  log(`Visible companies: ${stats.visible_companies}`);
  log(`Visible migrated-* companies: ${stats.visible_migrated}`);
  log(`Remaining migrated-* users: ${stats.migrated_users}`);
  log(`Remaining DRAFT tasks: ${stats.draft_tasks}`);
  log(`Remaining Unknown addresses: ${stats.unknown_addresses}`);
  log(`Remaining Unknown father names: ${stats.unknown_fathers}`);
  log(`Remaining Unknown worker names: ${stats.unknown_worker_names}`);
  log(`Remaining Unknown form fullNames: ${stats.unknown_form_names}`);

  // Sample balance check
  const samples = ['admafohsnm2@gmail.com', 'danish.ali@primehr.com.pk'];
  for (const email of samples) {
    const { rows } = await db.query(`
      SELECT c.email, c."paidBalance"::numeric as pb,
        (SELECT COUNT(*)::int FROM verification_tasks WHERE "companyId" = c.id AND status IN ('PENDING','ASSIGNED','COMPLETED') AND "invoiceId" IS NULL) as uninvoiced
      FROM companies c WHERE c.email ILIKE $1 AND c."isConsumer" = false
    `, [email]);
    for (const r of rows) {
      const avail = Math.max(0, +r.pb - r.uninvoiced * 500);
      log(`${r.email}: pb=${r.pb}, units=${Math.floor(avail / 500)}`);
    }
  }

  await oldDb.end();
  await db.end();

  console.log(`\n${'█'.repeat(60)}`);
  console.log(`  DONE`);
  console.log(`${'█'.repeat(60)}\n`);
}

main().catch(e => { console.error(e); process.exit(1); });
