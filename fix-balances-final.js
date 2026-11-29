require('dotenv').config();
const { Client } = require('pg');

const DRY_RUN = process.env.DRY_RUN !== 'false';
const NEW_DB_URL = 'postgresql://postgres:12345678@127.0.0.1:5433/tasdeeq';

async function run() {
  const db = new Client({ connectionString: NEW_DB_URL });
  await db.connect();
  console.log(`MODE: ${DRY_RUN ? 'DRY RUN' : 'LIVE'}\n`);

  // ═══════════════════════════════════════════════════════════
  // FIX 1: Reset paidBalance to original MIG-BAL invoice amounts
  // The paidBalance was inflated by adding completed*500 earlier.
  // All migrated tasks are now linked to invoices, so we just
  // need paidBalance = SUM(MIG-BAL invoices) per company.
  // ═══════════════════════════════════════════════════════════
  console.log('=== FIX 1: Reset paidBalance to MIG-BAL amounts ===');

  // First check how many are wrong
  const { rows: wrongBals } = await db.query(`
    SELECT c.id, c.name, c.email, c."paidBalance"::numeric as current_pb,
      SUM(i."totalAmount")::numeric as correct_pb
    FROM companies c
    JOIN invoices i ON i."companyId" = c.id AND i."invoiceNumber" LIKE 'MIG-BAL-%'
    GROUP BY c.id, c.name, c.email, c."paidBalance"
    HAVING c."paidBalance" != SUM(i."totalAmount")
  `);
  console.log(`Companies with wrong paidBalance: ${wrongBals.length}`);

  // Show samples
  const samples = ['admafohsnm2@gmail.com','Cbrmpk@gmail.com','danish.ali@primehr.com.pk','xtrait97@gmail.com'];
  for (const r of wrongBals.filter(r => samples.includes((r.email||'').toLowerCase()))) {
    console.log(`  ${r.email}: current=${r.current_pb} -> correct=${r.correct_pb} (${+r.correct_pb/500} units)`);
  }

  if (!DRY_RUN) {
    const { rowCount } = await db.query(`
      UPDATE companies c
      SET "paidBalance" = sub.mig_total
      FROM (
        SELECT i."companyId", SUM(i."totalAmount") as mig_total
        FROM invoices i WHERE i."invoiceNumber" LIKE 'MIG-BAL-%'
        GROUP BY i."companyId"
      ) sub
      WHERE c.id = sub."companyId" AND c."paidBalance" != sub.mig_total
    `);
    console.log(`  Updated: ${rowCount}`);
  }

  // ═══════════════════════════════════════════════════════════
  // FIX 2: Link any remaining uninvoiced COMPLETED/CANCELLED
  // tasks on MIG-BAL companies to their MIG-BAL invoice
  // ═══════════════════════════════════════════════════════════
  console.log('\n=== FIX 2: Link remaining uninvoiced tasks to MIG-BAL invoices ===');

  const { rows: [{ uninvoiced }] } = await db.query(`
    SELECT COUNT(*)::int as uninvoiced
    FROM verification_tasks vt
    WHERE vt.status IN ('COMPLETED','CANCELLED') AND vt."invoiceId" IS NULL
    AND EXISTS (SELECT 1 FROM invoices i WHERE i."companyId" = vt."companyId" AND i."invoiceNumber" LIKE 'MIG-BAL-%')
  `);
  console.log(`Uninvoiced completed/cancelled tasks on MIG-BAL companies: ${uninvoiced}`);

  if (uninvoiced > 0 && !DRY_RUN) {
    const { rowCount } = await db.query(`
      UPDATE verification_tasks vt
      SET "invoiceId" = sub.inv_id
      FROM (
        SELECT DISTINCT ON (i."companyId") i."companyId", i.id as inv_id
        FROM invoices i WHERE i."invoiceNumber" LIKE 'MIG-BAL-%'
        ORDER BY i."companyId", i.id
      ) sub
      WHERE vt."companyId" = sub."companyId"
        AND vt.status IN ('COMPLETED','CANCELLED')
        AND vt."invoiceId" IS NULL
    `);
    console.log(`  Linked: ${rowCount}`);
  }

  // ═══════════════════════════════════════════════════════════
  // FIX 3: Hide duplicate MIG-BAL shell companies
  // If a company has a MIG-BAL invoice AND another company with
  // the same email exists (the real one), the MIG-BAL one is a
  // duplicate shell. Set isConsumer=true to hide it from admin.
  // But ONLY if the other company (non-MIG-BAL) already has
  // workers/tasks (it's the real active company).
  // ═══════════════════════════════════════════════════════════
  console.log('\n=== FIX 3: Hide duplicate MIG-BAL shell companies ===');

  // Find MIG-BAL companies where another company with same email exists and is active
  const { rows: dupsToHide } = await db.query(`
    SELECT c.id, c.name, c.email, c."paidBalance"::numeric as pb,
      (SELECT COUNT(*)::int FROM verification_tasks WHERE "companyId" = c.id) as tasks
    FROM companies c
    WHERE c."isConsumer" = false
    AND EXISTS (SELECT 1 FROM invoices i WHERE i."companyId" = c.id AND i."invoiceNumber" LIKE 'MIG-BAL-%')
    AND EXISTS (
      SELECT 1 FROM companies c2
      WHERE c2.email = c.email AND c2.id != c.id
      AND c2."isConsumer" = false
      AND (SELECT COUNT(*) FROM verification_tasks WHERE "companyId" = c2.id) > 0
    )
  `);
  console.log(`MIG-BAL companies duplicating another active company: ${dupsToHide.length}`);
  for (const r of dupsToHide.slice(0, 5)) {
    console.log(`  ${r.email} | ${r.name} | pb=${r.pb} | tasks=${r.tasks}`);
  }

  // Also find MIG-BAL companies that have NO tasks and NO workers (empty shells)
  const { rows: emptyShells } = await db.query(`
    SELECT c.id, c.name, c.email, c."paidBalance"::numeric as pb
    FROM companies c
    WHERE c."isConsumer" = false
    AND EXISTS (SELECT 1 FROM invoices i WHERE i."companyId" = c.id AND i."invoiceNumber" LIKE 'MIG-BAL-%')
    AND (SELECT COUNT(*) FROM verification_tasks WHERE "companyId" = c.id) = 0
    AND (SELECT COUNT(*) FROM workers WHERE "companyId" = c.id) = 0
  `);
  console.log(`Empty MIG-BAL shell companies (0 tasks, 0 workers): ${emptyShells.length}`);

  if (!DRY_RUN) {
    // Hide duplicates where another active company with same email exists
    if (dupsToHide.length > 0) {
      const ids = dupsToHide.map(r => r.id);
      const placeholders = ids.map((_, i) => `$${i+1}`).join(',');
      const { rowCount } = await db.query(
        `UPDATE companies SET "isConsumer" = true WHERE id IN (${placeholders})`, ids
      );
      console.log(`  Hidden duplicates: ${rowCount}`);
    }

    // Hide empty shells
    if (emptyShells.length > 0) {
      const ids = emptyShells.map(r => r.id);
      const placeholders = ids.map((_, i) => `$${i+1}`).join(',');
      const { rowCount } = await db.query(
        `UPDATE companies SET "isConsumer" = true WHERE id IN (${placeholders})`, ids
      );
      console.log(`  Hidden empty shells: ${rowCount}`);
    }
  }

  // ═══════════════════════════════════════════════════════════
  // VERIFY
  // ═══════════════════════════════════════════════════════════
  console.log('\n=== VERIFICATION ===');
  for (const email of samples) {
    const { rows } = await db.query(`
      SELECT c.name, c.email, c."paidBalance"::numeric as pb, c."isConsumer",
        (SELECT COUNT(*)::int FROM verification_tasks WHERE "companyId" = c.id) as tasks
      FROM companies c WHERE c.email ILIKE $1
    `, [email]);
    for (const r of rows) {
      console.log(`  ${r.email}: pb=${r.pb} (${+r.pb/500} units) | isConsumer=${r.isConsumer} | tasks=${r.tasks}`);
    }
  }

  await db.end();
}

run().catch(e => { console.error(e); process.exit(1); });
