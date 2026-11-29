require('dotenv').config();
const { Client } = require('pg');
const { decryptIfEncrypted } = require('./utils/decrypt');

const SSL = process.env.DB_SSL === 'true' ? { rejectUnauthorized: false } : false;
const NEW_DB_URL = process.env.NEW_DATABASE_URL || process.env.DATABASE_URL || 'postgresql://postgres:12345678@127.0.0.1:5433/tasdeeq';
const OLD_DB_URL = process.env.OLD_DATABASE_URL || 'postgresql://postgres:12345678@127.0.0.1:5435/tasdeeq_old';

async function run() {
  const db = new Client({ connectionString: NEW_DB_URL, ssl: SSL });
  const oldDb = new Client({ connectionString: OLD_DB_URL, ssl: SSL });
  await db.connect();
  await oldDb.connect();

  // 1. Get all old users with units
  console.log('Loading old users with units...');
  const { rows: oldUnits } = await oldDb.query(`
    SELECT u.id, u.name, u.email, u.phone_number AS phone,
      SUM(uav.available_verification)::int AS units
    FROM "user" u
    JOIN user_available_verification uav ON uav.user_id = u.id AND uav.is_active = true
    WHERE uav.available_verification > 0
    GROUP BY u.id, u.name, u.email, u.phone_number
  `);
  console.log(`Old users with units > 0: ${oldUnits.length}`);

  // Decrypt emails
  const oldData = oldUnits.map(u => ({
    id: String(u.id),
    name: u.name,
    email: (decryptIfEncrypted(u.email) || u.email || '').trim().toLowerCase(),
    phone: (decryptIfEncrypted(u.phone) || u.phone || '').trim(),
    units: u.units,
    expectedBal: u.units * 500,
  }));

  // 2. Bulk load new system data
  console.log('\nLoading new system data...');

  // All companies with balance
  const { rows: allCompanies } = await db.query(`
    SELECT c.id, c.name, LOWER(c.email) AS email, c.phone, c."paidBalance"::numeric AS pb
    FROM companies c
  `);
  const companyByEmail = {};
  for (const c of allCompanies) {
    if (c.email) {
      if (!companyByEmail[c.email]) companyByEmail[c.email] = [];
      companyByEmail[c.email].push(c);
    }
  }

  // All corporate_users -> users links
  const { rows: cuLinks } = await db.query(`
    SELECT cu."companyId", LOWER(u.email) AS user_email
    FROM corporate_users cu
    JOIN users u ON u.id = cu."userId"
    WHERE u.email IS NOT NULL
  `);
  const companyByUserEmail = {};
  for (const link of cuLinks) {
    if (!companyByUserEmail[link.user_email]) companyByUserEmail[link.user_email] = [];
    companyByUserEmail[link.user_email].push(link.companyId);
  }

  // Company lookup by id
  const companyById = {};
  for (const c of allCompanies) companyById[c.id] = c;

  // migrated-* company lookup
  const migratedCompanies = {};
  for (const c of allCompanies) {
    const m = c.email && c.email.match(/^migrated-(\d+)@/);
    if (m) migratedCompanies[m[1]] = c;
  }

  console.log(`Companies: ${allCompanies.length}, CU links: ${cuLinks.length}`);

  // 3. Audit each old user
  console.log('\nAuditing...');
  let correct = 0, wrong = 0, notFound = 0;
  const problems = [];

  for (const ou of oldData) {
    // Find the company this user SHOULD be using in new system
    let bestCompany = null;
    let bestTasks = -1;

    // Strategy 1: migrated-{id} company
    const migCo = migratedCompanies[ou.id];
    if (migCo && +migCo.pb >= ou.expectedBal) { correct++; continue; }

    // Strategy 2: company linked via user email
    if (ou.email) {
      const linkedIds = companyByUserEmail[ou.email] || [];
      for (const cid of linkedIds) {
        const co = companyById[cid];
        if (co) {
          if (+co.pb >= ou.expectedBal) { bestCompany = co; break; }
          // Track the one with most likely match
          if (!bestCompany) bestCompany = co;
        }
      }
      if (bestCompany && +bestCompany.pb >= ou.expectedBal) { correct++; continue; }
    }

    // Strategy 3: company by email directly
    if (ou.email) {
      const emailCos = companyByEmail[ou.email] || [];
      for (const co of emailCos) {
        if (+co.pb >= ou.expectedBal) { bestCompany = co; break; }
        if (!bestCompany) bestCompany = co;
      }
      if (bestCompany && +bestCompany.pb >= ou.expectedBal) { correct++; continue; }
    }

    if (bestCompany) {
      wrong++;
      problems.push({
        oldId: ou.id, name: ou.name, email: ou.email, units: ou.units, expectedBal: ou.expectedBal,
        companyId: bestCompany.id, companyName: bestCompany.name, companyPb: +bestCompany.pb,
        companyEmail: bestCompany.email,
      });
    } else {
      notFound++;
      if (notFound <= 5) {
        console.log(`  NOT FOUND: old ${ou.id} (${ou.name}) ${ou.email} ${ou.units} units`);
      }
    }
  }

  console.log(`\n════════════════════════════════════════════════════════════`);
  console.log(`AUDIT RESULTS`);
  console.log(`════════════════════════════════════════════════════════════`);
  console.log(`  Total old users with units: ${oldData.length}`);
  console.log(`  Correct balance: ${correct}`);
  console.log(`  Wrong/missing balance: ${wrong}`);
  console.log(`  Company not found: ${notFound}`);
  console.log(`\nProblems (first 20):`);
  problems.slice(0, 20).forEach(p => {
    console.log(`  Old ${p.oldId} (${p.name}) ${p.units} units = Rs.${p.expectedBal} -> ${p.companyName} [${p.companyEmail}] has pb=${p.companyPb}`);
  });

  await oldDb.end();
  await db.end();
}

run().catch(e => { console.error(e); process.exit(1); });
