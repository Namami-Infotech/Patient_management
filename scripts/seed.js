const fs = require('fs');
const path = require('path');
const mysql = require('mysql2/promise');
const bcrypt = require('bcryptjs');
require('dotenv').config({ path: path.join(__dirname, '../.env') });
const { ensureAppointmentSchema } = require('../database/ensureAppointmentSchema');

/**
 * Initializes the database schema and creates only the initial Admin user
 * if no admin account exists yet. No sample/demo data is inserted.
 */
async function initAdmin() {
  const connection = await mysql.createConnection({
    host: process.env.DB_HOST || 'localhost',
    port: Number(process.env.DB_PORT || 3306),
    user: process.env.DB_USER || 'root',
    password: process.env.DB_PASSWORD || '',
    multipleStatements: true
  });

  try {
    const dbName = process.env.DB_NAME || 'clinic_management';
    if (!/^[A-Za-z0-9_]+$/.test(dbName)) {
      throw new Error(`Invalid DB_NAME: ${dbName}`);
    }
    await connection.query(
      `CREATE DATABASE IF NOT EXISTS \`${dbName}\` CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci`
    );
    await connection.query(`USE \`${dbName}\``);

    const rawSchemaSql = fs.readFileSync(path.join(__dirname, '../database/schema.sql'), 'utf8');
    const tableSchemaSql = rawSchemaSql
      .replace(/CREATE DATABASE[\s\S]*?;\s*/i, '')
      .replace(/USE\s+[^;]+;\s*/i, '');
    await connection.query(tableSchemaSql);
    await ensureAppointmentSchema();

    const [[existingAdmin]] = await connection.query("SELECT id FROM users WHERE role = 'admin' LIMIT 1");
    if (existingAdmin) {
      console.log('Schema ready. Admin account already exists.');
      return;
    }

    const adminHash = await bcrypt.hash('123456', 10);
    await connection.query(
      `INSERT INTO users (name, email, phone, password_hash, role, status)
       VALUES ('Hospital Admin', 'admin@hospital.com', '9000000001', ?, 'admin', 'active')`,
      [adminHash]
    );

    console.log('Database initialized with Admin account only.');
    console.log('Admin login: admin@hospital.com / 123456');
  } finally {
    await connection.end();
  }
}

initAdmin().catch((err) => {
  console.error('Initialization failed:', err);
  process.exit(1);
});
