import express from 'express';
import { query } from '../db.js';
import { hashPassword, sanitizeUser, signToken, verifyPassword } from '../auth.js';

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

export function createAuthRouter(config, requireAuth) {
  const router = express.Router();

  // POST /api/auth/signup — public registration ALWAYS creates a 'fan'
  router.post('/signup', async (req, res) => {
    try {
      const email = String(req.body?.email || '').trim().toLowerCase();
      const password = String(req.body?.password || '');
      const name = String(req.body?.name || '').trim();

      if (!EMAIL_RE.test(email)) {
        return res.status(400).json({ error: 'Please provide a valid email address.' });
      }
      if (password.length < 6 || password.length > 128) {
        return res.status(400).json({ error: 'Password must be between 6 and 128 characters.' });
      }
      if (name.length < 2 || name.length > 60) {
        return res.status(400).json({ error: 'Name must be between 2 and 60 characters.' });
      }

      const existing = await query('SELECT id FROM users WHERE email = $1', [email]);
      if (existing.rows.length > 0) {
        return res.status(409).json({ error: 'An account with this email already exists.' });
      }

      const passwordHash = await hashPassword(password);
      // Explicitly hardcode role = 'fan' regardless of any client-supplied role field.
      const inserted = await query(
        `INSERT INTO users (email, password_hash, name, role)
         VALUES ($1, $2, $3, 'fan')
         RETURNING id, email, name, role, created_at`,
        [email, passwordHash, name]
      );

      const user = sanitizeUser(inserted.rows[0]);
      const token = signToken(user, config);
      return res.status(201).json({ token, user });
    } catch (err) {
      if (err.code === '23505') {
        return res.status(409).json({ error: 'An account with this email already exists.' });
      }
      console.error('[auth/signup] Error:', err.message);
      return res.status(500).json({ error: 'Failed to create account.' });
    }
  });

  // POST /api/auth/login
  router.post('/login', async (req, res) => {
    try {
      const email = String(req.body?.email || '').trim().toLowerCase();
      const password = String(req.body?.password || '');

      if (!EMAIL_RE.test(email) || !password) {
        return res.status(400).json({ error: 'Valid email and password are required.' });
      }

      const result = await query(
        'SELECT id, email, password_hash, name, role, created_at FROM users WHERE email = $1',
        [email]
      );
      if (result.rows.length === 0) {
        return res.status(401).json({ error: 'Invalid email or password.' });
      }

      const row = result.rows[0];
      const matches = await verifyPassword(password, row.password_hash);
      if (!matches) {
        return res.status(401).json({ error: 'Invalid email or password.' });
      }

      const user = sanitizeUser(row);
      const token = signToken(user, config);
      return res.status(200).json({ token, user });
    } catch (err) {
      console.error('[auth/login] Error:', err.message);
      return res.status(500).json({ error: 'Login failed.' });
    }
  });

  // GET /api/auth/me — verifies current session token
  router.get('/me', requireAuth, async (req, res) => {
    try {
      const result = await query(
        'SELECT id, email, name, role, created_at FROM users WHERE id = $1',
        [req.user.id]
      );
      if (result.rows.length === 0) {
        return res.status(401).json({ error: 'Account no longer exists.' });
      }
      return res.status(200).json({ user: sanitizeUser(result.rows[0]) });
    } catch (err) {
      console.error('[auth/me] Error:', err.message);
      return res.status(500).json({ error: 'Failed to load profile.' });
    }
  });

  return router;
}
