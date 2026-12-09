const bcrypt = require('bcryptjs');
const pool = require('../config/database');
const appointmentService = require('../services/appointmentService');
const { getStandardClinicSlots } = require('../utils/timeUtils');
const { doctorHasAnySpecialization } = require('../utils/specializationUtils');

function normalizeAndValidatePhone(rawPhone) {
  const normalized = String(rawPhone || '').replace(/\D/g, '');
  if (!/^\d{10}$/.test(normalized)) {
    return null;
  }
  return normalized;
}

async function syncSpecializationSessionTypes(conn, specializationText) {
  if (!specializationText) return;
  const parts = String(specializationText)
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
  for (const name of parts) {
    const [[existing]] = await conn.query(
      'SELECT id FROM session_types WHERE LOWER(name) = LOWER(?) LIMIT 1',
      [name]
    );
    if (!existing) {
      await conn.query(
        'INSERT INTO session_types (name, duration_minutes, description, status) VALUES (?, 45, ?, TRUE)',
        [name, `${name} session (45 min)`]
      );
    }
  }
}

/**
 * GET /api/admin/dashboard
 * Returns KPI counts, today's booked appointments, and pending leaves.
 */
async function getDashboardStats(req, res) {
  try {
    const today = req.query.date || new Date().toISOString().slice(0, 10);

    const [[doctorCount]] = await pool.query(
      "SELECT COUNT(*) AS total FROM users WHERE role = 'doctor' AND status = 'active'"
    );
    const [[patientCount]] = await pool.query(
      "SELECT COUNT(*) AS total FROM users WHERE role = 'patient' AND status = 'active'"
    );
    const [[todayClassesCount]] = await pool.query(
      "SELECT COUNT(*) AS total FROM appointments WHERE appointment_date = ? AND status IN ('scheduled', 'completed')",
      [today]
    );
    const [[activeDoctorLeavesCount]] = await pool.query(
      "SELECT COUNT(*) AS total FROM leave_requests WHERE leave_type = 'doctor' AND status = 'approved' AND to_date >= ?",
      [today]
    );

    const [doctors] = await pool.query(
      `SELECT dp.id AS doctor_id, dp.user_id, u.name, dp.specialization
       FROM doctor_profiles dp
       JOIN users u ON u.id = dp.user_id
       WHERE u.status = 'active'
       ORDER BY u.name ASC`
    );

    const [patients] = await pool.query(
      `SELECT pp.id AS patient_id, pp.patient_code, u.name
       FROM patient_profiles pp
       JOIN users u ON u.id = pp.user_id
       WHERE u.status = 'active'
       ORDER BY u.name ASC`
    );

    const [todaySessions] = await pool.query(
      `SELECT
          a.id,
          a.appointment_date AS session_date,
          a.start_time,
          a.end_time,
          a.status,
          a.notes,
          a.created_at AS booked_at,
          du.name AS doctor_name,
          dp.id AS doctor_id,
          dp.specialization AS doctor_specialization,
          pp.id AS patient_id,
          pu.name AS patient_name,
          pp.patient_code,
          pu.phone AS patient_phone,
          pu.email AS patient_email,
          pp.age AS patient_age,
          pp.gender AS patient_gender,
          st.name AS therapy_name,
          st.duration_minutes
       FROM appointments a
       JOIN doctor_profiles dp ON dp.id = a.doctor_id
       JOIN users du ON du.id = dp.user_id
       JOIN patient_profiles pp ON pp.id = a.patient_id
       JOIN users pu ON pu.id = pp.user_id
       JOIN session_types st ON st.id = a.session_type_id
       WHERE a.appointment_date = ? AND a.status IN ('scheduled', 'completed', 'absent')
       ORDER BY du.name ASC, a.start_time ASC`,
      [today]
    );

    const [leaveDocs] = await pool.query(
      `SELECT DISTINCT dp.id AS doctor_id
       FROM leave_requests lr
       JOIN doctor_profiles dp ON dp.user_id = lr.user_id
       WHERE lr.status = 'approved' AND lr.leave_type = 'doctor' AND ? BETWEEN lr.from_date AND lr.to_date`,
      [today]
    );

    const [recentLeaves] = await pool.query(
      `SELECT
          lr.*,
          u.name AS user_name,
          u.phone AS user_phone
       FROM leave_requests lr
       JOIN users u ON u.id = lr.user_id
       WHERE lr.leave_type = 'doctor' AND lr.status = 'approved' AND lr.to_date >= ?
       ORDER BY lr.from_date ASC
       LIMIT 6`,
      [today]
    );

    return res.json({
      date: today,
      kpis: {
        totalDoctors: doctorCount.total,
        totalPatients: patientCount.total,
        todaysClasses: todayClassesCount.total,
        pendingLeaves: activeDoctorLeavesCount.total
      },
      doctors: doctors.map(({ user_id, ...rest }) => rest),
      patients,
      slots: getStandardClinicSlots(),
      doctorLeaveIds: leaveDocs.map((d) => d.doctor_id),
      todaySessions,
      recentLeaves
    });
  } catch (err) {
    console.error('Dashboard stats error:', err);
    return res.status(500).json({ message: 'Failed to load admin dashboard stats' });
  }
}

/**
 * GET /api/admin/doctors
 * Optional query params: ?search=...&specialization=...&status=active|inactive
 */
async function listDoctors(req, res) {
  try {
    const { search, status, specialization, spec } = req.query;
    const clauses = [];
    const params = [];

    const trimmedSearch = String(search || '').trim();
    if (trimmedSearch) {
      const like = `%${trimmedSearch}%`;
      clauses.push("(u.name LIKE ? OR COALESCE(dp.specialization, '') LIKE ? OR u.phone LIKE ? OR COALESCE(u.email, '') LIKE ?)");
      params.push(like, like, like, like);
    }

    const normalizedStatus = String(status || '').trim().toLowerCase();
    if (normalizedStatus && normalizedStatus !== 'all') {
      clauses.push('u.status = ?');
      params.push(normalizedStatus);
    }

    const whereSql = clauses.length ? `WHERE ${clauses.join(' AND ')}` : '';
    const [rows] = await pool.query(
      `SELECT
          dp.id AS doctor_id,
          u.id AS user_id,
          u.name,
          u.email,
          u.phone,
          u.status,
          u.created_at,
          dp.specialization,
          dp.qualification,
          dp.experience_years,
          (SELECT COUNT(DISTINCT a.patient_id)
           FROM appointments a
           WHERE a.doctor_id = dp.id AND a.status = 'scheduled') AS active_patients
       FROM doctor_profiles dp
       JOIN users u ON u.id = dp.user_id
       ${whereSql}
       ORDER BY u.created_at DESC, dp.id DESC`,
      params
    );

    const specFilter = String(specialization || spec || '').trim();
    const doctors =
      specFilter && specFilter.toLowerCase() !== 'all'
        ? rows.filter((doc) => doctorHasAnySpecialization(doc.specialization, [specFilter]))
        : rows;

    return res.json({ doctors });
  } catch (err) {
    return res.status(500).json({ message: 'Failed to fetch doctors' });
  }
}

/**
 * POST /api/admin/doctors
 */
async function createDoctor(req, res) {
  const { name, email, phone, password, specialization, qualification, experience_years } = req.body;
  if (!name || !phone || !password) {
    return res.status(400).json({ message: 'Name, phone, and password are required' });
  }
  const normalizedPhone = normalizeAndValidatePhone(phone);
  if (!normalizedPhone) {
    return res.status(400).json({ message: 'Please enter a valid 10-digit phone number' });
  }
  if (String(password).length < 6) {
    return res.status(400).json({ message: 'Password must be at least 6 characters' });
  }
  const trimmedEmail = email ? email.trim() : null;
  const finalSpec = (specialization || '').trim() || 'Behavioural';

  const conn = await pool.getConnection();
  try {
    await conn.beginTransaction();

    const [existing] = await conn.query(
      'SELECT id FROM users WHERE phone = ? OR (email IS NOT NULL AND email = ?)',
      [normalizedPhone, trimmedEmail]
    );
    if (existing.length) {
      await conn.rollback();
      return res.status(409).json({ message: 'Doctor with this phone or email already exists' });
    }

    const hash = await bcrypt.hash(password, 10);
    const [userRes] = await conn.query(
      `INSERT INTO users (name, email, phone, password_hash, role, status)
       VALUES (?, ?, ?, ?, 'doctor', 'active')`,
      [name.trim(), trimmedEmail, normalizedPhone, hash]
    );

    const [docRes] = await conn.query(
      `INSERT INTO doctor_profiles (user_id, specialization, qualification, experience_years)
       VALUES (?, ?, ?, ?)`,
      [userRes.insertId, finalSpec, qualification || '', Number(experience_years || 0)]
    );

    await syncSpecializationSessionTypes(conn, finalSpec);

    await conn.commit();

    return res.status(201).json({
      message: 'Doctor created successfully',
      doctor: {
        doctor_id: docRes.insertId,
        user_id: userRes.insertId,
        name: name.trim(),
        email: trimmedEmail,
        phone: normalizedPhone,
        specialization: finalSpec,
        qualification: qualification || '',
        experience_years: Number(experience_years || 0),
        status: 'active'
      }
    });
  } catch (err) {
    await conn.rollback();
    console.error('Create doctor error:', err);
    return res.status(500).json({ message: 'Failed to create doctor' });
  } finally {
    conn.release();
  }
}

/**
 * PATCH /api/admin/doctors/:doctorId
 */
async function updateDoctor(req, res) {
  const { doctorId } = req.params;
  const { name, email, phone, password, specialization, qualification, experience_years, status } = req.body;

  let normalizedPhone;
  if (phone !== undefined) {
    normalizedPhone = normalizeAndValidatePhone(phone);
    if (!normalizedPhone) {
      return res.status(400).json({ message: 'Please enter a valid 10-digit phone number' });
    }
  }
  if (password !== undefined && password !== '' && String(password).length < 6) {
    return res.status(400).json({ message: 'Password must be at least 6 characters' });
  }

  const conn = await pool.getConnection();
  try {
    await conn.beginTransaction();
    const [rows] = await conn.query(
      `SELECT dp.user_id, u.name, u.email, u.phone, u.status
       FROM doctor_profiles dp
       JOIN users u ON u.id = dp.user_id
       WHERE dp.id = ? LIMIT 1`,
      [doctorId]
    );
    if (!rows.length) {
      await conn.rollback();
      return res.status(404).json({ message: 'Doctor not found' });
    }
    const existingUser = rows[0];
    const userId = existingUser.user_id;

    const nextName = name !== undefined ? name.trim() : existingUser.name;
    if (!nextName) {
      await conn.rollback();
      return res.status(400).json({ message: 'Doctor name is required' });
    }
    const nextEmail = email !== undefined ? email.trim() || null : existingUser.email;
    const nextPhone = normalizedPhone !== undefined ? normalizedPhone : existingUser.phone;
    const nextStatus = status || existingUser.status;

    const [duplicates] = await conn.query(
      'SELECT id FROM users WHERE (phone = ? OR (? IS NOT NULL AND email = ?)) AND id != ? LIMIT 1',
      [nextPhone, nextEmail, nextEmail, userId]
    );
    if (duplicates.length) {
      await conn.rollback();
      return res.status(409).json({ message: 'Another account already uses this phone or email' });
    }

    if (password !== undefined && password !== '') {
      const hash = await bcrypt.hash(password, 10);
      await conn.query(
        `UPDATE users SET name = ?, email = ?, phone = ?, status = ?, password_hash = ? WHERE id = ?`,
        [nextName, nextEmail, nextPhone, nextStatus, hash, userId]
      );
    } else {
      await conn.query(
        `UPDATE users SET name = ?, email = ?, phone = ?, status = ? WHERE id = ?`,
        [nextName, nextEmail, nextPhone, nextStatus, userId]
      );
    }

    const nextSpec = specialization !== undefined ? specialization.trim() : null;

    await conn.query(
      `UPDATE doctor_profiles
       SET specialization = COALESCE(?, specialization),
           qualification = COALESCE(?, qualification),
           experience_years = COALESCE(?, experience_years)
       WHERE id = ?`,
      [
        nextSpec,
        qualification !== undefined ? qualification : null,
        experience_years !== undefined ? Number(experience_years) : null,
        doctorId
      ]
    );

    if (nextSpec) {
      await syncSpecializationSessionTypes(conn, nextSpec);
    }

    await conn.commit();
    return res.json({ message: 'Doctor updated successfully' });
  } catch (err) {
    await conn.rollback();
    console.error('Update doctor error:', err);
    return res.status(500).json({ message: 'Failed to update doctor' });
  } finally {
    conn.release();
  }
}

/**
 * GET /api/admin/patients
 * Optional query params: ?search=...&status=active|inactive
 */
async function listPatients(req, res) {
  try {
    const { search, status } = req.query;
    const clauses = [];
    const params = [];

    const trimmedSearch = String(search || '').trim();
    if (trimmedSearch) {
      const like = `%${trimmedSearch}%`;
      clauses.push("(pp.patient_code LIKE ? OR u.name LIKE ? OR u.phone LIKE ? OR COALESCE(u.email, '') LIKE ?)");
      params.push(like, like, like, like);
    }

    const normalizedStatus = String(status || '').trim().toLowerCase();
    if (normalizedStatus && normalizedStatus !== 'all') {
      clauses.push('u.status = ?');
      params.push(normalizedStatus);
    }

    const whereSql = clauses.length ? `WHERE ${clauses.join(' AND ')}` : '';
    const [rows] = await pool.query(
      `SELECT
          pp.id AS patient_id,
          u.id AS user_id,
          pp.patient_code,
          u.name,
          u.email,
          u.phone,
          u.status,
          u.created_at,
          pp.age,
          pp.gender,
          pp.address
       FROM patient_profiles pp
       JOIN users u ON u.id = pp.user_id
       ${whereSql}
       ORDER BY pp.id DESC`,
      params
    );

    const summaryMap = await appointmentService.getPatientSessionSummaryMap(
      rows.map((r) => r.patient_id)
    );
    const enriched = rows.map((r) => ({
      ...r,
      session_summary: summaryMap.get(Number(r.patient_id)) || {
        has_active_plan: false,
        can_assign_new: true,
        active_package: null,
        latest_package: null,
        total_assigned: 0,
        total_remaining: 0,
        total_booked: 0,
        total_taken: 0,
        total_scheduled: 0,
        all_time_taken: 0,
        all_time_scheduled: 0,
        items: []
      }
    }));

    return res.json({ patients: enriched });
  } catch (err) {
    return res.status(500).json({ message: 'Failed to fetch patients' });
  }
}

/**
 * PATCH /api/admin/patients/:patientId/status
 */
async function updatePatientStatus(req, res) {
  try {
    const { patientId } = req.params;
    const { status } = req.body;
    if (!['active', 'inactive', 'blocked'].includes(status)) {
      return res.status(400).json({ message: 'Invalid status' });
    }
    const [rows] = await pool.query('SELECT user_id FROM patient_profiles WHERE id = ?', [patientId]);
    if (!rows.length) {
      return res.status(404).json({ message: 'Patient not found' });
    }
    await pool.query('UPDATE users SET status = ? WHERE id = ?', [status, rows[0].user_id]);
    return res.json({ message: 'Patient status updated' });
  } catch (err) {
    return res.status(500).json({ message: 'Failed to update patient status' });
  }
}

/**
 * GET /api/admin/reports/attendance
 */
async function getAttendanceReport(req, res) {
  try {
    const { from_date, to_date, doctor_id } = req.query;
    const from = from_date || new Date(Date.now() - 30 * 86400000).toISOString().slice(0, 10);
    const to = to_date || new Date(Date.now() + 7 * 86400000).toISOString().slice(0, 10);

    const params = [from, to];
    let doctorFilter = '';
    if (doctor_id) {
      doctorFilter = 'AND a.doctor_id = ?';
      params.push(doctor_id);
    }

    const [summaryRows] = await pool.query(
      `SELECT a.status, COUNT(*) AS count
       FROM appointments a
       WHERE a.appointment_date BETWEEN ? AND ? ${doctorFilter}
       GROUP BY a.status`,
      params
    );

    const [sessions] = await pool.query(
      `SELECT
          a.id,
          a.appointment_date AS session_date,
          a.start_time,
          a.end_time,
          a.status,
          a.notes,
          a.created_at AS booked_at,
          du.name AS doctor_name,
          pu.name AS patient_name,
          pp.patient_code,
          st.name AS therapy_name
       FROM appointments a
       JOIN doctor_profiles dp ON dp.id = a.doctor_id
       JOIN users du ON du.id = dp.user_id
       JOIN patient_profiles pp ON pp.id = a.patient_id
       JOIN users pu ON pu.id = pp.user_id
       JOIN session_types st ON st.id = a.session_type_id
       WHERE a.appointment_date BETWEEN ? AND ? ${doctorFilter}
       ORDER BY a.appointment_date DESC, a.start_time ASC
       LIMIT 200`,
      params
    );

    return res.json({ from_date: from, to_date: to, summary: summaryRows, sessions });
  } catch (err) {
    return res.status(500).json({ message: 'Failed to load attendance report' });
  }
}

module.exports = {
  getDashboardStats,
  listDoctors,
  createDoctor,
  updateDoctor,
  listPatients,
  updatePatientStatus,
  getAttendanceReport
};
