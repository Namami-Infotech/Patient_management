const pool = require('../config/database');
const appointmentService = require('../services/appointmentService');

/**
 * GET /api/portal/doctor/overview
 */
async function getDoctorOverview(req, res) {
  try {
    const [docRows] = await pool.query(
      `SELECT dp.*, u.name AS doctor_name
       FROM doctor_profiles dp
       JOIN users u ON u.id = dp.user_id
       WHERE dp.user_id = ?
       LIMIT 1`,
      [req.user.id]
    );
    if (!docRows.length) {
      return res.status(404).json({ message: 'Doctor profile not found' });
    }
    const doctorId = docRows[0].id;
    const today = req.query.date || new Date().toISOString().slice(0, 10);

    const [patients] = await pool.query(
      `SELECT
          MIN(a.appointment_date) AS start_date,
          pp.id AS patient_id,
          pp.patient_code,
          pp.age,
          pp.gender,
          pu.name AS patient_name,
          pu.phone AS patient_phone,
          GROUP_CONCAT(DISTINCT st.name ORDER BY st.name SEPARATOR ', ') AS therapy_name
       FROM appointments a
       JOIN patient_profiles pp ON pp.id = a.patient_id
       JOIN users pu ON pu.id = pp.user_id
       JOIN session_types st ON st.id = a.session_type_id
       WHERE a.doctor_id = ? AND a.status IN ('scheduled', 'completed')
       GROUP BY pp.id
       ORDER BY pu.name ASC`,
      [doctorId]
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
          pu.name AS patient_name,
          pu.phone AS patient_phone,
          pp.patient_code,
          pp.age AS patient_age,
          pp.gender AS patient_gender,
          st.name AS therapy_name
       FROM appointments a
       JOIN patient_profiles pp ON pp.id = a.patient_id
       JOIN users pu ON pu.id = pp.user_id
       JOIN session_types st ON st.id = a.session_type_id
       WHERE a.doctor_id = ? AND a.appointment_date >= DATE_SUB(?, INTERVAL 30 DAY)
       ORDER BY a.appointment_date ASC, a.start_time ASC
       LIMIT 200`,
      [doctorId, today]
    );

    const [leaves] = await pool.query(
      `SELECT id, from_date, to_date, reason, status
       FROM leave_requests
       WHERE user_id = ? AND leave_type = 'doctor' AND status = 'approved'
       ORDER BY from_date DESC`,
      [req.user.id]
    );

    const [notifications] = await pool.query(
      'SELECT * FROM notifications WHERE user_id = ? ORDER BY created_at DESC LIMIT 15',
      [req.user.id]
    );

    return res.json({
      profile: docRows[0],
      patients,
      sessions,
      leaves,
      notifications
    });
  } catch (err) {
    return res.status(500).json({ message: 'Failed to load doctor portal data' });
  }
}

/**
 * PATCH /api/portal/doctor/sessions/:id/attendance
 * Doctors can mark their own appointment as completed or absent.
 */
async function markSessionAttendance(req, res) {
  try {
    const { id } = req.params;
    const { status, notes } = req.body;
    if (!['completed', 'absent'].includes(status)) {
      return res.status(400).json({ message: 'Doctors can only mark sessions completed or absent' });
    }

    const [rows] = await pool.query(
      `SELECT a.id
       FROM appointments a
       JOIN doctor_profiles dp ON dp.id = a.doctor_id
       WHERE a.id = ? AND dp.user_id = ?
       LIMIT 1`,
      [id, req.user.id]
    );

    if (!rows.length) {
      return res.status(404).json({ message: 'Appointment not found for this doctor' });
    }

    await pool.query(
      'UPDATE appointments SET status = ?, notes = COALESCE(?, notes) WHERE id = ?',
      [status, notes || null, id]
    );

    return res.json({ message: `Session marked as ${status}` });
  } catch (err) {
    return res.status(500).json({ message: 'Failed to update attendance' });
  }
}

/**
 * GET /api/portal/patient/overview
 * Optional query params: ?search=...&status=...&date=YYYY-MM-DD
 */
async function getPatientOverview(req, res) {
  try {
    const [patRows] = await pool.query('SELECT * FROM patient_profiles WHERE user_id = ? LIMIT 1', [req.user.id]);
    if (!patRows.length) {
      return res.status(404).json({ message: 'Patient profile not found' });
    }
    const patientId = patRows[0].id;
    const { search, status, date } = req.query;

    const [assignments] = await pool.query(
      `SELECT
          dp.id,
          du.name AS doctor_name,
          du.phone AS doctor_phone,
          du.email AS doctor_email,
          dp.specialization,
          dp.qualification,
          dp.experience_years,
          GROUP_CONCAT(DISTINCT st.name ORDER BY st.name SEPARATOR ', ') AS therapy_name,
          45 AS duration_minutes,
          MIN(a.appointment_date) AS start_date,
          'active' AS status
       FROM appointments a
       JOIN doctor_profiles dp ON dp.id = a.doctor_id
       JOIN users du ON du.id = dp.user_id
       JOIN session_types st ON st.id = a.session_type_id
       WHERE a.patient_id = ? AND a.status IN ('scheduled', 'completed')
       GROUP BY dp.id
       ORDER BY MAX(a.id) DESC`,
      [patientId]
    );

    const sessionClauses = ['a.patient_id = ?'];
    const sessionParams = [patientId];

    const normalizedStatus = String(status || '').trim().toLowerCase();
    if (normalizedStatus && normalizedStatus !== 'all') {
      sessionClauses.push('a.status = ?');
      sessionParams.push(normalizedStatus);
    }

    if (date && String(date).trim()) {
      sessionClauses.push('a.appointment_date = ?');
      sessionParams.push(String(date).trim());
    }

    const trimmedSearch = String(search || '').trim();
    if (trimmedSearch) {
      const like = `%${trimmedSearch}%`;
      sessionClauses.push(
        "(du.name LIKE ? OR st.name LIKE ? OR COALESCE(a.notes, '') LIKE ? OR DATE_FORMAT(a.appointment_date, '%Y-%m-%d') LIKE ?)"
      );
      sessionParams.push(like, like, like, like);
    }

    const [sessions] = await pool.query(
      `SELECT
          a.id,
          a.appointment_date AS session_date,
          a.start_time,
          a.end_time,
          a.status,
          a.notes,
          a.created_at AS booked_at,
          dp.id AS doctor_id,
          dp.specialization AS doctor_specialization,
          du.name AS doctor_name,
          st.name AS therapy_name
       FROM appointments a
       JOIN doctor_profiles dp ON dp.id = a.doctor_id
       JOIN users du ON du.id = dp.user_id
       JOIN session_types st ON st.id = a.session_type_id
       WHERE ${sessionClauses.join(' AND ')}
       ORDER BY a.appointment_date DESC, a.start_time ASC
       LIMIT 100`,
      sessionParams
    );

    const [notifications] = await pool.query(
      'SELECT * FROM notifications WHERE user_id = ? ORDER BY created_at DESC LIMIT 15',
      [req.user.id]
    );

    const summaryMap = await appointmentService.getPatientSessionSummaryMap([patientId]);
    const sessionStats = summaryMap.get(Number(patientId)) || {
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
    };

    return res.json({
      profile: patRows[0],
      assignments,
      sessions,
      notifications,
      sessionStats
    });
  } catch (err) {
    return res.status(500).json({ message: 'Failed to load patient portal data' });
  }
}

/**
 * GET /api/portal/notifications
 * PATCH /api/portal/notifications/:id/read
 */
async function listNotifications(req, res) {
  try {
    const [rows] = await pool.query(
      'SELECT * FROM notifications WHERE user_id = ? ORDER BY created_at DESC LIMIT 30',
      [req.user.id]
    );
    return res.json({ notifications: rows });
  } catch (err) {
    return res.status(500).json({ message: 'Failed to fetch notifications' });
  }
}

async function markNotificationRead(req, res) {
  try {
    await pool.query('UPDATE notifications SET is_read = TRUE WHERE id = ? AND user_id = ?', [
      req.params.id,
      req.user.id
    ]);
    return res.json({ message: 'Notification marked as read' });
  } catch (err) {
    return res.status(500).json({ message: 'Failed to mark notification read' });
  }
}

module.exports = {
  getDoctorOverview,
  markSessionAttendance,
  getPatientOverview,
  listNotifications,
  markNotificationRead
};
