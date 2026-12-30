import bcrypt from 'bcryptjs';
import jwt from 'jsonwebtoken';
import { query } from './db.js';

const BCRYPT_ROUNDS = 10;

export function sanitizeUser(row) {
  if (!row) return null;
  return {
    id: Number(row.id),
    email: row.email,
    name: row.name,
    role: row.role,
    createdAt: row.created_at,
  };
}

export async function hashPassword(password) {
  return bcrypt.hash(password, BCRYPT_ROUNDS);
}

export async function verifyPassword(password, hash) {
  return bcrypt.compare(password, hash);
}

export function signToken(user, config) {
  return jwt.sign(
    {
      sub: String(user.id),
      email: user.email,
      name: user.name,
      role: user.role,
    },
    config.jwtSecret,
    { expiresIn: config.jwtExpiresIn }
  );
}

export function extractBearerToken(req) {
  const header = req.headers.authorization || '';
  if (!header.startsWith('Bearer ')) return null;
  const token = header.slice(7).trim();
  return token || null;
}

export function createAuthMiddleware(config) {
  return function requireAuth(req, res, next) {
    const token = extractBearerToken(req);
    if (!token) {
      return res.status(401).json({ error: 'Authentication required. Please log in.' });
    }
    try {
      const payload = jwt.verify(token, config.jwtSecret);
      req.user = {
        id: Number(payload.sub),
        email: payload.email,
        name: payload.name,
        role: payload.role,
      };
      return next();
    } catch {
      return res.status(401).json({ error: 'Invalid or expired authentication token.' });
    }
  };
}

export function requireAdmin(req, res, next) {
  if (!req.user) {
    return res.status(401).json({ error: 'Authentication required.' });
  }
  if (req.user.role !== 'admin') {
    return res.status(403).json({ error: 'Admin privileges required.' });
  }
  return next();
}

export async function provisionAdminUser(config) {
  if (!config.adminEmail || !config.adminPassword) {
    return null;
  }
  if (config.adminPassword.length < 8) {
    console.warn('[auth] ADMIN_PASSWORD is shorter than 8 characters; skipping admin provisioning.');
    return null;
  }
  const existing = await query('SELECT id, email, name, role, created_at FROM users WHERE email = $1', [
    config.adminEmail,
  ]);
  const passwordHash = await hashPassword(config.adminPassword);

  if (existing.rows.length > 0) {
    const row = existing.rows[0];
    // Ensure configured admin email has admin role and up-to-date password hash
    const updated = await query(
      `UPDATE users SET role = 'admin', password_hash = $1, name = $2 WHERE id = $3
       RETURNING id, email, name, role, created_at`,
      [passwordHash, config.adminName, row.id]
    );
    return sanitizeUser(updated.rows[0]);
  }

  const inserted = await query(
    `INSERT INTO users (email, password_hash, name, role)
     VALUES ($1, $2, $3, 'admin')
     RETURNING id, email, name, role, created_at`,
    [config.adminEmail, passwordHash, config.adminName]
  );
  console.log(`[auth] Provisioned admin account: ${config.adminEmail}`);
  return sanitizeUser(inserted.rows[0]);
}

export async function provisionDemoFanUser(config) {
  if (!config.demoFanEmail || !config.demoFanPassword) {
    return null;
  }
  if (config.demoFanEmail === config.adminEmail) {
    console.warn('[auth] DEMO_FAN_EMAIL must differ from ADMIN_EMAIL; skipping demo fan provisioning.');
    return null;
  }
  if (config.demoFanPassword.length < 6) {
    console.warn('[auth] DEMO_FAN_PASSWORD is shorter than 6 characters; skipping demo fan provisioning.');
    return null;
  }
  const existing = await query('SELECT id FROM users WHERE email = $1', [config.demoFanEmail]);
  const passwordHash = await hashPassword(config.demoFanPassword);

  if (existing.rows.length > 0) {
    // Always enforce role = 'fan' for the evaluator demo account
    const updated = await query(
      `UPDATE users SET role = 'fan', password_hash = $1, name = $2 WHERE id = $3
       RETURNING id, email, name, role, created_at`,
      [passwordHash, config.demoFanName, existing.rows[0].id]
    );
    return sanitizeUser(updated.rows[0]);
  }

  const inserted = await query(
    `INSERT INTO users (email, password_hash, name, role)
     VALUES ($1, $2, $3, 'fan')
     RETURNING id, email, name, role, created_at`,
    [config.demoFanEmail, passwordHash, config.demoFanName]
  );
  console.log(`[auth] Provisioned restricted demo fan account: ${config.demoFanEmail}`);
  return sanitizeUser(inserted.rows[0]);
}
