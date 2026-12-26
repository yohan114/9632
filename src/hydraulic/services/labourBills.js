'use strict';

/**
 * Workshop Labour Bills Cryptographic & Pure Helper Module.
 *
 * All live PostgreSQL labour bill queries, workflow transitions, hash-chain
 * verification, and sealed-archive endpoints live in
 * `src/db/repos/hydraulicExtraPostgres.js` and `src/hydraulic/routes/labourBills.js`.
 *
 * This module provides durable AES-256-GCM sealing/unsealing, deterministic
 * SHA-256 hashing helpers, labour line classification, and scheduler cleanup.
 */

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const money = require('../lib/money');
const config = require('../../config');

const LABOUR_RE = /technical|crimp|weld|lathe/i;
const NON_LABOUR_RE = /fitting|rod|sundr/i;

function isLabourItem(desc) {
  const d = String(desc || '');
  return LABOUR_RE.test(d) && !NON_LABOUR_RE.test(d);
}

// Persisted encryption key for sealed labour bill archives (AES-256-GCM)
// Fail-closed durable key management (KEY-01)
const KEY_FILE = process.env.HYDRAULIC_LABOUR_BILL_KEY_PATH
  ? path.resolve(process.env.HYDRAULIC_LABOUR_BILL_KEY_PATH)
  : config.hydraulicLabourBillKeyPath;

function loadOrCreateEncryptionKey() {
  if (process.env.LABOUR_BILL_SECRET || process.env.HYDRAULIC_LABOUR_BILL_SECRET) {
    return crypto.createHash('sha256')
      .update(process.env.LABOUR_BILL_SECRET || process.env.HYDRAULIC_LABOUR_BILL_SECRET)
      .digest();
  }
  if (fs.existsSync(KEY_FILE)) {
    try {
      const hex = fs.readFileSync(KEY_FILE, 'utf8').trim();
      if (hex && hex.length === 64) return Buffer.from(hex, 'hex');
      throw new Error(`Corrupted key file: invalid key length ${hex ? hex.length : 0}`);
    } catch (err) {
      throw new Error(`Failed to read labour bill encryption key file: ${err.message}`);
    }
  }
  const key = crypto.randomBytes(32);
  try {
    fs.mkdirSync(path.dirname(KEY_FILE), { recursive: true });
    fs.writeFileSync(KEY_FILE, key.toString('hex'), { mode: 0o600 });
  } catch (err) {
    throw new Error(`Failed to persist labour bill encryption key to disk: ${err.message}`);
  }
  return key;
}

const SEAL_KEY = loadOrCreateEncryptionKey();

function encryptSealedPayload(payload) {
  if (!SEAL_KEY) throw new Error('Encryption key not loaded');
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', SEAL_KEY, iv);
  const jsonStr = JSON.stringify(payload);
  const encrypted = Buffer.concat([cipher.update(jsonStr, 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  const contentHash = crypto.createHash('sha256').update(jsonStr, 'utf8').digest('hex');
  return {
    sealedBlob: encrypted.toString('base64'),
    iv: iv.toString('hex'),
    tag: tag.toString('hex'),
    contentHash,
  };
}

function decryptSealedPayload(sealedBlob, ivHex, tagHex) {
  if (!SEAL_KEY) throw new Error('Encryption key not loaded');
  const iv = Buffer.from(ivHex, 'hex');
  const tag = Buffer.from(tagHex, 'hex');
  const decipher = crypto.createDecipheriv('aes-256-gcm', SEAL_KEY, iv);
  decipher.setAuthTag(tag);
  const decrypted = Buffer.concat([decipher.update(Buffer.from(sealedBlob, 'base64')), decipher.final()]);
  const jsonStr = decrypted.toString('utf8');
  return JSON.parse(jsonStr);
}

/** Compute deterministic SHA-256 hash of bill items including itemized breakdowns (INT-01) */
function computeContentHash(items, totals) {
  const sorted = [...items].sort((a, b) => a.InvoiceID - b.InvoiceID);
  const canon = JSON.stringify({
    items: sorted.map((i) => ({
      invId: i.InvoiceID,
      invNo: i.InvoiceNo,
      crimp: money.round2(i.Crimping || 0),
      weld: money.round2(i.Welding || 0),
      lathe: money.round2(i.Lathe || 0),
      tech: money.round2(i.Technical || 0),
      tot: money.round2(i.LineTotal || 0),
    })),
    total: money.round2(totals.totalAmount),
    count: totals.jobCount,
  });
  return crypto.createHash('sha256').update(canon, 'utf8').digest('hex');
}

/** Compute hash for chained approval log record covering actor role & status transitions (INT-02) */
function computeApprovalRecordHash(prevHash, seq, stage, action, actorId, actorRole, statusFrom, statusTo, at, signedHash, note) {
  const payload = `${prevHash}:${seq}:${stage}:${action}:${actorId}:${actorRole || ''}:${statusFrom || ''}:${statusTo || ''}:${at}:${signedHash}:${note || ''}`;
  return crypto.createHash('sha256').update(payload, 'utf8').digest('hex');
}

function stopLabourBillScheduler() {
  // Periodic PostgreSQL labour bill triggers run via src/lib/pg_schedulers.js.
}

module.exports = {
  isLabourItem,
  encryptSealedPayload,
  decryptSealedPayload,
  computeContentHash,
  computeApprovalRecordHash,
  stopLabourBillScheduler,
};
