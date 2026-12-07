const pool = require('../config/database');

const DEFAULT_SESSION_TYPES = [
  { name: 'Behavioural', description: 'Behavioural therapy and counseling session (45 min)' },
  { name: 'Meditation', description: 'Guided mindfulness and meditation session (45 min)' },
  { name: 'Yoga', description: 'Therapeutic yoga and breathing session (45 min)' }
];

/**
 * Ensures appointment booking tables exist in the active database and
 * populates the core session types (Behavioural, Meditation, Yoga) if empty.
 */
async function ensureAppointmentSchema() {
  await pool.query(`
    CREATE TABLE IF NOT EXISTS session_types (
      id BIGINT AUTO_INCREMENT PRIMARY KEY,
      name VARCHAR(100) NOT NULL UNIQUE,
      duration_minutes INT NOT NULL DEFAULT 45,
      description TEXT,
      status BOOLEAN DEFAULT TRUE,
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
    )
  `);

  await pool.query(`
    CREATE TABLE IF NOT EXISTS appointment_packages (
      id BIGINT AUTO_INCREMENT PRIMARY KEY,
      patient_id BIGINT NOT NULL,
      created_by_user_id BIGINT NOT NULL,
      status ENUM('active', 'completed', 'cancelled') DEFAULT 'active',
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      FOREIGN KEY (patient_id) REFERENCES patient_profiles(id) ON DELETE CASCADE,
      FOREIGN KEY (created_by_user_id) REFERENCES users(id)
    )
  `);

  await pool.query(`
    CREATE TABLE IF NOT EXISTS appointment_package_items (
      id BIGINT AUTO_INCREMENT PRIMARY KEY,
      package_id BIGINT NOT NULL,
      session_type_id BIGINT NOT NULL,
      total_sessions INT NOT NULL,
      remaining_sessions INT NOT NULL,
      FOREIGN KEY (package_id) REFERENCES appointment_packages(id) ON DELETE CASCADE,
      FOREIGN KEY (session_type_id) REFERENCES session_types(id)
    )
  `);

  // Upgrade legacy appointment_package_items if it used therapy_id instead of session_type_id
  const [pkgItemCols] = await pool.query('SHOW COLUMNS FROM appointment_package_items');
  const pkgColNames = pkgItemCols.map((c) => c.Field);
  if (!pkgColNames.includes('session_type_id') && pkgColNames.includes('therapy_id')) {
    const [fks] = await pool.query(
      `SELECT CONSTRAINT_NAME
       FROM INFORMATION_SCHEMA.KEY_COLUMN_USAGE
       WHERE TABLE_SCHEMA = DATABASE()
         AND TABLE_NAME = 'appointment_package_items'
         AND COLUMN_NAME = 'therapy_id'
         AND REFERENCED_TABLE_NAME IS NOT NULL`
    );
    for (const fk of fks) {
      await pool.query(`ALTER TABLE appointment_package_items DROP FOREIGN KEY \`${fk.CONSTRAINT_NAME}\``);
    }
    await pool.query(
      'ALTER TABLE appointment_package_items CHANGE COLUMN therapy_id session_type_id BIGINT NOT NULL'
    );
    await pool.query(
      'ALTER TABLE appointment_package_items ADD CONSTRAINT fk_pkg_item_session_type FOREIGN KEY (session_type_id) REFERENCES session_types(id)'
    );
  }

  await pool.query(`
    CREATE TABLE IF NOT EXISTS appointments (
      id BIGINT AUTO_INCREMENT PRIMARY KEY,
      package_item_id BIGINT NULL,
      doctor_id BIGINT NOT NULL,
      patient_id BIGINT NOT NULL,
      session_type_id BIGINT NOT NULL,
      appointment_date DATE NOT NULL,
      start_time TIME NOT NULL,
      end_time TIME NOT NULL,
      status ENUM('scheduled', 'completed', 'cancelled', 'rescheduled', 'absent') DEFAULT 'scheduled',
      notes TEXT,
      booked_by_user_id BIGINT NOT NULL,
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      FOREIGN KEY (package_item_id) REFERENCES appointment_package_items(id) ON DELETE SET NULL,
      FOREIGN KEY (doctor_id) REFERENCES doctor_profiles(id),
      FOREIGN KEY (patient_id) REFERENCES patient_profiles(id),
      FOREIGN KEY (session_type_id) REFERENCES session_types(id),
      FOREIGN KEY (booked_by_user_id) REFERENCES users(id),
      INDEX idx_appt_date_doc (appointment_date, doctor_id),
      INDEX idx_appt_date_pat (appointment_date, patient_id)
    )
  `);

  const [[countRow]] = await pool.query('SELECT COUNT(*) AS cnt FROM session_types');
  if (countRow.cnt === 0) {
    for (const item of DEFAULT_SESSION_TYPES) {
      await pool.query(
        'INSERT IGNORE INTO session_types (name, duration_minutes, description, status) VALUES (?, 45, ?, TRUE)',
        [item.name, item.description]
      );
    }
  }

  // Drop unused legacy & removed report/checkpoint tables (reverse FK order)
  const legacyTables = [
    'class_sessions',
    'schedule_templates',
    'doctor_patient_assignments',
    'therapy_types',
    'doctor_session_types',
    'transaction_dtl',
    'transaction_hdr',
    'checkpoint',
    'patient_reports',
    'patient_report_fields'
  ];
  for (const tbl of legacyTables) {
    await pool.query(`DROP TABLE IF EXISTS \`${tbl}\``);
  }

  // Refresh token storage for access + refresh token rotation & revocation
  await pool.query(`
    CREATE TABLE IF NOT EXISTS refresh_tokens (
      id BIGINT AUTO_INCREMENT PRIMARY KEY,
      user_id BIGINT NOT NULL,
      token_hash VARCHAR(64) NOT NULL UNIQUE,
      expires_at DATETIME NOT NULL,
      revoked_at DATETIME NULL,
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE,
      INDEX idx_refresh_user (user_id)
    )
  `);
}

module.exports = { ensureAppointmentSchema };
