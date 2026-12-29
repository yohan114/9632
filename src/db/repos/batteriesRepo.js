'use strict';

const { readOne, readAll, resolveAsset } = require('./assetsRepo');
const { auditAsync } = require('./authRepo');
const TyreBatteryStockService = require('../../services/inventory/TyreBatteryStockService');
const { coreDb } = require('../runtime');
const { MAX_PHOTOS, photoError } = require('../../lib/unit_photos');
const { require_, toInt, toNum } = require('../../lib/http');

const MAX_PER_VEHICLE = 2;
const today = () => new Date().toISOString().slice(0, 10);
const core = (db, name) => db.withSchema('core').table(name);
const lockRow = (db) => db.client === 'postgres' ? ' FOR UPDATE' : '';
const response = (status, body, audit) => ({ status, body, audit });
const error = (status, message) => response(status, { error: message });
const missing = () => error(404, 'Battery not found');

async function legacyStore(db, locationId) {
  const mapped = await db.get(`SELECT legacy_store_id FROM ${core(db, 'store_location_mappings')}
    WHERE store_location_id = ? LIMIT 1`, [locationId]);
  if (mapped) return Number(mapped.legacy_store_id) || null;
  const location = await db.get(`SELECT workshop_id FROM ${core(db, 'store_locations')} WHERE id = ?`, [locationId]);
  return Number(location?.workshop_id) || null;
}

async function homeStore(db, user, defaultId) {
  const effective = user && !user.isAllSitesMode && user.activeWorkshopId;
  const home = effective || (await db.get(`SELECT w.id FROM ${core(db, 'users')} u
    JOIN ${core(db, 'workshops')} w ON w.id = u.workshop_id AND w.active = TRUE WHERE u.id = ?`, [user?.id ?? null]))?.id;
  if (!home) return defaultId;
  const now = new Date();
  const localDate = new Date(now.getTime() - now.getTimezoneOffset() * 60000).toISOString().slice(0, 10);
  const store = await db.get(`SELECT CASE WHEN own_store = TRUE AND (store_opened IS NULL OR store_opened <= ?)
    THEN id ELSE uses_store END AS id FROM ${core(db, 'workshops')} WHERE id = ?`, [localDate, home]);
  return Number(store?.id) || defaultId;
}

async function storeContext(db, user) {
  const workshops = core(db, 'workshops');
  const main = await db.get(`SELECT id FROM ${workshops} WHERE is_default = TRUE ORDER BY id LIMIT 1`);
  const defaultId = Number(main?.id) || null;
  if (user && !user.isAllSitesMode && user.activeStoreId) {
    return { defaultId, ownId: await legacyStore(db, user.activeStoreId) };
  }
  const unrestricted = { defaultId, ownId: null };
  if (user?.roles?.includes('admin') || user?.caps?.includes('workshops.all')) return unrestricted;
  const flag = await db.get(`SELECT value FROM ${core(db, 'settings')} WHERE key = 'workshops_separate'`);
  if (flag?.value !== '1') return unrestricted;
  const active = await db.all(`SELECT own_store FROM ${workshops} WHERE active = TRUE`);
  if (active.length < 2) return unrestricted;
  const assigned = await db.get(`SELECT sl.id FROM ${core(db, 'store_location_access')} sla
    JOIN ${core(db, 'store_locations')} sl ON sl.id = sla.store_location_id WHERE sla.user_id = ?
    ORDER BY CASE sl.store_type WHEN 'SITE_STORE' THEN 1 WHEN 'MAIN_STORE' THEN 2
      WHEN 'MAIN_WORKSHOP_STORE' THEN 3 WHEN 'SITE_WORKSHOP_STORE' THEN 4 ELSE 5 END, sl.name LIMIT 1`, [user?.id ?? null]);
  const ownId = assigned && await legacyStore(db, assigned.id);
  if (ownId) return { defaultId, ownId };
  if (active.filter((workshop) => workshop.own_store).length <= 1) return unrestricted;
  return { defaultId, ownId: await homeStore(db, user, defaultId) };
}

function filterFor(store, column) {
  return store.ownId == null
    ? { sql: '', params: [] }
    : { sql: `COALESCE(${column}, ?) = ?`, params: [store.defaultId, store.ownId] };
}

async function storeFilter(user, column) {
  return filterFor(await storeContext(coreDb(), user), column);
}

async function storeRefusal(db, { defaultId, ownId }, storeId) {
  const at = Number(storeId) || defaultId;
  if (ownId == null || at === ownId) return null;
  const w = await readOne(db, `SELECT id, name FROM ${core(db, 'workshops')} WHERE id = ?`, [at]);
  return { error: `This battery is in ${w ? w.name : 'another workshop'}'s store.`, other_workshop: w || null };
}

async function list(db, query, store) {
  const clauses = [];
  const params = [];
  if (query.asset_id) { clauses.push('b.current_asset_id = ?'); params.push(toInt(query.asset_id)); }
  if (query.state) { clauses.push('b.state = ?'); params.push(query.state); }
  if (query.q) {
    const like = db.client === 'postgres' ? 'ILIKE' : 'LIKE';
    clauses.push(`(b.serial_no ${like} ? OR b.brand ${like} ?)`);
    params.push(`%${query.q}%`, `%${query.q}%`);
  }
  const own = filterFor(store, 'b.store_id');
  if (own.sql) { clauses.push(own.sql); params.push(...own.params); }
  const where = clauses.length ? 'WHERE ' + clauses.join(' AND ') : '';
  const batteries = db.table('batteries');
  return readAll(db, `SELECT b.id, b.serial_no, b.brand, b.capacity_ah, b.condition, b.purchase_date, b.warranty_date,
      b.current_asset_id, b.state, CASE WHEN b.photo_path IS NOT NULL AND b.photo_path <> '' THEN 1 ELSE 0 END AS has_photo,
      (SELECT COUNT(*) FROM ${db.table('battery_photos')} p WHERE p.battery_id = b.id) AS photo_count,
      (SELECT COUNT(*) FROM ${batteries} s WHERE s.current_asset_id = b.current_asset_id) AS on_vehicle,
      a.code AS current_asset_code
    FROM ${batteries} b LEFT JOIN ${core(db, 'assets')} a ON a.id = b.current_asset_id ${where} ORDER BY b.serial_no`, params);
}

async function warrantyRadar(db, store, daysAhead = 60) {
  const end = new Date(Date.now() + daysAhead * 86400 * 1000).toISOString().slice(0, 10);
  const filter = store.ownId == null ? '' : ' AND COALESCE(b.store_id, ?) = ?';
  const sp = store.ownId == null ? [] : [store.defaultId, store.ownId];
  const batteries = db.table('batteries');
  const expiring = await readAll(db, `SELECT b.*, a.code AS current_asset_code, a.code AS asset_code
    FROM ${batteries} b LEFT JOIN ${core(db, 'assets')} a ON a.id = b.current_asset_id
    WHERE b.warranty_date IS NOT NULL AND b.warranty_date >= ? AND b.warranty_date <= ?
      AND b.state <> 'decommissioned'${filter} ORDER BY b.warranty_date`, [today(), end, ...sp]);
  const idle_in_store = await readAll(db, `SELECT b.* FROM ${batteries} b WHERE b.state = 'in_store'${filter} ORDER BY b.serial_no`, sp);
  return { expiring, idle_in_store };
}

const storeForId = (db, id) => db.get(`SELECT store_id FROM ${db.table('batteries')} WHERE id = ?`, [id]);
const byId = (db, id, lock = false) => readOne(db, `SELECT * FROM ${db.table('batteries')} WHERE id = ?${lock ? lockRow(db) : ''}`, [id]);
const bySerial = (db, serial) => readOne(db, `SELECT * FROM ${db.table('batteries')} WHERE serial_no = ?`, [serial]);
const eventById = (db, id) => readOne(db, `SELECT * FROM ${db.table('battery_events')} WHERE id = ?`, [id]);
const assetById = (db, id) => readOne(db, `SELECT * FROM ${core(db, 'assets')} WHERE id = ?`, [id]);

function photosOf(db, id) {
  return readAll(db, `SELECT p.id, p.seq, p.photo, p.note, p.uploaded_at, u.username AS uploaded_by_name
    FROM ${db.table('battery_photos')} p LEFT JOIN ${core(db, 'users')} u ON u.id = p.uploaded_by
    WHERE p.battery_id = ? ORDER BY p.seq, p.id`, [id]);
}

async function detail(db, id) {
  const batteries = db.table('batteries');
  const assets = core(db, 'assets');
  const battery = await readOne(db, `SELECT b.*, a.code AS current_asset_code FROM ${batteries} b
    LEFT JOIN ${assets} a ON a.id = b.current_asset_id WHERE b.id = ?`, [id]);
  if (!battery) return null;
  const events = await readAll(db, `SELECT e.*, af.code AS from_asset_code, at2.code AS to_asset_code, u.username
    FROM ${db.table('battery_events')} e LEFT JOIN ${assets} af ON af.id = e.from_asset_id
    LEFT JOIN ${assets} at2 ON at2.id = e.to_asset_id LEFT JOIN ${core(db, 'users')} u ON u.id = e.user_id
    WHERE e.battery_id = ? ORDER BY e.id DESC`, [id]);
  const on_same_vehicle = battery.current_asset_id
    ? await readAll(db, `SELECT id, serial_no, brand, capacity_ah, state, warranty_date FROM ${batteries}
      WHERE current_asset_id = ? AND id <> ? ORDER BY serial_no`, [battery.current_asset_id, id])
    : [];
  return { battery, events, photos: await photosOf(db, id), max_photos: MAX_PHOTOS, on_same_vehicle, max_per_vehicle: MAX_PER_VEHICLE };
}

const photoInputs = (body) => (Array.isArray(body.photos) ? body.photos : [body.photo_path]).filter(Boolean);
const assetIdFrom = async (db, id, text) => toInt(id) || (text && (await resolveAsset(text, { source: 'battery' }, db.withSchema('core'))).assetId) || null;

async function vehicleFullError(db, assetId, exceptId = 0) {
  if (!assetId) return null;
  // Serialize installs to the same destination, including requests bearing different keys.
  const lock = db.client === 'postgres' ? ' FOR NO KEY UPDATE' : '';
  const asset = await db.get(`SELECT code, registration FROM ${core(db, 'assets')} WHERE id = ?${lock}`, [assetId]);
  const on = await db.all(`SELECT serial_no FROM ${db.table('batteries')}
    WHERE current_asset_id = ? AND id <> ? ORDER BY serial_no`, [assetId, exceptId]);
  if (on.length < MAX_PER_VEHICLE) return null;
  const name = asset?.code || asset?.registration || `asset ${assetId}`;
  return error(409, `${name} already has ${on.length} batteries (${on.map((b) => b.serial_no).join(', ')}). `
    + 'Return or decommission the one coming off first, then install this one.');
}

async function insertEvent(db, { batteryId, type, from = null, to = null, reason = null, mtn = null, photo = null, userId, date = today() }) {
  const { lastInsertRowid } = await db.run(`INSERT INTO ${db.table('battery_events')}
    (battery_id, event_type, from_asset_id, to_asset_id, reason, mtn_ref, photo_path, user_id, event_date)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`, [batteryId, type, from, to, reason, mtn, photo, userId, date], { returning: 'id' });
  return lastInsertRowid;
}

function addPhoto(db, id, seq, photo, userId, note) {
  return db.run(`INSERT INTO ${db.table('battery_photos')} (battery_id, seq, photo, uploaded_by, note)
    VALUES (?, ?, ?, ?, ?)`, [id, seq, photo, userId || null, note || null]);
}

function changeState(db, id, asset, state) {
  return db.run(`UPDATE ${db.table('batteries')} SET current_asset_id = ?, state = ? WHERE id = ?`, [asset, state, id]);
}

async function audited(db, userId, id, action, after, status, body) {
  const audit = { userId, entity: 'battery', entityId: Number(id), action, after };
  await auditAsync({ ...audit, notify: false }, db.withSchema('core'));
  return response(status, body, audit);
}

async function create(db, req, store) {
  const b = req.body;
  require_(b, ['serial_no']);
  // Older PG schemas may lack the per-workshop serial constraint in MTR. Keep the
  // duplicate check and insert serialized there as well as against the normal unique index.
  if (db.client === 'postgres') {
    await db.query('SELECT pg_advisory_xact_lock(hashtextextended(?, 0))', [`${db.schema}:battery-serial:${b.serial_no}`]);
  }
  if (await bySerial(db, b.serial_no)) return error(409, 'Serial already exists');
  const photos = photoInputs(b);
  if (photos.length > MAX_PHOTOS) return error(409, `At most ${MAX_PHOTOS} photos per battery`);
  for (const photo of photos) {
    const invalid = photoError(photo);
    if (invalid) return error(invalid.status, invalid.error);
  }
  const assetId = await assetIdFrom(db, b.current_asset_id, b.current_asset);
  const full = await vehicleFullError(db, assetId);
  if (full) return full;
  const state = b.state || (assetId ? 'installed' : 'in_store');
  const storeId = await homeStore(db, req.user, store.defaultId);
  const { lastInsertRowid: id } = await db.run(`INSERT INTO ${db.table('batteries')}
    (serial_no, brand, capacity_ah, condition, purchase_date, warranty_date, current_asset_id, state, photo_path, store_id)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`, [b.serial_no, b.brand || null, toNum(b.capacity_ah), b.condition === 'old' ? 'old' : 'new',
    b.purchase_date || null, b.warranty_date || null, assetId, state, photos[0] || null, storeId], { returning: 'id' });
  let seq = 0;
  for (const photo of photos) await addPhoto(db, id, ++seq, photo, req.user.id);
  await insertEvent(db, { batteryId: id, type: 'add', to: assetId, reason: 'Battery added', photo: photos[0] || null, userId: req.user.id });
  if (assetId && state === 'installed') {
    await insertEvent(db, { batteryId: id, type: 'install', to: assetId, reason: 'Installed on add', userId: req.user.id });
  }
  const createdBattery = await byId(db, id);
  await TyreBatteryStockService.syncBatteryTransition(db, {
    action: 'create',
    battery: createdBattery,
    prevState: null,
    nextState: state,
    assetId,
    storeId,
    date: b.purchase_date || today(),
    user: req.user,
  });
  return audited(db, req.user.id, id, 'create', { serial_no: b.serial_no }, 201, createdBattery);
}

async function event(db, req, store) {
  const id = toInt(req.params.id);
  const battery = await byId(db, id, true);
  if (!battery) return missing();
  const refusal = await storeRefusal(db, store, battery.store_id);
  if (refusal) return response(403, refusal);
  const b = req.body;
  require_(b, ['event_type']);
  if (!['install', 'transfer', 'return', 'decommission', 'warranty'].includes(b.event_type)) return error(400, 'Invalid event_type');
  const invalid = photoError(b.photo_path);
  if (invalid) return error(invalid.status, invalid.error);
  const to = await assetIdFrom(db, b.to_asset_id, b.to_asset);
  const from = await assetIdFrom(db, b.from_asset_id, b.from_asset) || battery.current_asset_id;
  const installing = b.event_type === 'install' || b.event_type === 'transfer';
  if (installing) {
    if (!to) return error(400, 'A known target vehicle is required to install or transfer a battery');
    const full = await vehicleFullError(db, to, id);
    if (full) return full;
  }
  const eventId = await insertEvent(db, { batteryId: id, type: b.event_type, from, to, reason: b.reason || null,
    mtn: b.mtn_ref || null, photo: b.photo_path || null, userId: req.user.id, date: b.event_date || today() });
  const lifecycle = {
    install: [to, 'installed'], transfer: [to, 'installed'], return: [null, 'in_store'],
    warranty: [battery.current_asset_id, 'handed_over'], decommission: [null, 'decommissioned'],
  };
  const [nextAsset, nextState] = lifecycle[b.event_type];
  await changeState(db, id, nextAsset, nextState);
  const updatedBattery = await byId(db, id);
  await TyreBatteryStockService.syncBatteryTransition(db, {
    action: b.event_type,
    battery: updatedBattery,
    prevState: battery.state,
    nextState,
    eventId,
    assetId: to || from || null,
    storeId: battery.store_id,
    date: b.event_date || today(),
    user: req.user,
  });
  return audited(db, req.user.id, id, 'event', { event: b.event_type }, 201,
    { battery: updatedBattery, event: await eventById(db, eventId) });
}

async function link(db, req, store) {
  const id = toInt(req.params.id);
  const battery = await byId(db, id, true);
  if (!battery) return missing();
  const refusal = await storeRefusal(db, store, battery.store_id);
  if (refusal) return response(403, refusal);
  const mtn = String(req.body.mtn_ref || '').trim();
  if (!mtn) return error(400, 'MTN reference is required');
  const eventId = await insertEvent(db, { batteryId: id, type: 'mtn_link', from: battery.current_asset_id, mtn,
    reason: 'Linked to Material Transfer Note', userId: req.user.id });
  return audited(db, req.user.id, id, 'mtn_link', { mtn_ref: mtn }, 201, await eventById(db, eventId));
}

async function swap(db, req, store) {
  const outgoingId = toInt(req.params.id);
  const incomingId = toInt(req.body.incoming_id);
  // Lock in id order so overlapping swaps don't acquire the same pair in opposite order.
  const rows = await readAll(db, `SELECT * FROM ${db.table('batteries')} WHERE id IN (?, ?) ORDER BY id${lockRow(db)}`, [outgoingId, incomingId]);
  const outgoing = rows.find((b) => b.id === outgoingId);
  const incoming = rows.find((b) => b.id === incomingId);
  if (!outgoing || !incoming) return missing();
  for (const battery of [outgoing, incoming]) {
    const refusal = await storeRefusal(db, store, battery.store_id);
    if (refusal) return response(403, refusal);
  }
  if (outgoing.state !== 'installed' || !outgoing.current_asset_id || incoming.state !== 'in_store' || incoming.current_asset_id) {
    return error(409, 'Swap requires an installed battery and an uninstalled replacement in store');
  }
  const assetId = outgoing.current_asset_id;
  const reason = String(req.body.reason || 'Battery replacement').trim();
  const mtn = String(req.body.mtn_ref || '').trim() || null;
  const date = String(req.body.event_date || today()).slice(0, 10);
  const scrap = req.body.scrap === true;
  const info = { reason, mtn, date, userId: req.user.id };
  const oldEvent = await insertEvent(db, { ...info, batteryId: outgoingId, type: scrap ? 'decommission' : 'return', from: assetId });
  const newEvent = await insertEvent(db, { ...info, batteryId: incomingId, type: 'install', to: assetId });
  const outNextState = scrap ? 'decommissioned' : 'in_store';
  await changeState(db, outgoingId, null, outNextState);
  await changeState(db, incomingId, assetId, 'installed');
  await TyreBatteryStockService.syncBatteryTransition(db, {
    action: scrap ? 'swap_scrap' : 'swap_return',
    battery: outgoing,
    prevState: outgoing.state,
    nextState: outNextState,
    eventId: oldEvent,
    assetId,
    storeId: outgoing.store_id,
    date,
    user: req.user,
  });
  await TyreBatteryStockService.syncBatteryTransition(db, {
    action: 'swap_install',
    battery: incoming,
    prevState: incoming.state,
    nextState: 'installed',
    eventId: newEvent,
    assetId,
    storeId: incoming.store_id,
    date,
    user: req.user,
  });
  return audited(db, req.user.id, incomingId, 'swap', { outgoingId, incomingId, assetId }, 201,
    { outgoing_id: outgoingId, incoming_id: incomingId, asset_id: assetId,
      outgoing_event: await eventById(db, oldEvent), incoming_event: await eventById(db, newEvent) });
}

async function syncCover(db, id) {
  const first = await db.get(`SELECT photo FROM ${db.table('battery_photos')} WHERE battery_id = ? ORDER BY seq, id LIMIT 1`, [id]);
  await db.run(`UPDATE ${db.table('batteries')} SET photo_path = ? WHERE id = ?`, [first?.photo ?? null, id]);
}

async function appendPhotos(db, id, photos, userId, note) {
  const { count, max_seq } = await db.get(`SELECT COUNT(*) AS count, MAX(seq) AS max_seq FROM ${db.table('battery_photos')}
    WHERE battery_id = ?`, [id]);
  const have = Number(count);
  if (have + photos.length > MAX_PHOTOS) {
    return error(409, `A battery holds at most ${MAX_PHOTOS} photos — it has ${have}, so ${MAX_PHOTOS - have} more can be added.`);
  }
  for (const photo of photos) {
    const invalid = photoError(photo);
    if (invalid) return error(invalid.status, invalid.error);
  }
  let seq = Number(max_seq) || 0;
  for (const photo of photos) await addPhoto(db, id, ++seq, photo, userId, note);
  await syncCover(db, id);
  return null;
}

async function addPhotos(db, req, store) {
  const id = toInt(req.params.id);
  const battery = await byId(db, id, true);
  if (!battery) return missing();
  const refusal = await storeRefusal(db, store, battery.store_id);
  if (refusal) return response(403, refusal);
  const photos = photoInputs(req.body);
  if (!photos.length) return error(400, 'No photo given');
  const invalid = await appendPhotos(db, id, photos, req.user.id, req.body.note);
  if (invalid) return invalid;
  return audited(db, req.user.id, id, 'add_photos', { added: photos.length }, 201, await photosOf(db, id));
}

async function deletePhoto(db, req, store) {
  const id = toInt(req.params.id);
  const battery = await byId(db, id, true);
  if (!battery) return error(404, 'Photo not found');
  const refusal = await storeRefusal(db, store, battery.store_id);
  if (refusal) return response(403, refusal);
  const table = db.table('battery_photos');
  const deleted = await db.run(`DELETE FROM ${table} WHERE id = ? AND battery_id = ?`, [toInt(req.params.photoId), id]);
  if (!deleted.changes) return error(404, 'Photo not found');
  const remaining = await db.all(`SELECT id FROM ${table} WHERE battery_id = ? ORDER BY seq, id`, [id]);
  let seq = 0;
  for (const photo of remaining) await db.run(`UPDATE ${table} SET seq = ? WHERE id = ?`, [++seq, photo.id]);
  await syncCover(db, id);
  return audited(db, req.user.id, id, 'delete_photo', null, 200, await photosOf(db, id));
}

async function patchPhoto(db, req, store) {
  const id = toInt(req.params.id);
  const battery = await byId(db, id, true);
  if (!battery) return missing();
  const refusal = await storeRefusal(db, store, battery.store_id);
  if (refusal) return response(403, refusal);
  const photo = req.body.photo_path;
  if (!photo) {
    await db.run(`DELETE FROM ${db.table('battery_photos')} WHERE battery_id = ?`, [id]);
    await syncCover(db, id);
    return audited(db, req.user.id, id, 'clear_photo', null, 200, await byId(db, id));
  }
  const invalid = await appendPhotos(db, id, [photo], req.user.id);
  if (invalid) return invalid;
  return audited(db, req.user.id, id, 'set_photo', null, 200, await byId(db, id));
}

module.exports = { list, storeContext, storeFilter, storeRefusal, storeForId, warrantyRadar, bySerial, assetById, detail,
  create, event, link, swap, addPhotos, deletePhoto, patchPhoto };
