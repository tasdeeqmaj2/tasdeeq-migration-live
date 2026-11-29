require('dotenv').config();
const { Client } = require('pg');
const { decryptIfEncrypted } = require('./utils/decrypt');

const DRY_RUN = process.env.DRY_RUN !== 'false';
const NEW_DB_URL = 'postgresql://postgres:12345678@127.0.0.1:5433/tasdeeq';
const OLD_DB_URL = 'postgresql://postgres:12345678@127.0.0.1:5435/tasdeeq_old';

async function run() {
  const db = new Client({ connectionString: NEW_DB_URL });
  const oldDb = new Client({ connectionString: OLD_DB_URL });
  await db.connect();
  await oldDb.connect();
  console.log(`MODE: ${DRY_RUN ? 'DRY RUN' : 'LIVE'}\n`);

  // Load old user emails
  const { rows: allOldUsers } = await oldDb.query('SELECT id, email FROM "user"');
  const oldUserEmails = {};
  for (const u of allOldUsers) {
    const em = (decryptIfEncrypted(u.email) || u.email || '').trim().toLowerCase();
    if (em) oldUserEmails[u.id] = em;
  }

  // Get migrated-* companies with tasks
  const { rows: migCos } = await db.query(`
    SELECT c.id, c.email, c.name
    FROM companies c
    WHERE c.email LIKE 'migrated-%@consumer.tasdeeq.app'
    AND (SELECT COUNT(*) FROM verification_tasks WHERE "companyId" = c.id) > 0
  `);
  console.log(`Migrated-* companies with tasks: ${migCos.length}`);

  // Build merge plan
  const merges = [];
  for (const mc of migCos) {
    const oldId = mc.email.match(/migrated-(\d+)@/)?.[1];
    if (!oldId || !oldUserEmails[oldId]) continue;
    const realEmail = oldUserEmails[oldId];

    // Find real company by email
    let { rows: realCos } = await db.query(`
      SELECT id FROM companies c WHERE LOWER(c.email) = $1 AND c."isConsumer" = false LIMIT 1
    `, [realEmail]);

    // Fallback: find by MIG-BAL invoice
    if (!realCos.length) {
      ({ rows: realCos } = await db.query(`
        SELECT c.id FROM companies c
        JOIN invoices i ON i."companyId" = c.id
        WHERE i."invoiceNumber" = 'MIG-BAL-' || $1 AND c."isConsumer" = false LIMIT 1
      `, [oldId]));
    }

    if (realCos.length) {
      merges.push({ migId: mc.id, migEmail: mc.email, realId: realCos[0].id });
    }
  }
  console.log(`Merges to perform: ${merges.length}`);

  let totalTasksMoved = 0, totalWorkersMoved = 0, totalWorkersDeleted = 0;

  for (let i = 0; i < merges.length; i++) {
    const m = merges[i];
    if (m.migId === m.realId) continue;

    // Get workers in migrated company
    const { rows: migWorkers } = await db.query(
      `SELECT id, cnic FROM workers WHERE "companyId" = $1`, [m.migId]
    );
    if (!migWorkers.length) continue;

    // Get workers in real company indexed by CNIC
    const { rows: realWorkers } = await db.query(
      `SELECT id, cnic FROM workers WHERE "companyId" = $1`, [m.realId]
    );
    const realByCnic = {};
    for (const w of realWorkers) if (w.cnic) realByCnic[w.cnic] = w.id;

    if (!DRY_RUN) {
      for (const mw of migWorkers) {
        const realWorkerId = mw.cnic ? realByCnic[mw.cnic] : null;

        if (realWorkerId) {
          // Duplicate: reassign tasks to real worker, delete migrated worker
          const { rowCount } = await db.query(`
            UPDATE verification_tasks SET "workerId" = $1, "companyId" = $2
            WHERE "workerId" = $3 AND "companyId" = $4
          `, [realWorkerId, m.realId, mw.id, m.migId]);
          totalTasksMoved += rowCount;

          await db.query(`DELETE FROM workers WHERE id = $1`, [mw.id]);
          totalWorkersDeleted++;
        } else {
          // Unique worker: move to real company
          await db.query(`UPDATE workers SET "companyId" = $1 WHERE id = $2`, [m.realId, mw.id]);
          await db.query(`
            UPDATE verification_tasks SET "companyId" = $1 WHERE "workerId" = $2 AND "companyId" = $3
          `, [m.realId, mw.id, m.migId]);
          totalWorkersMoved++;
        }
      }

      // Move any remaining tasks
      const { rowCount: remaining } = await db.query(`
        UPDATE verification_tasks SET "companyId" = $1 WHERE "companyId" = $2
      `, [m.realId, m.migId]);
      if (remaining > 0) totalTasksMoved += remaining;

      // Hide migrated company
      await db.query(`UPDATE companies SET "isConsumer" = true WHERE id = $1`, [m.migId]);
    }

    if ((i + 1) % 50 === 0) console.log(`  Progress: ${i + 1}/${merges.length}`);
  }

  console.log(`\n════════════════════════════════════════════════════════════`);
  console.log(`SUMMARY`);
  console.log(`════════════════════════════════════════════════════════════`);
  console.log(`  Merges: ${merges.length}`);
  console.log(`  Tasks moved: ${totalTasksMoved}`);
  console.log(`  Workers moved (unique): ${totalWorkersMoved}`);
  console.log(`  Workers deleted (duplicates): ${totalWorkersDeleted}`);

  if (!DRY_RUN) {
    // Verify sample
    const { rows: check } = await db.query(`
      SELECT COUNT(*)::int as cnt FROM companies
      WHERE email LIKE 'migrated-%@consumer.tasdeeq.app'
      AND "isConsumer" = false
      AND (SELECT COUNT(*) FROM verification_tasks WHERE "companyId" = companies.id) > 0
    `);
    console.log(`  Remaining visible migrated-* with tasks: ${check[0].cnt}`);
  }

  await oldDb.end();
  await db.end();
}

run().catch(e => { console.error(e); process.exit(1); });
