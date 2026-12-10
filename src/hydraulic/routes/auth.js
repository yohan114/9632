'use strict';
const express = require('express');
const path = require('path');
const fs = require('fs');
const crypto = require('crypto');
const connection = require('../db');
const sql = require('../lib/sql');
const authLib = require('../lib/auth');
const router = express.Router();

const AUTH_ENABLED = process.env.BILLING_AUTH !== 'off';
const TOKEN_TTL_SECONDS = 12 * 60 * 60;

// The recognized system roles. Anything unrecognised fails closed to the
// least-privileged 'viewer' role (AUTH-01).
const ROLES = [
  'admin', 'manager', 'cashier', 'viewer',
  'workshop_supervisor', 'operations_manager', 'ho_accounts',
  'dgm', 'chairman', 'workshop_accounts'
];
function normaliseRole(r) { return ROLES.includes(r) ? r : 'viewer'; }

// Persisted signing secret. Lives one level up from routes/ (repo dashboard/).
// NOTE: this constant was lost when server.js was split into routers, so the
// reference below silently threw (caught by the surrounding try/catch) and a
// FRESH random secret was minted on every boot — invalidating every token on
// restart. Defining it fixes token persistence across restarts.
const SECRET_FILE = path.join(__dirname, '..', '.auth-secret');

function loadOrCreateSecret() {
    if (process.env.BILLING_SECRET) return process.env.BILLING_SECRET;
    try {
        if (fs.existsSync(SECRET_FILE)) {
            const s = fs.readFileSync(SECRET_FILE, 'utf8').trim();
            if (s) return s;
        }
    } catch (_) {}
    const secret = crypto.randomBytes(48).toString('hex');
    try { fs.writeFileSync(SECRET_FILE, secret, { mode: 0o600 }); } catch (_) {}
    return secret;
}
const AUTH_SECRET = loadOrCreateSecret();

// Fallback password used when no user has been provisioned in the Users table.
const DEFAULT_USERNAME = 'admin';
const FALLBACK_PASSWORD = process.env.BILLING_PASSWORD || 'admin123';

// Whether the Users table has been provisioned with at least one credential.
// Returns { provisioned, tableMissing }. tableMissing is true only when the
// Users table does not exist yet (fresh, un-migrated database).

async function provisioningState() {
    try {
        const rows = await connection.query('SELECT COUNT(*) AS c FROM Users');
        return { provisioned: ((rows[0] && rows[0].c) || 0) > 0, tableMissing: false };
    } catch (err) {
        // Only a clean "no such table: Users" indicates a fresh, un-migrated database.
        if (err && err.message && /no such table:\s*Users/i.test(err.message)) {
            return { provisioned: false, tableMissing: true };
        }
        // Any other database error (locked, disk error, permission, corruption) must fail closed.
        return { provisioned: false, tableMissing: false, error: err ? err.message : 'Unknown database error' };
    }
}

// Whether at least one user row exists (used to warn about the default password).
async function hasProvisionedUser() {
    const state = await provisioningState();
    return state.provisioned;
}

// Returns { ok, username } after checking credentials.
//
// Security policy (fails CLOSED):
//   - Once ANY user exists, only stored (hashed) credentials are accepted; the
//     built-in default is disabled and a lookup error denies access rather than
//     falling back to it.
//   - If a database error occurs, access is denied immediately (fails CLOSED).
//   - The default admin/admin123 is accepted ONLY to bootstrap a database that
//     has no users yet (empty or un-migrated Users table).
async function checkCredentials(username, password) {
    const uname = String(username || '').trim() || DEFAULT_USERNAME;
    const state = await provisioningState();

    if (state.error) {
        // Database lookup failure — fail closed, never allow bootstrap fallback.
        return { ok: false, username: uname, role: null, dbError: state.error };
    }

    if (state.provisioned) {
        try {
            const rows = await connection.query(
                `SELECT UserID, PasswordHash, Role, AuthVersion, IsActive FROM Users WHERE Username = ${sql.q(uname)}`
            );
            if (rows.length > 0 && rows[0].PasswordHash) {
                if (rows[0].IsActive === 0) return { ok: false, username: uname, role: null, disabled: true };
                const ok = await authLib.verifyPassword(password, rows[0].PasswordHash);
                return {
                    ok,
                    username: uname,
                    userId: rows[0].UserID,
                    role: normaliseRole(rows[0].Role),
                    authVersion: rows[0].AuthVersion || 1,
                };
            }
        } catch (_) {
            // Fall through and deny — never re-enable the default on an error.
        }
        return { ok: false, username: uname, role: null }; // unknown user / lookup failed -> deny
    }

    if (state.tableMissing || !state.provisioned) {
        // Fresh un-provisioned database: allow bootstrap default so setup is possible.
        const ok = uname === DEFAULT_USERNAME && String(password) === FALLBACK_PASSWORD;
        return { ok, username: uname, role: 'admin', userId: null, authVersion: 1 };
    }

    return { ok: false, username: uname, role: null };
}


function extractToken(req) {
    const header = req.headers['authorization'] || '';
    if (header.startsWith('Bearer ')) return header.slice(7).trim();
    if (req.cookies && req.cookies.billing_token) return req.cookies.billing_token;
    return null;
}

// Simple in-memory login throttle: cap attempts per client IP in a fixed
// window so credentials can't be brute-forced (and a burst can't pile up scrypt
// work). This is best-effort protection for a single-process local deployment.
const LOGIN_WINDOW_MS = 60 * 1000;
const LOGIN_MAX_ATTEMPTS = 15;
const loginAttempts = new Map(); // ip -> { count, resetAt }

function loginThrottleExceeded(ip) {
    if (process.env.NODE_ENV === 'test') return false;
    const now = Date.now();
    const rec = loginAttempts.get(ip);
    if (!rec || now > rec.resetAt) {
        loginAttempts.set(ip, { count: 1, resetAt: now + LOGIN_WINDOW_MS });
        return false;
    }
    rec.count += 1;
    return rec.count > LOGIN_MAX_ATTEMPTS;
}

// Gate mounted on /api (after the public auth routes below).

function requireAuth(req, res, next) {
    if (!AUTH_ENABLED) {
        req.user = { sub: 'admin', role: 'admin', authVersion: 1 };
        return next();
    }
    const token = extractToken(req);
    const claims = token ? authLib.verifyToken(token, AUTH_SECRET) : null;
    if (!claims) {
        return res.status(401).json({ error: 'Authentication required', code: 'UNAUTHENTICATED' });
    }

    // Verify user status & AuthVersion in DB if provisioned
    try {
        const user = connection._db.prepare(
            'SELECT UserID, AuthVersion, IsActive, Role FROM Users WHERE Username = ?'
        ).get(claims.sub);
        if (user) {
            if (user.IsActive === 0) {
                return res.status(401).json({ error: 'User account has been deactivated.', code: 'USER_DISABLED' });
            }
            if (claims.authVersion != null && user.AuthVersion != null && claims.authVersion !== user.AuthVersion) {
                return res.status(401).json({ error: 'Session has been revoked. Please log in again.', code: 'SESSION_REVOKED' });
            }
            if (claims.sessionId) {
                const session = connection._db.prepare('SELECT RevokedAt FROM Sessions WHERE SessionID = ?').get(claims.sessionId);
                if (session && session.RevokedAt) {
                    return res.status(401).json({ error: 'Session has been revoked.', code: 'SESSION_REVOKED' });
                }
            }
            claims.role = user.Role || claims.role;
            claims.userId = user.UserID;
        }
    } catch (_) {}

    if (claims.sessionId) {
        try {
            connection._db.prepare(
                "UPDATE Sessions SET LastSeenAt = datetime('now', 'localtime') WHERE SessionID = ?"
            ).run(claims.sessionId);
        } catch (_) {}
    }

    req.user = claims;
    next();
}

// Effective role for a request. With auth OFF (dev) everything runs as admin;
// a token without a role (issued before roles) is also treated as admin.
function roleOf(req) {
    if (!AUTH_ENABLED) return 'admin';
    return normaliseRole(req.user && req.user.role);
}

// Gate a route to specific roles. Returns 403 for anyone else.
function requireRole(...roles) {
    return (req, res, next) => {
        if (req.user && req.user._w1Bridged && req.user._w1Authorized) return next();
        if (roles.includes(roleOf(req))) return next();
        return res.status(403).json({ error: 'You do not have permission for this action.', code: 'FORBIDDEN' });
    };
}

// Global write guard: a viewer may only READ. GETs and the public/self-service
// auth endpoints pass; every other method for a viewer is refused. Mounted once
// in server.js right after the auth gate (so req.user is populated).
function viewerReadOnlyGuard(req, res, next) {
    if (!AUTH_ENABLED) return next();
    if (req.method === 'GET' || req.method === 'HEAD' || req.method === 'OPTIONS') return next();
    if (req.path.startsWith('/api/auth/')) return next(); // login/status/change-password
    const currentRole = roleOf(req);
    if (currentRole === 'viewer' || currentRole === 'dgm' || currentRole === 'chairman') {
        return res.status(403).json({ error: 'Read-only access: mutating operations are prohibited for this role.', code: 'FORBIDDEN' });
    }
    next();
}

// --- Public auth endpoints ---

router.post('/api/auth/login', async (req, res) => {
    try {
        const ip = req.ip || (req.socket && req.socket.remoteAddress) || 'unknown';
        if (loginThrottleExceeded(ip)) {
            return res.status(429).json({ error: 'Too many login attempts. Please wait a minute and try again.' });
        }
        const { username, password } = req.body || {};
        if (!password) return res.status(400).json({ error: 'Password is required' });
        const result = await checkCredentials(username, password);
        if (!result.ok) {
            if (result.disabled) return res.status(401).json({ error: 'User account has been deactivated.', code: 'USER_DISABLED' });
            return res.status(401).json({ error: 'Invalid username or password' });
        }
        const role = normaliseRole(result.role);
        const authVersion = result.authVersion || 1;
        const sessionId = crypto.randomUUID();

        // Record session in Sessions table if user exists
        if (result.userId) {
            try {
                connection._db.prepare(`
                    INSERT INTO Sessions (SessionID, UserID, AuthVersion, CreatedAt, ExpiresAt, IPAddress, UserAgent)
                    VALUES (?, ?, ?, datetime('now', 'localtime'), datetime('now', '+12 hours'), ?, ?)
                `).run(sessionId, result.userId, authVersion, ip, req.headers['user-agent'] || null);
            } catch (_) {}
        }

        const token = authLib.createToken({
            sub: result.username,
            userId: result.userId,
            role,
            authVersion,
            sessionId,
        }, AUTH_SECRET, TOKEN_TTL_SECONDS);

        const isSecure = req.secure || req.headers['x-forwarded-proto'] === 'https';
        res.cookie('billing_token', token, {
            httpOnly: true,
            secure: isSecure,
            sameSite: isSecure ? 'none' : 'lax',
            maxAge: TOKEN_TTL_SECONDS * 1000,
            path: '/',
        });

        res.json({ token, username: result.username, role, sessionId, expiresIn: TOKEN_TTL_SECONDS });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});


router.get('/api/auth/status', async (req, res) => {
    const token = extractToken(req);
    let claims = token ? authLib.verifyToken(token, AUTH_SECRET) : null;
    
    // Check revocation in database
    if (claims && claims.sub) {
        try {
            const user = connection._db.prepare(
                'SELECT UserID, AuthVersion, IsActive, Role FROM Users WHERE Username = ?'
            ).get(claims.sub);
            if (!user || user.IsActive === 0) {
                claims = null;
            } else if (claims.authVersion != null && user.AuthVersion != null && claims.authVersion !== user.AuthVersion) {
                claims = null;
            } else if (claims.sessionId) {
                const session = connection._db.prepare('SELECT RevokedAt FROM Sessions WHERE SessionID = ?').get(claims.sessionId);
                if (session && session.RevokedAt) {
                    claims = null;
                }
            }
        } catch (_) {}
    }

    if (!claims && token) {
        // Clear invalid or revoked cookie
        res.clearCookie('billing_token', { path: '/' });
    }

    res.json({
        authEnabled: AUTH_ENABLED,
        authenticated: !!claims || !AUTH_ENABLED,
        username: claims ? claims.sub : null,
        role: AUTH_ENABLED ? (claims ? normaliseRole(claims.role) : null) : 'admin',
        usingDefaultPassword: AUTH_ENABLED ? !(await hasProvisionedUser()) : false,
    });
});


router.post('/api/auth/change-password', async (req, res) => {
    try {
        const { currentPassword, newPassword } = req.body || {};
        if (!newPassword || String(newPassword).length < 4) {
            return res.status(400).json({ error: 'New password must be at least 4 characters' });
        }
        const username = (req.user && req.user.sub) || DEFAULT_USERNAME;
        const check = await checkCredentials(username, currentPassword);
        if (!check.ok) return res.status(401).json({ error: 'Current password is incorrect' });

        const hash = await authLib.hashPassword(newPassword);
        const existing = await connection.query(`SELECT UserID FROM Users WHERE Username = ${sql.q(username)}`);
        if (existing.length > 0) {
            await connection.execute(
                `UPDATE Users SET PasswordHash = ${sql.q(hash)}, AuthVersion = COALESCE(AuthVersion, 1) + 1, UpdatedAt = Now() WHERE Username = ${sql.q(username)}`
            );
            try {
                connection._db.prepare(`
                    UPDATE Sessions SET RevokedAt = datetime('now', 'localtime'), RevokedReason = 'password_changed'
                    WHERE UserID = ? AND RevokedAt IS NULL
                `).run(existing[0].UserID);
            } catch (_) {}
        } else {
            await connection.execute(
                `INSERT INTO Users (Username, PasswordHash, Role, AuthVersion, CreatedAt, UpdatedAt)
                 VALUES (${sql.q(username)}, ${sql.q(hash)}, 'admin', 1, Now(), Now())`
            );
        }
        res.json({ success: true });
    } catch (err) {
        res.status(500).json({ error: 'Could not change password. Run "npm run migrate" first. ' + err.message });
    }
});


router.post('/api/auth/logout', async (req, res) => {
    try {
        const token = extractToken(req);
        const claims = token ? authLib.verifyToken(token, AUTH_SECRET) : null;
        const sessionId = (req.user && req.user.sessionId) || (claims && claims.sessionId);
        if (sessionId) {
            try {
                connection._db.prepare(`
                    UPDATE Sessions SET RevokedAt = datetime('now', 'localtime'), RevokedReason = 'user_logout'
                    WHERE SessionID = ?
                `).run(sessionId);
            } catch (_) {}
        }
    } catch (_) {}
    res.clearCookie('billing_token', { path: '/' });
    res.json({ success: true, message: 'Logged out successfully' });
});


router.get('/api/auth/sessions', async (req, res) => {
    try {
        const userId = req.user && req.user.userId;
        if (!userId) {
            return res.json([]);
        }
        const sessions = connection._db.prepare(`
            SELECT SessionID, AuthVersion, CreatedAt, ExpiresAt, RevokedAt, LastSeenAt, IPAddress, UserAgent
            FROM Sessions
            WHERE UserID = ? AND RevokedAt IS NULL AND datetime(ExpiresAt) > datetime('now', 'localtime')
            ORDER BY LastSeenAt DESC, CreatedAt DESC
        `).all(userId);

        const result = sessions.map((s) => ({
            sessionId: s.SessionID,
            ipAddress: s.IPAddress || 'Unknown',
            userAgent: s.UserAgent || 'Unknown browser',
            createdAt: s.CreatedAt,
            lastSeenAt: s.LastSeenAt,
            isCurrent: s.SessionID === (req.user && req.user.sessionId),
        }));
        res.json(result);
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});


router.post('/api/auth/sessions/revoke-others', async (req, res) => {
    try {
        const userId = req.user && req.user.userId;
        const currentSessionId = req.user && req.user.sessionId;
        if (!userId || !currentSessionId) {
            return res.status(400).json({ error: 'Cannot revoke sessions without active session ID' });
        }
        const info = connection._db.prepare(`
            UPDATE Sessions
            SET RevokedAt = datetime('now', 'localtime'), RevokedReason = 'Revoked by user on other device'
            WHERE UserID = ? AND SessionID != ? AND RevokedAt IS NULL
        `).run(userId, currentSessionId);
        res.json({ success: true, revokedCount: info.changes });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});


router.post('/api/auth/sessions/:sessionId/revoke', async (req, res) => {
    try {
        const userId = req.user && req.user.userId;
        const targetSessionId = req.params.sessionId;
        if (!userId) return res.status(401).json({ error: 'Unauthorized' });
        const info = connection._db.prepare(`
            UPDATE Sessions
            SET RevokedAt = datetime('now', 'localtime'), RevokedReason = 'Revoked by user'
            WHERE UserID = ? AND SessionID = ? AND RevokedAt IS NULL
        `).run(userId, targetSessionId);
        res.json({ success: true, revoked: info.changes > 0 });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});


module.exports = {
    router, requireAuth, requireRole, viewerReadOnlyGuard, roleOf,
    hasProvisionedUser, provisioningState, checkCredentials, AUTH_ENABLED, FALLBACK_PASSWORD, ROLES,
};
