const express = require('express');
const cors = require('cors');
const helmet = require('helmet');
const morgan = require('morgan');
require('dotenv').config();

const pool = require('./config/database');
const { ensureAppointmentSchema } = require('./database/ensureAppointmentSchema');
const authRoutes = require('./routes/authRoutes');
const adminRoutes = require('./routes/adminRoutes');
const appointmentRoutes = require('./routes/appointmentRoutes');
const leaveRoutes = require('./routes/leaveRoutes');
const portalRoutes = require('./routes/portalRoutes');
const checkpointRoutes = require('./routes/checkpointRoutes');

const app = express();

app.use(helmet());
app.use(express.json());
app.use(morgan('dev'));

// Mobile app dynamic checkpoint & transaction APIs (open CORS)
app.use('/api/checkpoints', cors(), checkpointRoutes);

const PRIVATE_NETWORK_ORIGIN_REGEX =
  /^https?:\/\/(localhost|127\.0\.0\.1|10\.\d{1,3}\.\d{1,3}\.\d{1,3}|192\.168\.\d{1,3}\.\d{1,3}|172\.(1[6-9]|2\d|3[0-1])\.\d{1,3}\.\d{1,3})(:\d+)?$/;

const allowedOrigins = (process.env.CLIENT_URL || 'http://localhost:5173')
  .split(',')
  .map((entry) => entry.trim())
  .filter(Boolean);

app.use(
  cors({
    origin(origin, callback) {
      if (!origin) return callback(null, true);
      if (allowedOrigins.includes('*') || allowedOrigins.includes(origin)) {
        return callback(null, true);
      }
      if (process.env.NODE_ENV !== 'production' && PRIVATE_NETWORK_ORIGIN_REGEX.test(origin)) {
        return callback(null, true);
      }
      return callback(new Error(`Origin not allowed by CORS: ${origin}`));
    },
    credentials: true
  })
);

app.get('/health', async (req, res) => {
  try {
    await pool.query('SELECT 1');
    res.json({ status: 'ok', database: 'connected', service: 'hospital-management-api' });
  } catch (err) {
    res.status(503).json({ status: 'degraded', database: 'disconnected', message: err.message });
  }
});

app.use('/api/auth', authRoutes);
app.use('/api/admin', adminRoutes);
app.use('/api/appointments', appointmentRoutes);
app.use('/api/leaves', leaveRoutes);
app.use('/api/portal', portalRoutes);

app.use((req, res) => {
  res.status(404).json({ message: `Route not found: ${req.method} ${req.originalUrl}` });
});

app.use((err, req, res, next) => {
  console.error('Unhandled error:', err);
  res.status(err.statusCode || 500).json({ message: err.message || 'Internal server error' });
});

const PORT = Number(process.env.PORT || 5000);
const HOST = process.env.HOST || '0.0.0.0';

if (require.main === module) {
  ensureAppointmentSchema()
    .then(() => {
      app.listen(PORT, HOST, () => {
        console.log(`Hospital Management API running on http://localhost:${PORT} (listening on ${HOST}:${PORT})`);
      });
    })
    .catch((err) => {
      console.error('Failed to ensure appointment schema:', err);
      process.exit(1);
    });
}

module.exports = app;
