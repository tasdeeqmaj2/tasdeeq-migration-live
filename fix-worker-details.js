require('dotenv').config();
const { Client } = require('pg');
const { S3Client, PutObjectCommand } = require('@aws-sdk/client-s3');
const https = require('https');
const http = require('http');
const { randomUUID } = require('crypto');
const { decryptIfEncrypted } = require('./utils/decrypt');
const path = require('path');

const DRY_RUN = process.env.DRY_RUN !== 'false';
const SKIP_PHOTOS = process.env.SKIP_PHOTOS === 'true';
const SSL = process.env.DB_SSL === 'true' ? { rejectUnauthorized: false } : false;
const NEW_DB_URL = process.env.NEW_DATABASE_URL || process.env.DATABASE_URL || 'postgresql://postgres:12345678@127.0.0.1:5433/tasdeeq';
const OLD_DB_URL = process.env.OLD_DATABASE_URL || 'postgresql://postgres:12345678@127.0.0.1:5435/tasdeeq_old';

const OLD_BUCKET = process.env.OLD_S3_BUCKET || 'tasdeeqimage';
const OLD_S3_ENDPOINT = process.env.OLD_S3_ENDPOINT; // user will provide
const NEW_S3_ENDPOINT = process.env.S3_ENDPOINT || 'http://127.0.0.1:9000';
const NEW_BUCKET = process.env.S3_BUCKET || 'tasdeeq';

const s3 = new S3Client({
  endpoint: NEW_S3_ENDPOINT,
  region: process.env.S3_REGION || 'us-east-1',
  credentials: {
    accessKeyId: process.env.S3_ACCESS_KEY || 'tasdeeq_minio',
    secretAccessKey: process.env.S3_SECRET_KEY || 'tasdeeq_minio_dev',
  },
  forcePathStyle: true,
});

function extractAssetName(url) {
  if (!url) return null;
  const m = url.match(/asset_name=(.+)/);
  return m ? m[1] : null;
}

function downloadUrl(url) {
  return new Promise((resolve, reject) => {
    const mod = url.startsWith('https') ? https : http;
    mod.get(url, { timeout: 15000 }, (res) => {
      if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
        return downloadUrl(res.headers.location).then(resolve).catch(reject);
      }
      if (res.statusCode !== 200) {
        res.resume();
        return resolve(null);
      }
      const chunks = [];
      res.on('data', c => chunks.push(c));
      res.on('end', () => resolve(Buffer.concat(chunks)));
      res.on('error', reject);
    }).on('error', () => resolve(null)).on('timeout', function () { this.destroy(); resolve(null); });
  });
}

async function uploadToMinio(buffer, ext) {
  const key = `worker-documents/${randomUUID()}.${ext || 'jpg'}`;
  await s3.send(new PutObjectCommand({
    Bucket: NEW_BUCKET,
    Key: key,
    Body: buffer,
    ContentType: `image/${ext === 'png' ? 'png' : 'jpeg'}`,
  }));
  return key;
}

async function run() {
  const db = new Client({ connectionString: NEW_DB_URL, ssl: SSL });
  const oldDb = new Client({ connectionString: OLD_DB_URL, ssl: SSL });
  await db.connect();
  await oldDb.connect();

  console.log(`MODE: ${DRY_RUN ? 'DRY RUN' : 'LIVE'}`);
  console.log(`PHOTOS: ${SKIP_PHOTOS ? 'SKIP' : 'ENABLED'}\n`);

  // Step 1: Load old worker data keyed by (user_id, cnic)
  console.log('Loading old worker employment data...');
  const { rows: oldData } = await oldDb.query(`
    SELECT uwe.user_id, w.cnic, uwe.father_name, uwe.worker_type_id,
      w.picture_link, w.cnic_front_picture_link, w.cnic_back_picture_link
    FROM user_worker_employment uwe
    JOIN worker w ON w.id = uwe.worker_id
  `);
  console.log(`Old employment records: ${oldData.length}`);

  const oldMap = {};
  for (const r of oldData) {
    if (!r.cnic) continue;
    const key = `${r.user_id}:${r.cnic}`;
    if (!oldMap[key]) {
      oldMap[key] = {
        fatherName: r.father_name,
        workerTypeId: r.worker_type_id ? parseInt(r.worker_type_id) : null,
        pictureLink: r.picture_link,
        cnicFrontLink: r.cnic_front_picture_link,
        cnicBackLink: r.cnic_back_picture_link,
      };
    }
  }

  // Step 2: Company -> old user mapping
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
  console.log(`Companies mapped: ${Object.keys(companyToOldUsers).length}`);

  // Step 3: Load forms with Unknown fatherName + workers with NULL type
  console.log('Loading forms needing fix...');
  const { rows: forms } = await db.query(`
    SELECT cvf.id AS form_id, cvf."fatherName", cvf."facePhotoKey", cvf."cnicFrontKey", cvf."cnicBackKey",
      vt.id AS task_id, vt."companyId", vt."workerId", w.cnic, w."workerTypeId"
    FROM criminal_verification_forms cvf
    JOIN verification_tasks vt ON vt.id = cvf."taskId"
    JOIN workers w ON w.id = vt."workerId"
    WHERE cvf."fatherName" = 'Unknown' OR w."workerTypeId" IS NULL
      OR (cvf."facePhotoKey" IS NULL AND cvf."cnicFrontKey" IS NULL)
  `);
  console.log(`Forms to check: ${forms.length}`);

  // Step 4: Match
  let fatherFixed = 0, typeFixed = 0, photoFixed = 0;
  let noMapping = 0, noOldData = 0;

  const fatherUpdates = []; // {formId, fatherName}
  const typeUpdates = [];   // {workerId, typeId}
  const seenWorkerTypes = new Set();

  for (const f of forms) {
    const oldUserIds = companyToOldUsers[f.companyId];
    if (!oldUserIds) { noMapping++; continue; }

    let old = null;
    for (const uid of oldUserIds) {
      old = oldMap[`${uid}:${f.cnic}`];
      if (old) break;
    }
    if (!old) { noOldData++; continue; }

    if (f.fatherName === 'Unknown' && old.fatherName && old.fatherName !== '') {
      fatherUpdates.push({ formId: f.form_id, fatherName: old.fatherName });
      fatherFixed++;
    }

    if (f.workerTypeId === null && old.workerTypeId && !seenWorkerTypes.has(f.workerId)) {
      typeUpdates.push({ workerId: f.workerId, typeId: old.workerTypeId });
      seenWorkerTypes.add(f.workerId);
      typeFixed++;
    }
  }

  console.log(`\nFather names to fix: ${fatherFixed}`);
  console.log(`Worker types to fix: ${typeFixed}`);
  console.log(`No company mapping: ${noMapping}`);
  console.log(`No old data match: ${noOldData}`);

  if (!DRY_RUN) {
    console.log('\n--- Applying father name fixes ---');
    await db.query(`CREATE TEMP TABLE _father_fix (id text, fname text)`);
    for (let i = 0; i < fatherUpdates.length; i += 5000) {
      const batch = fatherUpdates.slice(i, i + 5000);
      const vals = batch.map((_, j) => `($${j*2+1}, $${j*2+2})`).join(',');
      const params = batch.flatMap(u => [u.formId, u.fatherName]);
      await db.query(`INSERT INTO _father_fix (id, fname) VALUES ${vals}`, params);
      if ((i + 5000) % 25000 < 5000) console.log(`  Loaded: ${Math.min(i+5000, fatherUpdates.length)}/${fatherUpdates.length}`);
    }
    const { rowCount: frc } = await db.query(`
      UPDATE criminal_verification_forms cvf
      SET "fatherName" = ff.fname, "updatedAt" = NOW()
      FROM _father_fix ff WHERE cvf.id = ff.id
    `);
    await db.query(`DROP TABLE _father_fix`);
    console.log(`  Father names updated: ${frc}`);

    console.log('\n--- Applying worker type fixes ---');
    await db.query(`CREATE TEMP TABLE _type_fix (wid text, tid int)`);
    for (let i = 0; i < typeUpdates.length; i += 5000) {
      const batch = typeUpdates.slice(i, i + 5000);
      const vals = batch.map((_, j) => `($${j*2+1}, $${j*2+2})`).join(',');
      const params = batch.flatMap(u => [u.workerId, u.typeId]);
      await db.query(`INSERT INTO _type_fix (wid, tid) VALUES ${vals}`, params);
      if ((i + 5000) % 25000 < 5000) console.log(`  Loaded: ${Math.min(i+5000, typeUpdates.length)}/${typeUpdates.length}`);
    }
    const { rowCount: trc } = await db.query(`
      UPDATE workers w SET "workerTypeId" = tf.tid, "updatedAt" = NOW()
      FROM _type_fix tf WHERE w.id = tf.wid AND w."workerTypeId" IS NULL
    `);
    await db.query(`DROP TABLE _type_fix`);
    console.log(`  Worker types updated: ${trc}`);

    console.log(`\n════════════════════════════════════════════════════════════`);
    console.log(`SUMMARY`);
    console.log(`════════════════════════════════════════════════════════════`);
    console.log(`  Father names updated: ${frc}`);
    console.log(`  Worker types updated: ${trc}`);
  } else {
    console.log(`\n[DRY] Would fix ${fatherFixed} father names, ${typeFixed} worker types`);
  }

  await oldDb.end();
  await db.end();
}

run().catch(e => { console.error(e); process.exit(1); });
