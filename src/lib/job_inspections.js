'use strict';

/**
 * Job Card Section-Wise Photo Inspection Engine (Before Work & After Work)
 * ---------------------------------------------------------------------------
 * Stores compressed inspection photos on the local persistent filesystem under:
 *   `${config.uploadDir}/inspections/job_<id>/<stage>/<section>/<file>`
 * and persists lightweight metadata + relative URLs (`/uploads/inspections/...`)
 * in `job_card_inspections` and `job_card_inspection_photos`.
 */

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const config = require('../config');
const { get, all, run, tx } = require('../db');
const jobstate = require('./jobstate');

const INSPECTION_STAGES = Object.freeze([
  { key: 'BEFORE_WORK', label: 'Before Work Inspection', shortLabel: 'Before Work' },
  { key: 'AFTER_WORK', label: 'After Work Inspection', shortLabel: 'After Work' },
]);

const VALID_STAGES = new Set(INSPECTION_STAGES.map((s) => s.key));

const INSPECTION_SECTIONS = Object.freeze([
  {
    key: 'EXTERIOR',
    label: 'Exterior',
    icon: '🚜',
    hint: 'Body, panels, tires/tracks, glass, lights',
  },
  {
    key: 'INTERIOR',
    label: 'Interior / Cabin',
    icon: '🎛️',
    hint: 'Dashboard, controls, odometer / hour-meter reading',
  },
  {
    key: 'ENGINE_MECHANICAL',
    label: 'Engine & Mechanical',
    icon: '⚙️',
    hint: 'Engine bay, belts, hoses, drivetrain, leaks',
  },
  {
    key: 'HYDRAULIC',
    label: 'Hydraulic System',
    icon: '🔧',
    hint: 'Cylinders, hydraulic hoses, pumps, valves, seals',
  },
  {
    key: 'OIL_LEVELS',
    label: 'Oil & Fluid Levels',
    icon: '🛢️',
    hint: 'Engine oil, hydraulic oil, coolant, transmission/brake fluid',
  },
  {
    key: 'OTHER',
    label: 'Other / Additional',
    icon: '📋',
    hint: 'Miscellaneous damage, parts, or notes',
  },
]);

const VALID_SECTIONS = new Set(INSPECTION_SECTIONS.map((s) => s.key));

const BEFORE_UNLOCKED_STATUSES = new Set([
  'APPROVED_OPERATIONS',
  'IN_WORKSHOP',
  'IN_PROGRESS',
  'WORK_COMPLETE',
  'PARTIALLY_CLOSED',
  'CLOSED',
]);

const AFTER_UNLOCKED_STATUSES = new Set([
  'WORK_COMPLETE',
  'PARTIALLY_CLOSED',
  'CLOSED',
]);

const ALLOWED_IMAGE_MIMES = new Map([
  ['image/jpeg', 'jpg'],
  ['image/jpg', 'jpg'],
  ['image/png', 'png'],
  ['image/webp', 'webp'],
]);

const EXT_TO_IMAGE_MIME = new Map([
  ['.jpg', 'image/jpeg'],
  ['.jpeg', 'image/jpeg'],
  ['.png', 'image/png'],
  ['.webp', 'image/webp'],
]);

const MAX_PHOTO_BYTES = 15 * 1024 * 1024; // 15 MB per photo (well above 10 MB floor)
const MAX_PHOTOS_PER_SECTION = 24;
const DATA_URL_RE = /^data:(image\/(?:jpeg|jpg|png|webp));base64,([A-Za-z0-9+/=\s]+)$/i;

function httpError(status, message) {
  const err = new Error(message);
  err.status = status;
  return err;
}

function normalizeStage(raw) {
  const s = String(raw || '').trim().toUpperCase();
  if (!VALID_STAGES.has(s)) {
    throw httpError(400, `Invalid inspection stage "${raw}". Expected BEFORE_WORK or AFTER_WORK.`);
  }
  return s;
}

function normalizeSection(raw) {
  const s = String(raw || '').trim().toUpperCase();
  if (!VALID_SECTIONS.has(s)) {
    throw httpError(
      400,
      `Invalid inspection section "${raw}". Expected one of: ${Array.from(VALID_SECTIONS).join(', ')}.`
    );
  }
  return s;
}

function detectImageMimeFromMagic(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 12) return null;
  // JPEG: FF D8 FF
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return 'image/jpeg';
  // PNG: 89 50 4E 47 0D 0A 1A 0A
  if (
    buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47
    && buf[4] === 0x0d && buf[5] === 0x0a && buf[6] === 0x1a && buf[7] === 0x0a
  ) {
    return 'image/png';
  }
  // WebP: RIFF....WEBP
  if (
    buf[0] === 0x52 && buf[1] === 0x49 && buf[2] === 0x46 && buf[3] === 0x46
    && buf[8] === 0x57 && buf[9] === 0x45 && buf[10] === 0x42 && buf[11] === 0x50
  ) {
    return 'image/webp';
  }
  return null;
}

function resolveValidatedImage({ buffer = null, dataUrl = null, mimeType = '', filename = '' }) {
  let buf = buffer;
  let declaredMime = String(mimeType || '').trim().toLowerCase();

  if (dataUrl) {
    const match = String(dataUrl).trim().match(DATA_URL_RE);
    if (!match) {
      throw httpError(400, 'Invalid image payload. Only JPEG, PNG, or WebP images are allowed.');
    }
    declaredMime = match[1].toLowerCase();
    buf = Buffer.from(match[2].replace(/\s+/g, ''), 'base64');
  }

  if (!buf || !Buffer.isBuffer(buf) || buf.length === 0) {
    throw httpError(400, 'No photo file provided.');
  }
  if (buf.length > MAX_PHOTO_BYTES) {
    throw httpError(
      413,
      `Image is too large (${(buf.length / (1024 * 1024)).toFixed(1)} MB). Maximum allowed size is ${Math.round(MAX_PHOTO_BYTES / (1024 * 1024))} MB.`
    );
  }

  const magicMime = detectImageMimeFromMagic(buf);
  if (!magicMime) {
    throw httpError(400, 'Unsupported or corrupted image file. Please upload a valid JPEG, PNG, or WebP photo.');
  }

  if (declaredMime && declaredMime !== 'application/octet-stream') {
    const normalizedDeclared = declaredMime === 'image/jpg' ? 'image/jpeg' : declaredMime;
    if (!ALLOWED_IMAGE_MIMES.has(normalizedDeclared)) {
      throw httpError(400, `Unsupported image type "${declaredMime}". Allowed formats: JPEG, PNG, WebP.`);
    }
  } else {
    const extMime = EXT_TO_IMAGE_MIME.get(path.extname(String(filename || '')).toLowerCase());
    if (extMime && !ALLOWED_IMAGE_MIMES.has(extMime)) {
      throw httpError(400, 'Unsupported image extension.');
    }
  }

  const ext = ALLOWED_IMAGE_MIMES.get(magicMime);
  return { buffer: buf, mimeType: magicMime, ext };
}

/**
 * Evaluate availability & editability for BEFORE_WORK and AFTER_WORK stages
 * based on Job Card workflow status.
 */
function stageEligibility(job, existingAfterCount = 0) {
  const status = String((job && job.status) || '').toUpperCase();
  const isOpen = jobstate.isOpen(status);

  const beforeUnlocked = BEFORE_UNLOCKED_STATUSES.has(status);
  const beforeCanEdit = beforeUnlocked && isOpen;

  const afterUnlocked = AFTER_UNLOCKED_STATUSES.has(status) || existingAfterCount > 0;
  const afterCanEdit = status === 'WORK_COMPLETE';

  return {
    status,
    is_open: isOpen,
    BEFORE_WORK: {
      unlocked: beforeUnlocked,
      can_edit: beforeCanEdit,
      lock_reason: beforeUnlocked
        ? (beforeCanEdit ? null : `Job card is ${status.replace(/_/g, ' ')} — inspection photos are read-only.`)
        : 'Before-Work Inspection becomes available immediately after the Job Card is Approved.',
    },
    AFTER_WORK: {
      unlocked: afterUnlocked,
      can_edit: afterCanEdit,
      lock_reason: afterUnlocked
        ? (afterCanEdit ? null : `Job card is ${status.replace(/_/g, ' ')} — after-work photos can only be modified while Work Complete (before close-out).`)
        : 'After-Work Inspection becomes available once workshop repairs are marked Work Complete.',
    },
  };
}

function getInspectionUploadDir(jobCardId, stage, section) {
  const dir = path.resolve(
    config.uploadDir,
    'inspections',
    `job_${Number(jobCardId)}`,
    String(stage).toLowerCase(),
    String(section).toLowerCase()
  );
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

function safeUnlinkRelative(relPath) {
  if (!relPath) return;
  try {
    const base = path.resolve(config.uploadDir);
    const abs = path.resolve(base, relPath);
    if (abs.startsWith(base + path.sep) && fs.existsSync(abs)) {
      fs.unlinkSync(abs);
    }
  } catch (err) {
    console.warn(`[job_inspections] failed to remove file ${relPath}:`, err.message);
  }
}

function formatPhotoRow(row) {
  if (!row) return null;
  const normalizedPath = String(row.file_path || '').replace(/\\/g, '/').replace(/^\/+/, '');
  const relativeUrl = row.image_url && String(row.image_url).startsWith('/uploads/')
    ? row.image_url
    : `/uploads/${normalizedPath}`;
  return {
    id: row.id,
    inspection_id: row.inspection_id,
    job_card_id: row.job_card_id,
    stage: row.stage,
    section: row.section,
    file_path: normalizedPath,
    image_url: relativeUrl,
    file_name: row.file_name,
    mime_type: row.mime_type,
    file_size: row.file_size,
    caption: row.caption || '',
    uploaded_by_id: row.uploaded_by_id,
    uploaded_by_name: row.uploaded_by_full_name || row.uploaded_by_username || 'Workshop User',
    created_at: row.created_at,
  };
}

function getJobInspectionData(jobId, opts = {}) {
  const id = Number(jobId);
  const job = opts.job || get('SELECT id, job_no, status, workshop_id FROM job_cards WHERE id = ?', id);
  if (!job) return null;

  const sectionNotes = all(
    `SELECT i.*, u.full_name AS updated_by_full_name, u.username AS updated_by_username
       FROM job_card_inspections i
       LEFT JOIN users u ON u.id = i.updated_by
      WHERE i.job_card_id = ?
      ORDER BY i.stage, i.section`,
    id
  );

  const photos = all(
    `SELECT p.*, u.full_name AS uploaded_by_full_name, u.username AS uploaded_by_username
       FROM job_card_inspection_photos p
       LEFT JOIN users u ON u.id = p.uploaded_by_id
      WHERE p.job_card_id = ?
      ORDER BY p.created_at ASC, p.id ASC`,
    id
  ).map(formatPhotoRow);

  const notesMap = new Map();
  for (const n of sectionNotes) {
    notesMap.set(`${n.stage}:${n.section}`, {
      id: n.id,
      notes: n.notes || '',
      updated_by: n.updated_by,
      updated_by_name: n.updated_by_full_name || n.updated_by_username || null,
      updated_at: n.updated_at,
    });
  }

  const photosByStageSection = new Map();
  let beforeCount = 0;
  let afterCount = 0;
  const beforeSectionsDone = new Set();
  const afterSectionsDone = new Set();

  for (const p of photos) {
    const key = `${p.stage}:${p.section}`;
    const list = photosByStageSection.get(key) || [];
    list.push(p);
    photosByStageSection.set(key, list);
    if (p.stage === 'BEFORE_WORK') {
      beforeCount++;
      beforeSectionsDone.add(p.section);
    } else if (p.stage === 'AFTER_WORK') {
      afterCount++;
      afterSectionsDone.add(p.section);
    }
  }

  const eligibility = stageEligibility(job, afterCount);
  const readOnlyScope = Boolean(opts.readOnly);

  const buildStagePayload = (stageKey) => {
    const meta = INSPECTION_STAGES.find((s) => s.key === stageKey);
    const stageElig = eligibility[stageKey];
    const photoCount = stageKey === 'BEFORE_WORK' ? beforeCount : afterCount;
    const coveredSections = stageKey === 'BEFORE_WORK' ? beforeSectionsDone.size : afterSectionsDone.size;

    const sections = {};
    for (const sec of INSPECTION_SECTIONS) {
      const key = `${stageKey}:${sec.key}`;
      const noteRec = notesMap.get(key) || null;
      const secPhotos = photosByStageSection.get(key) || [];
      sections[sec.key] = {
        section: sec.key,
        label: sec.label,
        icon: sec.icon,
        hint: sec.hint,
        notes: noteRec ? noteRec.notes : '',
        notes_updated_at: noteRec ? noteRec.updated_at : null,
        notes_updated_by_name: noteRec ? noteRec.updated_by_name : null,
        photo_count: secPhotos.length,
        photos: secPhotos,
      };
    }

    let statusLabel = 'Locked';
    let statusCode = 'LOCKED';
    if (stageElig.unlocked) {
      if (photoCount > 0) {
        statusLabel = 'Done';
        statusCode = 'DONE';
      } else {
        statusLabel = 'Pending';
        statusCode = 'PENDING';
      }
    }

    return {
      stage: stageKey,
      label: meta.label,
      short_label: meta.shortLabel,
      unlocked: stageElig.unlocked,
      can_edit: stageElig.can_edit && !readOnlyScope,
      lock_reason: readOnlyScope && stageElig.can_edit
        ? 'Read-only access for another workshop.'
        : stageElig.lock_reason,
      status: statusCode,
      status_label: statusLabel,
      photo_count: photoCount,
      sections_with_photos: coveredSections,
      total_sections: INSPECTION_SECTIONS.length,
      sections,
    };
  };

  return {
    job_card_id: id,
    job_no: job.job_no,
    job_status: job.status,
    is_open: eligibility.is_open,
    section_definitions: INSPECTION_SECTIONS,
    stage_definitions: INSPECTION_STAGES,
    stages: {
      BEFORE_WORK: buildStagePayload('BEFORE_WORK'),
      AFTER_WORK: buildStagePayload('AFTER_WORK'),
    },
    total_photos: beforeCount + afterCount,
  };
}

function ensureInspectionRow(jobCardId, stage, section, userId) {
  let row = get(
    'SELECT id FROM job_card_inspections WHERE job_card_id = ? AND stage = ? AND section = ?',
    jobCardId, stage, section
  );
  if (!row) {
    const info = run(
      `INSERT INTO job_card_inspections (job_card_id, stage, section, notes, updated_by)
       VALUES (?, ?, ?, NULL, ?)`,
      jobCardId, stage, section, userId || null
    );
    row = { id: info.lastInsertRowid };
  }
  return row.id;
}

function assertStageWritable(job, stage) {
  const elig = stageEligibility(job);
  const st = elig[stage];
  if (!st || !st.unlocked || !st.can_edit) {
    throw httpError(409, (st && st.lock_reason) || 'This inspection stage is not currently open for editing.');
  }
}

function saveInspectionPhoto({
  jobCardId,
  stage,
  section,
  buffer = null,
  dataUrl = null,
  filename = '',
  mimeType = '',
  caption = '',
  userId = null,
}) {
  const jId = Number(jobCardId);
  const job = get('SELECT id, job_no, status, workshop_id FROM job_cards WHERE id = ?', jId);
  if (!job) throw httpError(404, 'Job card not found');

  const normStage = normalizeStage(stage);
  const normSection = normalizeSection(section);
  assertStageWritable(job, normStage);

  const countRow = get(
    'SELECT COUNT(*) AS c FROM job_card_inspection_photos WHERE job_card_id = ? AND stage = ? AND section = ?',
    jId, normStage, normSection
  );
  if ((countRow && countRow.c) >= MAX_PHOTOS_PER_SECTION) {
    throw httpError(
      409,
      `Maximum ${MAX_PHOTOS_PER_SECTION} photos per section reached. Delete or retake an existing photo first.`
    );
  }

  const validated = resolveValidatedImage({ buffer, dataUrl, mimeType, filename });
  const targetDir = getInspectionUploadDir(jId, normStage, normSection);
  const storedName = `${Date.now()}_${crypto.randomBytes(6).toString('hex')}.${validated.ext}`;
  const absPath = path.join(targetDir, storedName);
  const relPath = path.posix.join(
    'inspections',
    `job_${jId}`,
    normStage.toLowerCase(),
    normSection.toLowerCase(),
    storedName
  );
  const imageUrl = `/uploads/${relPath}`;

  fs.writeFileSync(absPath, validated.buffer);

  const cleanFileName = String(filename || storedName).replace(/[^\w.\-\s()]/g, '_').slice(0, 140) || storedName;
  const cleanCaption = caption != null && String(caption).trim()
    ? String(caption).trim().slice(0, 400)
    : null;

  let photoId;
  try {
    photoId = tx(() => {
      const inspId = ensureInspectionRow(jId, normStage, normSection, userId);
      const info = run(
        `INSERT INTO job_card_inspection_photos (
           inspection_id, job_card_id, stage, section, file_path, image_url,
           file_name, mime_type, file_size, caption, uploaded_by_id
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        inspId,
        jId,
        normStage,
        normSection,
        relPath,
        imageUrl,
        cleanFileName,
        validated.mimeType,
        validated.buffer.length,
        cleanCaption,
        userId || null
      );
      run(
        "UPDATE job_card_inspections SET updated_by = ?, updated_at = datetime('now') WHERE id = ?",
        userId || null,
        inspId
      );
      return info.lastInsertRowid;
    });
  } catch (err) {
    safeUnlinkRelative(relPath);
    throw err;
  }

  return getInspectionPhotoById(photoId);
}

function getInspectionPhotoById(photoId) {
  const row = get(
    `SELECT p.*, u.full_name AS uploaded_by_full_name, u.username AS uploaded_by_username
       FROM job_card_inspection_photos p
       LEFT JOIN users u ON u.id = p.uploaded_by_id
      WHERE p.id = ?`,
    Number(photoId)
  );
  return formatPhotoRow(row);
}

function saveSectionNotes({ jobCardId, stage, section, notes = '', userId = null }) {
  const jId = Number(jobCardId);
  const job = get('SELECT id, job_no, status, workshop_id FROM job_cards WHERE id = ?', jId);
  if (!job) throw httpError(404, 'Job card not found');

  const normStage = normalizeStage(stage);
  const normSection = normalizeSection(section);
  assertStageWritable(job, normStage);

  const cleanNotes = String(notes || '').trim().slice(0, 1000) || null;
  run(
    `INSERT INTO job_card_inspections (job_card_id, stage, section, notes, updated_by)
     VALUES (?, ?, ?, ?, ?)
     ON CONFLICT(job_card_id, stage, section)
     DO UPDATE SET notes = excluded.notes, updated_by = excluded.updated_by, updated_at = datetime('now')`,
    jId,
    normStage,
    normSection,
    cleanNotes,
    userId || null
  );

  const row = get(
    `SELECT i.*, u.full_name AS updated_by_full_name, u.username AS updated_by_username
       FROM job_card_inspections i
       LEFT JOIN users u ON u.id = i.updated_by
      WHERE i.job_card_id = ? AND i.stage = ? AND i.section = ?`,
    jId,
    normStage,
    normSection
  );

  return {
    id: row.id,
    job_card_id: row.job_card_id,
    stage: row.stage,
    section: row.section,
    notes: row.notes || '',
    updated_by: row.updated_by,
    updated_by_name: row.updated_by_full_name || row.updated_by_username || null,
    updated_at: row.updated_at,
  };
}

function updatePhotoCaption({ jobCardId, photoId, caption = '' }) {
  const jId = Number(jobCardId);
  const pId = Number(photoId);
  const job = get('SELECT id, job_no, status, workshop_id FROM job_cards WHERE id = ?', jId);
  if (!job) throw httpError(404, 'Job card not found');

  const photo = get('SELECT * FROM job_card_inspection_photos WHERE id = ? AND job_card_id = ?', pId, jId);
  if (!photo) throw httpError(404, 'Inspection photo not found');

  assertStageWritable(job, photo.stage);

  const cleanCaption = String(caption || '').trim().slice(0, 400) || null;
  run('UPDATE job_card_inspection_photos SET caption = ? WHERE id = ?', cleanCaption, pId);
  return getInspectionPhotoById(pId);
}

function deleteInspectionPhoto({ jobCardId, photoId }) {
  const jId = Number(jobCardId);
  const pId = Number(photoId);
  const job = get('SELECT id, job_no, status, workshop_id FROM job_cards WHERE id = ?', jId);
  if (!job) throw httpError(404, 'Job card not found');

  const photo = get('SELECT * FROM job_card_inspection_photos WHERE id = ? AND job_card_id = ?', pId, jId);
  if (!photo) throw httpError(404, 'Inspection photo not found');

  assertStageWritable(job, photo.stage);

  tx(() => {
    run('DELETE FROM job_card_inspection_photos WHERE id = ?', pId);
  });
  safeUnlinkRelative(photo.file_path);

  return { ok: true, deleted_id: pId, stage: photo.stage, section: photo.section };
}

function retakeInspectionPhoto({
  jobCardId,
  photoId,
  buffer = null,
  dataUrl = null,
  filename = '',
  mimeType = '',
  caption = undefined,
  userId = null,
}) {
  const jId = Number(jobCardId);
  const pId = Number(photoId);
  const job = get('SELECT id, job_no, status, workshop_id FROM job_cards WHERE id = ?', jId);
  if (!job) throw httpError(404, 'Job card not found');

  const existing = get('SELECT * FROM job_card_inspection_photos WHERE id = ? AND job_card_id = ?', pId, jId);
  if (!existing) throw httpError(404, 'Inspection photo not found');

  assertStageWritable(job, existing.stage);

  const validated = resolveValidatedImage({ buffer, dataUrl, mimeType, filename });
  const targetDir = getInspectionUploadDir(jId, existing.stage, existing.section);
  const storedName = `${Date.now()}_${crypto.randomBytes(6).toString('hex')}.${validated.ext}`;
  const absPath = path.join(targetDir, storedName);
  const relPath = path.posix.join(
    'inspections',
    `job_${jId}`,
    existing.stage.toLowerCase(),
    existing.section.toLowerCase(),
    storedName
  );
  const imageUrl = `/uploads/${relPath}`;

  fs.writeFileSync(absPath, validated.buffer);

  const cleanFileName = String(filename || storedName).replace(/[^\w.\-\s()]/g, '_').slice(0, 140) || storedName;
  const nextCaption = caption !== undefined
    ? (String(caption || '').trim().slice(0, 400) || null)
    : existing.caption;

  try {
    tx(() => {
      run(
        `UPDATE job_card_inspection_photos
            SET file_path = ?, image_url = ?, file_name = ?, mime_type = ?, file_size = ?,
                caption = ?, uploaded_by_id = ?, created_at = datetime('now')
          WHERE id = ?`,
        relPath,
        imageUrl,
        cleanFileName,
        validated.mimeType,
        validated.buffer.length,
        nextCaption,
        userId || null,
        pId
      );
      if (existing.inspection_id) {
        run(
          "UPDATE job_card_inspections SET updated_by = ?, updated_at = datetime('now') WHERE id = ?",
          userId || null,
          existing.inspection_id
        );
      }
    });
  } catch (err) {
    safeUnlinkRelative(relPath);
    throw err;
  }

  safeUnlinkRelative(existing.file_path);
  return getInspectionPhotoById(pId);
}

module.exports = {
  INSPECTION_STAGES,
  INSPECTION_SECTIONS,
  VALID_STAGES,
  VALID_SECTIONS,
  MAX_PHOTO_BYTES,
  MAX_PHOTOS_PER_SECTION,
  stageEligibility,
  getJobInspectionData,
  saveInspectionPhoto,
  getInspectionPhotoById,
  saveSectionNotes,
  updatePhotoCaption,
  deleteInspectionPhoto,
  retakeInspectionPhoto,
};
