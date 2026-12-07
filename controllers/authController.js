const crypto = require('crypto');
const bcrypt = require('bcryptjs');
const jwt = require('jsonwebtoken');
const pool = require('../config/database');

const ACCESS_EXPIRES_IN = process.env.JWT_ACCESS_EXPIRES_IN || process.env.JWT_EXPIRES_IN || '15m';
const REFRESH_EXPIRES_IN = process.env.JWT_REFRESH_EXPIRES_IN || '7d';

function getAccessSecret() {
  return process.env.JWT_SECRET || 'dev_secret_key';
}

function getRefreshSecret() {
  return (
    process.env.JWT_REFRESH_SECRET ||
    (process.env.JWT_SECRET ? `${process.env.JWT_SECRET}_refresh` : 'dev_refresh_secret_key')
  );
}

function hashToken(token) {
  return crypto.createHash('sha256').update(String(token)).digest('hex');
}

function signAccessToken(user) {
  return jwt.sign(
    { id: user.id, role: user.role, type: 'access' },
    getAccessSecret(),
    { expiresIn: ACCESS_EXPIRES_IN }
  );
}

function signRefreshToken(user) {
  return jwt.sign(
    { id: user.id, role: user.role, type: 'refresh', jti: crypto.randomUUID() },
    getRefreshSecret(),
    { expiresIn: REFRESH_EXPIRES_IN }
  );
}

async function issueTokenPair(user, conn = pool) {
  const accessToken = signAccessToken(user);
  const refreshToken = signRefreshToken(user);
  const decoded = jwt.decode(refreshToken);

  await conn.query(
    `INSERT INTO refresh_tokens (user_id, token_hash, expires_at)
     VALUES (?, ?, FROM_UNIXTIME(?))`,
    [user.id, hashToken(refreshToken), decoded.exp]
  );

  return {
    token: accessToken,
    accessToken,
    refreshToken,
    expiresIn: ACCESS_EXPIRES_IN
  };
}

/**
 * POST /api/auth/login
 * Single login endpoint for Admin, Doctor, and Patient (accepts email or phone).
 */
async function login(req, res) {
  try {
    const { identifier, email, phone, password } = req.body;
    const loginKey = (identifier || email || phone || '').trim();

    if (!loginKey || !password) {
      return res.status(400).json({ message: 'Email/phone and password are required' });
    }

    const [rows] = await pool.query(
      `SELECT id, name, email, phone, password_hash, role, status
       FROM users
       WHERE email = ? OR phone = ?
       LIMIT 1`,
      [loginKey, loginKey]
    );

    if (!rows.length) {
      return res.status(401).json({ message: 'Invalid credentials' });
    }

    const user = rows[0];
    if (user.status !== 'active') {
      return res.status(403).json({ message: `Account is ${user.status}. Contact admin.` });
    }

    const isMatch = await bcrypt.compare(password, user.password_hash);
    if (!isMatch) {
      return res.status(401).json({ message: 'Invalid credentials' });
    }

    const tokens = await issueTokenPair(user);
    return res.json({
      ...tokens,
      user: {
        id: user.id,
        name: user.name,
        email: user.email,
        phone: user.phone,
        role: user.role,
        status: user.status
      }
    });
  } catch (err) {
    console.error('Login error:', err);
    return res.status(500).json({ message: 'Server error during login' });
  }
}

const STRICT_EMAIL_REGEX = /^[^\s@]+@[^\s@]+\.[A-Za-z]{2,}$/;

function normalizeAndValidatePhone(rawPhone) {
  const normalized = String(rawPhone || '').replace(/\D/g, '');
  if (!/^\d{10}$/.test(normalized)) {
    return null;
  }
  return normalized;
}

/**
 * POST /api/auth/register
 * Unified registration for Patient, Doctor, and Admin.
 */
async function registerUser(req, res) {
  const {
    name,
    email,
    phone,
    password,
    age,
    gender,
    address
  } = req.body;
  const role = 'patient';
  if (!name || !phone || !password || !email || !String(email).trim()) {
    return res.status(400).json({ message: 'Name, email, phone, and password are required' });
  }
  const normalizedPhone = normalizeAndValidatePhone(phone);
  if (!normalizedPhone) {
    return res.status(400).json({ message: 'Please enter a valid 10-digit phone number' });
  }
  const trimmedEmail = String(email).trim();
  if (!STRICT_EMAIL_REGEX.test(trimmedEmail)) {
    return res.status(400).json({ message: 'Please enter a valid email address (e.g. name@example.com)' });
  }
  if (String(password).length < 6) {
    return res.status(400).json({ message: 'Password must be at least 6 characters' });
  }

  const trimmedName = name.trim();

  const conn = await pool.getConnection();
  try {
    await conn.beginTransaction();

    const [existing] = await conn.query(
      'SELECT id FROM users WHERE phone = ? OR (? IS NOT NULL AND email = ?)',
      [normalizedPhone, trimmedEmail, trimmedEmail]
    );
    if (existing.length) {
      await conn.rollback();
      return res.status(409).json({ message: 'An account with this phone or email already exists' });
    }

    const passwordHash = await bcrypt.hash(password, 10);
    const [userRes] = await conn.query(
      `INSERT INTO users (name, email, phone, password_hash, role, status)
       VALUES (?, ?, ?, ?, ?, 'active')`,
      [trimmedName, trimmedEmail, normalizedPhone, passwordHash, role]
    );

    const userId = userRes.insertId;
    let extra = {};

    if (role === 'patient') {
      const patientCode = `PAT-${String(userId).padStart(4, '0')}`;
      await conn.query(
        `INSERT INTO patient_profiles (user_id, patient_code, age, gender, address)
         VALUES (?, ?, ?, ?, ?)`,
        [userId, patientCode, age || null, gender || null, address || null]
      );
      extra = { patient_code: patientCode };
    } else if (role === 'doctor') {
      await conn.query(
        `INSERT INTO doctor_profiles (user_id, specialization, qualification, experience_years)
         VALUES (?, ?, ?, ?)`,
        [userId, specialization || 'Therapy Specialist', qualification || '', Number(experience_years || 0)]
      );
    }

    await conn.commit();

    const user = {
      id: userId,
      name: trimmedName,
      email: trimmedEmail,
      phone: normalizedPhone,
      role,
      status: 'active'
    };
    const tokens = await issueTokenPair(user);

    return res.status(201).json({
      message: `${role.charAt(0).toUpperCase() + role.slice(1)} registered successfully`,
      ...tokens,
      user: { ...user, ...extra }
    });
  } catch (err) {
    await conn.rollback();
    console.error('User registration error:', err);
    return res.status(500).json({ message: 'Failed to register user' });
  } finally {
    conn.release();
  }
}

/**
 * POST /api/auth/register-patient
 * Patient Self Registration.
 */
async function registerPatient(req, res) {
  req.body.role = 'patient';
  return registerUser(req, res);
}

/**
 * GET /api/auth/me
 */
async function getMe(req, res) {
  try {
    const user = req.user;
    let profile = null;

    if (user.role === 'doctor') {
      const [rows] = await pool.query('SELECT * FROM doctor_profiles WHERE user_id = ? LIMIT 1', [user.id]);
      profile = rows[0] || null;
    } else if (user.role === 'patient') {
      const [rows] = await pool.query('SELECT * FROM patient_profiles WHERE user_id = ? LIMIT 1', [user.id]);
      profile = rows[0] || null;
    }

    return res.json({ user, profile });
  } catch (err) {
    return res.status(500).json({ message: 'Failed to load profile' });
  }
}

/**
 * POST /api/auth/refresh
 * Validates refresh token, rotates it in DB, and returns a new access + refresh token pair.
 */
async function refreshAccessToken(req, res) {
  const rawRefresh = req.body?.refreshToken || req.body?.refresh_token || req.headers['x-refresh-token'];
  if (!rawRefresh) {
    return res.status(400).json({ message: 'Refresh token is required' });
  }

  let decoded;
  try {
    decoded = jwt.verify(String(rawRefresh).trim(), getRefreshSecret());
  } catch {
    return res.status(401).json({ message: 'Invalid or expired refresh token' });
  }

  if (decoded.type !== 'refresh' || !decoded.id) {
    return res.status(401).json({ message: 'Invalid refresh token type' });
  }

  const conn = await pool.getConnection();
  try {
    await conn.beginTransaction();

    const tokenHash = hashToken(String(rawRefresh).trim());
    const [tokenRows] = await conn.query(
      `SELECT id, user_id, revoked_at, expires_at
       FROM refresh_tokens
       WHERE token_hash = ?
       LIMIT 1
       FOR UPDATE`,
      [tokenHash]
    );

    if (!tokenRows.length || tokenRows[0].revoked_at) {
      await conn.rollback();
      return res.status(401).json({ message: 'Refresh token has been revoked' });
    }

    const [validRows] = await conn.query(
      'SELECT id FROM refresh_tokens WHERE id = ? AND expires_at > NOW() LIMIT 1',
      [tokenRows[0].id]
    );
    if (!validRows.length) {
      await conn.rollback();
      return res.status(401).json({ message: 'Refresh token expired' });
    }

    const [users] = await conn.query(
      'SELECT id, name, email, phone, role, status FROM users WHERE id = ? LIMIT 1',
      [decoded.id]
    );
    if (!users.length) {
      await conn.rollback();
      return res.status(401).json({ message: 'Account not found' });
    }

    const user = users[0];
    if (user.status !== 'active') {
      await conn.rollback();
      return res.status(403).json({ message: `Account is ${user.status}. Contact admin.` });
    }

    await conn.query('UPDATE refresh_tokens SET revoked_at = NOW() WHERE id = ?', [tokenRows[0].id]);
    const tokens = await issueTokenPair(user, conn);

    await conn.commit();
    return res.json({
      ...tokens,
      user
    });
  } catch (err) {
    await conn.rollback();
    return res.status(500).json({ message: 'Failed to refresh authentication token' });
  } finally {
    conn.release();
  }
}

/**
 * POST /api/auth/logout
 * Revokes the provided refresh token so it cannot be reused.
 */
async function logout(req, res) {
  try {
    const rawRefresh = req.body?.refreshToken || req.body?.refresh_token || req.headers['x-refresh-token'];
    if (rawRefresh) {
      await pool.query(
        'UPDATE refresh_tokens SET revoked_at = NOW() WHERE token_hash = ? AND revoked_at IS NULL',
        [hashToken(String(rawRefresh).trim())]
      );
    }
    return res.json({ message: 'Logged out successfully' });
  } catch {
    return res.status(500).json({ message: 'Failed to logout' });
  }
}

module.exports = { login, registerUser, registerPatient, refreshAccessToken, logout, getMe };
