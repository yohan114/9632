'use strict';

const express = require('express');
const repo = require('../db/repos/authRepo');
const auth = require('../lib/auth');
const ratelimit = require('../lib/ratelimit');
const passwordPolicy = require('../lib/password_policy');
const capabilities = require('../lib/capabilities');
const emitter = require('../lib/emitter');
const { asyncHandler, require_, toInt } = require('../lib/http');
const config = require('../config');
const { validate, z } = require('../middleware/validate');
const loginValidation = validate({ body: z.object({ username: z.string().trim().min(1).max(80), password: z.string().min(1).max(1024) }).passthrough() });
const mfaVerifyValidation = validate({ body: z.object({ challenge: z.string().min(1), code: z.string().trim().min(1).max(32) }).passthrough() });
const sessionIdValidation = validate({ params: z.object({ id: z.coerce.number().int().positive() }) });

const router = express.Router();
const CHALLENGE_ATTEMPTS = 5;

// How long a session lasts, for the screens: the idle warning and the automatic sign-out use it.
const sessionPolicy = () => ({ idleMinutes: config.sessionIdleMinutes || 0, ttlHours: config.sessionTtlHours });

const clientIp = (req) => req.ip || (req.connection && req.connection.remoteAddress) || 'unknown';

// Where a person works, as the screens need it — in the sign-in reply and in /auth/me alike. The
// sign-in reply used to leave these out, so until the page was next reloaded the screens took a
// person who had just signed in for one with a single workshop: no workshop column, the whole
// company's wording on stock screens.
async function workshopFields(user) {
  if (repo.coreDb().client === 'postgres') return postgresWorkshopFields(user);
  const ws = require('../lib/workshops');
  const scope = require('../lib/scope');
  const storeLocs = require('../lib/store_locations');
  // Home workshop, and whether there is more than one (multi-site Stage 2): the screens show
  // workshop pickers and filters only when there is.
  const home = ws.byId(ws.homeOf(user));
  let userStores = [];
  try {
    userStores = storeLocs.getUserStoreLocations(user.id) || [];
  } catch (_) {}

  // If user has no specific store entries yet, fallback to matched workshop store or default store
  if (!userStores.length) {
    try {
      const allStores = storeLocs.listStoreLocations() || [];
      const match = (home && allStores.find((s) => s.workshop_id === home.id))
        || allStores.find((s) => s.store_type === 'MAIN_STORE')
        || allStores.find((s) => s.is_default)
        || allStores[0];
      if (match) {
        userStores = [{
          store_location_id: match.id,
          store_name: match.name,
          store_code: match.code,
          store_type: match.store_type,
          can_view: 1, can_request: 0, can_issue: 0, can_receive: 0, can_dispatch: 0, can_count: 0
        }];
      }
    } catch (_) {}
  }

  const primaryStore = (userStores && userStores.length > 0) ? userStores[0] : null;
  const activeStoreName = primaryStore
    ? primaryStore.store_name
    : (home ? home.name : 'Central Main Stores');

  const context = require('../lib/context');
  const isMainStore = context.isMainStoreUser(user);
  let fuelScope = null;
  try {
    fuelScope = require('../lib/fuel/scope').getFuelScope(user);
  } catch (_) {}
  return {
    isMainStore,
    storeType: primaryStore ? primaryStore.store_type : null,
    activeWorkshopId: primaryStore ? primaryStore.workshop_id : (home ? home.id : null),
    activeProjectId: user.project_id != null ? user.project_id : (primaryStore ? primaryStore.project_id : null),
    assignedProjectId: user.project_id != null ? user.project_id : null,
    assignedTankId: user.bulk_tank_id != null ? user.bulk_tank_id : null,
    hideStock: !!user.hide_stock,
    fuelRole: user.fuel_role || null,
    fuelScope,
    workshop: home ? { id: home.id, code: home.code, name: home.name } : null,
    workshopsMulti: ws.isMulti(),
    storeLocations: userStores,
    primaryStore: primaryStore,
    storeLocationId: primaryStore ? primaryStore.store_location_id : null,
    storeName: activeStoreName,
    // Stage 3: whether this person sees every workshop's job cards (always, until scoping is on).
    seesAllWorkshops: scope.seesAllJobs(user),
    // Stage 4: the workshops seen (null = all) — store staff see every workshop their store serves.
    workshopsSeen: scope.reach(user),
    // Step 2: the store whose stock this person's screens show, or null for every store.
    ownStore: scope.ownStore(user),
  };
}

async function postgresWorkshopFields(user) {
  const core = repo.coreDb();
  const [workshops, separation, userStores] = await Promise.all([
    core.all(`SELECT id, code, name, is_default, active FROM ${core.table('workshops')}
              WHERE active = TRUE OR is_default = TRUE ORDER BY id`),
    core.get(`SELECT value FROM ${core.table('settings')} WHERE key = ?`, ['workshops_separate']),
    Array.isArray(user.storeLocations) && user.storeLocations.length
      ? Promise.resolve(user.storeLocations)
      : repo.listUserStores(user, core),
  ]);
  const active = workshops.filter((w) => w.active);
  const home = active.find((w) => Number(w.id) === Number(user.workshop_id)) || workshops.find((w) => w.is_default);
  const workshop = home ? { id: Number(home.id), code: home.code, name: home.name } : null;
  const workshopsMulti = active.length > 1;
  const roles = Array.isArray(user.roles) ? user.roles : [];
  const caps = Array.isArray(user.caps) ? user.caps : [];
  const headOffice = roles.includes('admin') || caps.includes('workshops.all');
  const hasMainStoreGrant = roles.includes('main_storekeeper')
    && userStores.some((s) => s.store_type === 'MAIN_STORE' && Boolean(s.can_view) && s.store_active !== 0 && s.store_active !== false);
  const isMainStore = headOffice || caps.includes('stores.all') || hasMainStoreGrant;

  const primaryStore = (userStores && userStores.length > 0)
    ? (user.activeContext?.activeStoreExplicit && user.activeStoreId
      ? (userStores.find((s) => Number(s.store_location_id) === Number(user.activeStoreId)) || userStores[0])
      : userStores[0])
    : null;
  const storeLocationId = primaryStore
    ? Number(primaryStore.store_location_id)
    : (user.store_location_id ? Number(user.store_location_id) : null);
  const storeName = primaryStore?.store_name || workshop?.name || 'Central Main Stores';
  const contextWorkshop = !user.isAllSitesMode && user.activeStoreId && user.activeWorkshopId;
  const workshopsSeen = contextWorkshop ? [contextWorkshop]
    : (workshopsMulti && separation?.value === '1' && !headOffice ? (workshop ? [workshop.id] : []) : null);
  let fuelScope = null;
  try {
    const fuelRepo = require('../db/repos/fuelRepo');
    const fuelOps = require('../lib/fuel/async_operations');
    const fRepo = await fuelRepo.forUser(user);
    fuelScope = await fuelOps.scopeOperations(fRepo).getFuelScope(user);
  } catch (_) {}
  return {
    isMainStore,
    storeType: primaryStore ? primaryStore.store_type : null,
    activeWorkshopId: contextWorkshop || primaryStore?.workshop_id || workshop?.id || null,
    activeProjectId: user.project_id != null ? user.project_id : (primaryStore?.project_id ?? null),
    assignedProjectId: user.project_id ?? null,
    assignedTankId: user.bulk_tank_id ?? null,
    hideStock: !!user.hide_stock,
    fuelRole: user.fuel_role || null,
    fuelScope,
    workshop,
    workshopsMulti,
    storeLocations: userStores,
    primaryStore,
    storeLocationId,
    storeName,
    seesAllWorkshops: workshopsSeen == null,
    workshopsSeen,
    ownStore: isMainStore ? null : storeLocationId,
  };
}

// A session, its cookie, and the signed-in user as the screens need them. The one way into the
// system: after a password (no second factor on the account), or after a code (/mfa/verify).
async function startSession(req, res, user, { mfaVerified = false, extra = {} } = {}) {
  const { token, expires } = await repo.createSession(user.id, req, { mfaVerified });
  res.cookie(auth.COOKIE, token, {
    httpOnly: true,
    sameSite: 'lax',
    secure: req.secure,
    expires: new Date(expires),
  });
  const roles = await repo.rolesForUser(user.id);
  const uObj = {
    id: user.id,
    roles,
    access_until: user.access_until,
    approval_limit: user.approval_limit,
    workshop_id: user.workshop_id,
    store_location_id: user.store_location_id ?? null,
    project_id: user.project_id != null ? user.project_id : null,
    bulk_tank_id: user.bulk_tank_id != null ? user.bulk_tank_id : null,
    hide_stock: !!user.hide_stock,
    fuel_role: user.fuel_role || null,
    mfa_enabled: user.mfa_enabled,
  };
  const { caps, permissions, workshop_ids, storeLocations, primaryStoreId, mfaSetupRequired } = await repo.getUserAccess(uObj);
  return res.json({
    id: user.id,
    username: user.username,
    fullName: user.full_name,
    roles,
    permissions,
    caps,
    capNeeds: capabilities.needsFor(caps),
    mustChangePassword: !!user.must_change_password,
    passwordPolicy: passwordPolicy.describe(),
    mfaEnabled: !!user.mfa_enabled,
    mfaSetupRequired,
    sessionPolicy: sessionPolicy(),
    ...await workshopFields({ ...uObj, caps, workshop_ids, storeLocations, primaryStoreId }),
    ...extra,
  });
}

router.post(
  '/login',
  loginValidation,
  asyncHandler(async (req, res) => {
    require_(req.body, ['username', 'password']);
    // Checked BEFORE the password is verified, so a locked key costs nothing to refuse and no
    // timing difference tells an attacker whether the username exists.
    const ip = clientIp(req);
    const wait = ratelimit.check(ip, req.body.username);
    if (wait) {
      return res.status(429).set('Retry-After', String(wait)).json({
        error: `Too many failed sign-ins. Try again in ${Math.ceil(wait / 60)} minute(s).`,
      });
    }
    const found = await repo.userByUsername(req.body.username);
    const user = found && found.active ? found : null;
    if (!user || !auth.verifyPassword(req.body.password, user.password_hash)) {
      ratelimit.fail(ip, req.body.username);
      // ON THE RECORD, BUT BOUNDED. A wrong password against a REAL account is logged — that is the
      // one worth knowing about, and the per-user limit caps it at a few rows per quarter hour. A
      // guess at a name that does not exist is not logged row by row (a botnet spraying invented
      // names would otherwise fill the table); only the moment an address or name gets locked out.
      if (user) {
        await repo.auditAsync({ userId: user.id, entity: 'session', action: 'login_failed', after: { ip }, notify: false });
      }
      if (ratelimit.check(ip, req.body.username)) {
        await repo.auditAsync({ userId: user ? user.id : null, entity: 'session', action: 'login_locked',
          after: { ip, username: String(req.body.username).slice(0, 80) }, notify: false });
      }
      // The message stays the same either way: saying "no such user" hands an attacker a list of
      // which names are worth guessing at.
      return res.status(401).json({ error: 'Invalid username or password' });
    }
    // DEFAULT PASSWORDS DO NOT SIGN IN ON A LIVE SERVER. The demo seed makes every account's
    // password its username (admin/admin, store/store …). Forcing a change at first sign-in does not
    // make that safe on the internet: the first person to sign in — anyone — chooses the new
    // password and keeps the account. So on production the login is refused, and the account can
    // only be unlocked by someone with the server: `node scripts/admin.js set-password <user> <pw>`.
    // Local and test databases (NODE_ENV not production) keep the demo logins working.
    if (process.env.NODE_ENV === 'production' && process.env.ALLOW_DEFAULT_PASSWORDS !== '1'
        && String(req.body.password).toLowerCase() === String(user.username).toLowerCase()) {
      await repo.auditAsync({ userId: user.id, entity: 'session', action: 'login_blocked_default_password', after: { ip }, notify: false });
      return res.status(403).json({
        error: 'This account still has its default password and cannot sign in. Ask the administrator to set a new password.',
      });
    }
    // TWO-FACTOR: an enrolled account gets no session from the password alone — only a challenge,
    // good for five minutes and five codes. The failure counters are NOT cleared here: wrong codes
    // count against the same per-user limit as wrong passwords, so a right password followed by
    // guessed codes is throttled exactly like guessed passwords.
    if (user.mfa_enabled) {
      const challenge = await repo.createChallenge(user.id, ip);
      await repo.auditAsync({ userId: user.id, entity: 'session', action: 'login_password_ok', after: { ip, second_factor: 'pending' }, notify: false });
      return res.json({ mfaRequired: true, challenge, username: user.username });
    }
    ratelimit.succeed(ip, req.body.username);
    return startSession(req, res, user);
  })
);

const tooMany = (wait) => `Too many failed sign-ins. Try again in ${Math.ceil(wait / 60)} minute(s).`;
const restartLogin = (res) => res.status(401).json({ error: 'Sign-in timed out. Enter your password again.', restart: true });

// The second step of signing in: the challenge from /login plus the code from the phone (or a
// recovery code).
router.post(
  '/mfa/verify',
  mfaVerifyValidation,
  asyncHandler(async (req, res) => {
    require_(req.body, ['challenge', 'code']);
    const ip = clientIp(req);
    const ch = await repo.getChallenge(req.body.challenge);
    if (!ch) return restartLogin(res);
    const user = await repo.userById(ch.user_id);
    if (!user || !user.active || !user.mfa_enabled) {
      await repo.consumeChallenge(req.body.challenge);
      return restartLogin(res);
    }
    const wait = ratelimit.check(ip, user.username);
    if (wait) return res.status(429).set('Retry-After', String(wait)).json({ error: tooMany(wait), restart: true });
    const r = await repo.checkMfa(user.id, req.body.code);
    if (r.unreadable) {
      // Not the person's fault (the server's key file is missing or wrong), so not counted against them.
      await repo.auditAsync({ userId: user.id, entity: 'session', action: 'login_mfa_unreadable', after: { ip }, notify: false });
      return res.status(409).json({ error: 'Your two-factor key cannot be read on this server. Ask the administrator to reset your two-factor sign-in.', restart: true });
    }
    if (!r.ok) {
      ratelimit.fail(ip, user.username);
      await repo.failChallenge(req.body.challenge);
      await repo.auditAsync({ userId: user.id, entity: 'session', action: 'login_mfa_failed', after: { ip }, notify: false });
      if (ratelimit.check(ip, user.username)) {
        await repo.auditAsync({ userId: user.id, entity: 'session', action: 'login_locked', after: { ip, username: user.username }, notify: false });
      }
      const left = CHALLENGE_ATTEMPTS - (Number(ch.attempts) + 1);
      return res.status(401).json(left > 0
        ? { error: 'That code is not right. Type the code your app shows now.' }
        : { error: 'Too many wrong codes. Enter your password again.', restart: true });
    }
    // Two concurrent valid codes must not create two sessions from the same challenge.
    if (!await repo.consumeChallenge(req.body.challenge)) return restartLogin(res);
    ratelimit.succeed(ip, user.username);
    return startSession(req, res, user, {
      mfaVerified: true, extra: r.method === 'recovery' ? { recoveryCodesLeft: r.left } : {},
    });
  })
);

// ---- managing your own two-factor sign-in ---------------------------------------------------

router.get('/mfa', auth.requireAuth, asyncHandler(async (req, res) => {
  res.json(await repo.mfaStatus(req.user.id, req.user.roles));
}));

// Step 1 of enrolling: a new key to put into the authenticator app.
router.post('/mfa/setup', auth.requireAuth, asyncHandler(async (req, res) => {
  const out = await repo.beginMfaSetup(req.user.id, req.user.username);
  await repo.auditAsync({ userId: req.user.id, entity: 'user', entityId: req.user.id, action: 'mfa_setup_started', notify: false });
  res.json(out);
}));

// Step 2: a code from the app proves it was set up right. This session counts as verified; every
// other session of this account is signed out, since none of them passed a second factor.
router.post('/mfa/enable', auth.requireAuth, asyncHandler(async (req, res) => {
  require_(req.body, ['code']);
  const { recoveryCodes, otherSessionsEnded } = await repo.enrollMfa(req.user.id, req.body.code, req.user.token);
  if (otherSessionsEnded) emitter.emit('sessions_changed', { userId: req.user.id });
  await repo.auditAsync({ userId: req.user.id, entity: 'user', entityId: req.user.id, action: 'mfa_enabled', after: { other_sessions_ended: otherSessionsEnded } });
  res.json({ ok: true, recoveryCodes, otherSessionsEnded });
}));

// Wrong codes on the two endpoints below count against the sign-in limiter too.
async function checkOwnCode(req, res, opts) {
  const ip = clientIp(req);
  const wait = ratelimit.check(ip, req.user.username);
  if (wait) { res.status(429).json({ error: tooMany(wait) }); return false; }
  const r = await repo.checkMfa(req.user.id, req.body.code, opts);
  if (!r.ok) {
    ratelimit.fail(ip, req.user.username);
    res.status(401).json({ error: 'That code is not right.' });
    return false;
  }
  return true;
}

// Turning it off needs the password AND a code — a session left open on a shared PC is not enough.
router.post('/mfa/disable', auth.requireAuth, asyncHandler(async (req, res) => {
  require_(req.body, ['password', 'code']);
  if (await repo.requiredByRoles(req.user.roles)) {
    return res.status(403).json({ error: 'Your role requires two-factor sign-in, so it cannot be turned off. If you have a new phone, ask an administrator to reset it.' });
  }
  const u = await repo.userById(req.user.id);
  if (!u || !auth.verifyPassword(req.body.password, u.password_hash)) return res.status(401).json({ error: 'Password is incorrect' });
  if (!await checkOwnCode(req, res)) return;
  await repo.clearMfa(req.user.id);
  await repo.auditAsync({ userId: req.user.id, entity: 'user', entityId: req.user.id, action: 'mfa_disabled' });
  res.json({ ok: true });
}));

// New recovery codes (the old ones stop working). Needs a code from the app, not a recovery code.
router.post('/mfa/recovery-codes', auth.requireAuth, asyncHandler(async (req, res) => {
  require_(req.body, ['code']);
  if (!await checkOwnCode(req, res, { allowRecovery: false })) return;
  const recoveryCodes = await repo.newRecoveryCodes(req.user.id);
  await repo.auditAsync({ userId: req.user.id, entity: 'user', entityId: req.user.id, action: 'mfa_recovery_codes_renewed' });
  res.json({ recoveryCodes });
}));

router.post(
  '/change-password',
  auth.requireAuth,
  asyncHandler(async (req, res) => {
    require_(req.body, ['new_password']);
    const user = await repo.userById(req.user.id);
    // The current password is required unless this is the forced first-login change.
    if (!req.user.mustChangePassword) {
      require_(req.body, ['current_password']);
      if (!auth.verifyPassword(req.body.current_password, user.password_hash)) {
        return res.status(401).json({ error: 'Current password is incorrect' });
      }
    }
    const why = passwordPolicy.problem(req.body.new_password, { username: req.user.username });
    if (why) return res.status(400).json({ error: why });
    // The forced first-login change exists to get rid of the password someone else chose or saw.
    // Setting the same one again would tick the box and change nothing.
    if (auth.verifyPassword(req.body.new_password, user.password_hash)) {
      return res.status(400).json({ error: 'New password must be different from the current one.' });
    }
    const core = repo.coreDb();
    await core.run(`UPDATE ${core.table('users')} SET password_hash = ?, must_change_password = 0 WHERE id = ?`,
      [auth.hashPassword(req.body.new_password), req.user.id]);
    // Everyone else holding this account's old sessions is signed out; this browser stays in.
    const ended = await repo.revokeSessions(req.user.id, req.user.token);
    if (ended) emitter.emit('sessions_changed', { userId: req.user.id });
    await repo.auditAsync({ userId: req.user.id, entity: 'user', entityId: req.user.id, action: 'change_password',
      after: { other_sessions_ended: ended } });
    res.json({ ok: true, otherSessionsEnded: ended });
  })
);

// ---- signed-in devices -----------------------------------------------------------------------
//
// Where am I signed in? A person sees every live session of their own account (never the tokens)
// and can end any of them — the phone they lost, the PC at the stores counter they forgot.

router.get('/sessions', auth.requireAuth, asyncHandler(async (req, res) => {
  res.json({ sessions: await repo.listSessions(req.user.id, req.user.token), policy: sessionPolicy() });
}));

router.post('/sessions/:id/revoke', auth.requireAuth, sessionIdValidation, asyncHandler(async (req, res) => {
  const id = toInt(req.params.id);
  const s = await repo.sessionById(id, req.user.id);
  if (!s) return res.status(404).json({ error: 'That session has already ended.' });
  const current = s.token === req.user.token;
  await repo.revokeSession(s.id);
  emitter.emit('sessions_changed', { userId: req.user.id });
  if (current) res.clearCookie(auth.COOKIE);
  await repo.auditAsync({ userId: req.user.id, entity: 'session', entityId: id, action: 'session_revoked',
    after: { device: auth.describeAgent(s.user_agent), ip: s.ip, own: true }, notify: false });
  res.json({ ok: true, current });
}));

router.post('/sessions/revoke-others', auth.requireAuth, asyncHandler(async (req, res) => {
  const ended = await repo.revokeSessions(req.user.id, req.user.token);
  if (ended) emitter.emit('sessions_changed', { userId: req.user.id });
  await repo.auditAsync({ userId: req.user.id, entity: 'session', action: 'sessions_revoked_others', after: { ended }, notify: false });
  res.json({ ok: true, ended });
}));

router.post('/logout', asyncHandler(async (req, res) => {
  const token = req.cookies && req.cookies[auth.COOKIE];
  if (token) {
    const core = repo.coreDb();
    await core.run(`DELETE FROM ${core.table('sessions')} WHERE token = ?`, [token]);
  }
  emitter.emit('sessions_changed', {});
  res.clearCookie(auth.COOKIE);
  res.json({ ok: true });
}));

router.get('/me', asyncHandler(async (req, res) => {
  if (!req.user) return res.status(401).json({ error: 'Not signed in' });
  const core = repo.coreDb();
  const u = await core.get(`SELECT signature FROM ${core.table('users')} WHERE id = ?`, [req.user.id]);
  // The session token is the key to this account; it lives in an httpOnly cookie precisely so page
  // script cannot read it. Echoing it back in a JSON body would undo that.
  const { token: _token, ...me } = req.user;
  // Like sign-in, use the effective permissions (including per-person levels), not just the roles' template.
  const { permissions } = await repo.getUserAccess(req.user);
  res.json({ ...me, permissions, hasSignature: !!(u && u.signature),
    ...await workshopFields(req.user),
    capNeeds: capabilities.needsFor(req.user.caps || []),
    sessionPolicy: sessionPolicy(),
    passwordPolicy: passwordPolicy.describe() });
}));

// Save (or clear) the signed-in user's e-signature image (drawn or uploaded PNG/JPEG data URL).
router.post('/signature', auth.requireAuth, asyncHandler(async (req, res) => {
  const sig = req.body.signature;
  if (sig) {
    if (!/^data:image\/(png|jpeg|jpg);base64,/.test(String(sig))) return res.status(400).json({ error: 'Signature must be a PNG/JPEG image' });
    if (String(sig).length > 400000) return res.status(413).json({ error: 'Signature image too large (max ~300 KB)' });
  }
  const core = repo.coreDb();
  await core.run(`UPDATE ${core.table('users')} SET signature = ? WHERE id = ?`, [sig || null, req.user.id]);
  await repo.auditAsync({ userId: req.user.id, entity: 'user', entityId: req.user.id, action: sig ? 'set_signature' : 'clear_signature' });
  res.json({ ok: true, hasSignature: !!sig });
}));

router.get('/signature', auth.requireAuth, asyncHandler(async (req, res) => {
  const core = repo.coreDb();
  const u = await core.get(`SELECT signature FROM ${core.table('users')} WHERE id = ?`, [req.user.id]);
  res.json({ signature: u ? u.signature : null });
}));

module.exports = router;
