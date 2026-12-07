'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'wo-jc-insp-'));
process.env.DB_PATH = path.join(TMP, 'test.db');
process.env.UPLOAD_DIR = path.join(TMP, 'uploads');
process.env.BACKUP_DIR = path.join(TMP, 'backups');
process.env.BACKUP_INTERVAL_MINUTES = '0';
delete process.env.MULTIDB;

const { migrate, run, get, all } = require('../src/db');
const auth = require('../src/lib/auth');
const capabilities = require('../src/lib/capabilities');
const permissions = require('../src/lib/permissions');
const app = require('../src/server');

// Minimal valid 1x1 PNG buffer (with valid PNG signature & chunks)
const TINY_PNG_B64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aN1sAAAAASUVORK5CYII=';
const TINY_PNG_BUF = Buffer.from(TINY_PNG_B64, 'base64');
// Minimal valid JPEG header buffer (SOI + APP0 + EOI)
const TINY_JPG_BUF = Buffer.from([
  0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01,
  0x01, 0x00, 0x00, 0x01, 0x00, 0x01, 0x00, 0x00, 0xff, 0xd9,
]);

let server;
let baseUrl;
let workshopCookie;
let viewerCookie;
let jobId;

async function reqApi(urlPath, { method = 'GET', body = null, formData = null, cookie = workshopCookie } = {}) {
  const headers = {};
  if (cookie) headers.Cookie = cookie;
  let fetchBody;
  if (formData) {
    fetchBody = formData;
  } else if (body !== null) {
    headers['Content-Type'] = 'application/json';
    fetchBody = JSON.stringify(body);
  }
  const res = await fetch(`${baseUrl}${urlPath}`, { method, headers, body: fetchBody });
  const ct = res.headers.get('content-type') || '';
  if (ct.includes('application/json')) {
    return { status: res.status, headers: res.headers, body: await res.json() };
  }
  if (ct.startsWith('image/')) {
    return { status: res.status, headers: res.headers, buffer: Buffer.from(await res.arrayBuffer()) };
  }
  return { status: res.status, headers: res.headers, text: await res.text() };
}

async function loginAs(username, password) {
  const res = await reqApi('/api/auth/login', {
    method: 'POST',
    cookie: null,
    body: { username, password },
  });
  assert.equal(res.status, 200, `Login failed for ${username}`);
  return res.headers.get('set-cookie').split(';')[0];
}

test.before(async () => {
  migrate();
  permissions.seedDefaults();
  capabilities.seedCapabilities();

  run("INSERT OR IGNORE INTO workshops (id, code, name, place, is_default, active) VALUES (1, 'CW', 'Central Workshop', 'Badalgama', 1, 1)");
  run("INSERT OR REPLACE INTO projects (id, code, name, name_norm, active) VALUES (10, 'BDG', 'Badalgama', 'badalgama', 1)");
  run(`
    INSERT INTO assets (id, code, code_norm, registration, type, category, status, in_register, created_at, updated_at)
    VALUES (501, 'EX-10', 'EX10', 'WP-EX-1010', 'Excavator', 'Excavator', 'active', 1, datetime('now'), datetime('now'))
  `);

  const pwHash = auth.hashPassword('Inspect#2026!');
  run("INSERT OR IGNORE INTO roles (name, label, is_system, active) VALUES ('admin', 'Administrator', 1, 1)");
  run("INSERT OR IGNORE INTO roles (name, label, is_system, active) VALUES ('workshop', 'Workshop', 1, 1)");
  run("INSERT OR IGNORE INTO roles (name, label, is_system, active) VALUES ('viewer', 'Viewer', 1, 1)");
  const wsRole = get("SELECT id FROM roles WHERE name = 'workshop'");
  const vwRole = get("SELECT id FROM roles WHERE name = 'viewer'");

  run("INSERT INTO users (id, username, password_hash, full_name, active, must_change_password, workshop_id) VALUES (10, 'mech_lead', ?, 'Mechanic Lead', 1, 0, 1)", pwHash);
  run('INSERT INTO user_roles (user_id, role_id) VALUES (10, ?)', wsRole.id);
  run("INSERT INTO users (id, username, password_hash, full_name, active, must_change_password, workshop_id) VALUES (11, 'readonly_user', ?, 'Read Only Viewer', 1, 0, 1)", pwHash);
  run('INSERT INTO user_roles (user_id, role_id) VALUES (11, ?)', vwRole.id);

  // Create a REQUESTED job card first to test lock-before-approval
  const info = run(`
    INSERT INTO job_cards (job_no, asset_id, project_id, type, description, status, workshop_id, requested_at)
    VALUES ('2026/12/R/901', 501, 10, 'repair', 'Hydraulic boom cylinder seal leak', 'REQUESTED', 1, '2026-12-06')
  `);
  jobId = Number(info.lastInsertRowid);

  await new Promise((resolve) => {
    server = http.createServer(app);
    server.listen(0, '127.0.0.1', () => {
      baseUrl = `http://127.0.0.1:${server.address().port}`;
      resolve();
    });
  });

  workshopCookie = await loginAs('mech_lead', 'Inspect#2026!');
  viewerCookie = await loginAs('readonly_user', 'Inspect#2026!');
});

test.after(() => {
  if (server) server.close();
  try { require('../src/db').db.close(); } catch (_) {}
  try { fs.rmSync(TMP, { recursive: true, force: true }); } catch (_) {}
});

test('Migration 091 creates additive inspection tables and locks stages before approval', async () => {
  const tables = all("SELECT name FROM sqlite_master WHERE type='table' AND name LIKE 'job_card_inspection%'").map((r) => r.name);
  assert.ok(tables.includes('job_card_inspections'));
  assert.ok(tables.includes('job_card_inspection_photos'));

  const detail = await reqApi(`/api/jobs/${jobId}`);
  assert.equal(detail.status, 200);
  assert.ok(detail.body.inspections);
  assert.equal(detail.body.inspections.section_definitions.length, 6);
  assert.equal(detail.body.inspections.stages.BEFORE_WORK.unlocked, false);
  assert.equal(detail.body.inspections.stages.BEFORE_WORK.status, 'LOCKED');
  assert.equal(detail.body.inspections.stages.AFTER_WORK.unlocked, false);

  // Attempting upload while REQUESTED must be rejected with 409
  const blocked = await reqApi(`/api/jobs/${jobId}/inspections/BEFORE_WORK/EXTERIOR/photos`, {
    method: 'POST',
    body: { dataUrl: `data:image/png;base64,${TINY_PNG_B64}`, filename: 'front.png' },
  });
  assert.equal(blocked.status, 409);
});

test('BEFORE_WORK unlocks after approval, supports multipart & JSON uploads, relative URLs, notes, retake & delete', async () => {
  run("UPDATE job_cards SET status = 'APPROVED_OPERATIONS' WHERE id = ?", jobId);

  const st1 = await reqApi(`/api/jobs/${jobId}/inspections`);
  assert.equal(st1.status, 200);
  assert.equal(st1.body.stages.BEFORE_WORK.unlocked, true);
  assert.equal(st1.body.stages.BEFORE_WORK.can_edit, true);
  assert.equal(st1.body.stages.BEFORE_WORK.status_label, 'Pending');
  assert.equal(st1.body.stages.AFTER_WORK.unlocked, false);

  // Reject invalid non-image payload
  const badRes = await reqApi(`/api/jobs/${jobId}/inspections/BEFORE_WORK/EXTERIOR/photos`, {
    method: 'POST',
    body: { dataUrl: 'data:text/html;base64,PHNjcmlwdD5hbGVydCgxKTwvc2NyaXB0Pg==', filename: 'evil.html' },
  });
  assert.equal(badRes.status, 400);

  // Upload multiple photos via multipart FormData (matches mobile XHR upload)
  const fd = new FormData();
  fd.append('photos', new Blob([TINY_PNG_BUF], { type: 'image/png' }), 'boom_left.png');
  fd.append('photos', new Blob([TINY_JPG_BUF], { type: 'image/jpeg' }), 'boom_right.jpg');
  fd.append('caption', 'Initial hydraulic leak check');
  const up1 = await reqApi(`/api/jobs/${jobId}/inspections/BEFORE_WORK/HYDRAULIC/photos`, {
    method: 'POST',
    formData: fd,
  });
  assert.equal(up1.status, 201, `Upload failed: ${JSON.stringify(up1.body)}`);
  assert.equal(up1.body.photos.length, 2);

  const p1 = up1.body.photos[0];
  assert.ok(p1.image_url.startsWith(`/uploads/inspections/job_${jobId}/before_work/hydraulic/`), `Expected relative /uploads/ URL, got ${p1.image_url}`);
  assert.ok(!p1.image_url.includes('localhost'), 'Image URL must never hardcode localhost');
  assert.equal(p1.uploaded_by_id, 10);
  assert.equal(p1.uploaded_by_name, 'Mechanic Lead');
  assert.ok(p1.created_at);
  assert.equal(up1.body.inspections.stages.BEFORE_WORK.status_label, 'Done');
  assert.equal(up1.body.inspections.stages.BEFORE_WORK.photo_count, 2);

  // Serve relative URL with auth -> 200 OK with actual bytes; without auth -> 401
  const unauthImg = await reqApi(p1.image_url, { cookie: null });
  assert.equal(unauthImg.status, 401);
  const authImg = await reqApi(p1.image_url, { cookie: workshopCookie });
  assert.equal(authImg.status, 200);
  assert.equal(authImg.buffer.length, TINY_PNG_BUF.length);

  // Save section remarks
  const noteRes = await reqApi(`/api/jobs/${jobId}/inspections/BEFORE_WORK/HYDRAULIC/notes`, {
    method: 'PUT',
    body: { notes: 'Oil weeping around main boom piston rod seal' },
  });
  assert.equal(noteRes.status, 200);
  assert.equal(noteRes.body.record.notes, 'Oil weeping around main boom piston rod seal');

  // Viewer cannot upload (read-only)
  const viewerAttempt = await reqApi(`/api/jobs/${jobId}/inspections/BEFORE_WORK/EXTERIOR/photos`, {
    method: 'POST',
    cookie: viewerCookie,
    body: { dataUrl: `data:image/png;base64,${TINY_PNG_B64}`, filename: 'nope.png' },
  });
  assert.equal(viewerAttempt.status, 403);

  // Retake photo replaces file on disk and deletes previous file
  const oldAbsPath = path.join(process.env.UPLOAD_DIR, p1.file_path);
  assert.ok(fs.existsSync(oldAbsPath));
  const retakeFd = new FormData();
  retakeFd.append('photo', new Blob([TINY_JPG_BUF], { type: 'image/jpeg' }), 'retake_boom.jpg');
  const retakeRes = await reqApi(`/api/jobs/${jobId}/inspections/photos/${p1.id}/retake`, {
    method: 'POST',
    formData: retakeFd,
  });
  assert.equal(retakeRes.status, 200);
  assert.notEqual(retakeRes.body.photo.file_path, p1.file_path);
  assert.equal(fs.existsSync(oldAbsPath), false, 'Old photo should be removed on retake');
  assert.ok(fs.existsSync(path.join(process.env.UPLOAD_DIR, retakeRes.body.photo.file_path)));

  // Delete second photo removes row and file from disk
  const p2 = up1.body.photos[1];
  const p2Abs = path.join(process.env.UPLOAD_DIR, p2.file_path);
  const delRes = await reqApi(`/api/jobs/${jobId}/inspections/photos/${p2.id}`, { method: 'DELETE' });
  assert.equal(delRes.status, 200);
  assert.equal(fs.existsSync(p2Abs), false);
  assert.equal(delRes.body.inspections.stages.BEFORE_WORK.photo_count, 1);

  // AFTER_WORK must still be locked while APPROVED_OPERATIONS
  const afterLocked = await reqApi(`/api/jobs/${jobId}/inspections/AFTER_WORK/HYDRAULIC/photos`, {
    method: 'POST',
    body: { dataUrl: `data:image/png;base64,${TINY_PNG_B64}`, filename: 'too_early.png' },
  });
  assert.equal(afterLocked.status, 409);
});

test('AFTER_WORK unlocks at WORK_COMPLETE, appears in printable Job Report, and locks read-only on CLOSED', async () => {
  run("UPDATE job_cards SET status = 'WORK_COMPLETE' WHERE id = ?", jobId);

  const afterUp = await reqApi(`/api/jobs/${jobId}/inspections/AFTER_WORK/HYDRAULIC/photos`, {
    method: 'POST',
    body: { dataUrl: `data:image/png;base64,${TINY_PNG_B64}`, filename: 'after_seal_fixed.png', caption: 'New seal pressure tested OK' },
  });
  assert.equal(afterUp.status, 201);
  assert.equal(afterUp.body.inspections.stages.AFTER_WORK.status_label, 'Done');
  assert.equal(afterUp.body.inspections.stages.AFTER_WORK.photo_count, 1);

  // Printable HTML job report includes Before & After inspection summary with relative URLs
  const repRes = await reqApi(`/api/reports/job/${jobId}/report.html`);
  assert.equal(repRes.status, 200);
  assert.ok(repRes.text.includes('Vehicle Photo Inspection Summary'));
  assert.ok(repRes.text.includes('Before Inspection: Done'));
  assert.ok(repRes.text.includes('After Inspection: Done'));
  assert.ok(repRes.text.includes(`/uploads/inspections/job_${jobId}/`));

  // Closing the job card locks inspection edits while preserving read access
  run("UPDATE job_cards SET status = 'CLOSED', closed_at = datetime('now') WHERE id = ?", jobId);
  const closedRead = await reqApi(`/api/jobs/${jobId}/inspections`);
  assert.equal(closedRead.status, 200);
  assert.equal(closedRead.body.stages.BEFORE_WORK.can_edit, false);
  assert.equal(closedRead.body.stages.AFTER_WORK.can_edit, false);
  assert.equal(closedRead.body.total_photos, 2);

  const closedWrite = await reqApi(`/api/jobs/${jobId}/inspections/AFTER_WORK/OTHER/photos`, {
    method: 'POST',
    body: { dataUrl: `data:image/png;base64,${TINY_PNG_B64}`, filename: 'closed.png' },
  });
  assert.equal(closedWrite.status, 409);
});
