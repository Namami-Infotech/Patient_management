const jwt = require('jsonwebtoken');
const pool = require('../config/database');

/**
 * Verifies Bearer JWT token and attaches active user record to req.user.
 */
async function authenticate(req, res, next) {
  try {
    const authHeader = req.headers.authorization || '';
    if (!authHeader.startsWith('Bearer ')) {
      return res.status(401).json({ message: 'Authentication token required' });
    }

    const token = authHeader.slice(7).trim();
    const decoded = jwt.verify(token, process.env.JWT_SECRET || 'dev_secret_key');
    if (decoded.type && decoded.type !== 'access') {
      return res.status(401).json({ message: 'Invalid token type; access token required' });
    }

    const [rows] = await pool.query(
      'SELECT id, name, email, phone, role, status FROM users WHERE id = ? LIMIT 1',
      [decoded.id]
    );

    if (!rows.length) {
      return res.status(401).json({ message: 'Account not found' });
    }

    const user = rows[0];
    if (user.status !== 'active') {
      return res.status(403).json({ message: `Account is ${user.status}` });
    }

    req.user = user;
    next();
  } catch (err) {
    return res.status(401).json({ message: 'Invalid or expired authentication token' });
  }
}

/**
 * Restricts route access to one or more allowed roles.
 */
function authorize(...allowedRoles) {
  return (req, res, next) => {
    if (!req.user || !allowedRoles.includes(req.user.role)) {
      return res.status(403).json({
        message: `Access denied. Required role: ${allowedRoles.join(' or ')}`
      });
    }
    next();
  };
}

module.exports = { authenticate, authorize };
