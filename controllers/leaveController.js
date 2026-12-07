const pool = require('../config/database');
const appointmentService = require('../services/appointmentService');

/**
 * GET /api/leaves
 * Returns doctor leave entries only (Admin sees all doctors; doctor sees their own).
 */
async function listLeaves(req, res) {
  try {
    const params = [];
    const clauses = ["lr.leave_type = 'doctor'"];

    if (req.user.role === 'doctor') {
      clauses.push('lr.user_id = ?');
      params.push(req.user.id);
    }

    const whereSql = `WHERE ${clauses.join(' AND ')}`;

    const [rows] = await pool.query(
      `SELECT
          lr.*,
          dp.id AS doctor_id,
          dp.specialization,
          u.name AS user_name,
          u.phone AS user_phone,
          u.email AS user_email,
          approver.name AS added_by_name
       FROM leave_requests lr
       JOIN users u ON u.id = lr.user_id
       LEFT JOIN doctor_profiles dp ON dp.user_id = u.id
       LEFT JOIN users approver ON approver.id = lr.approved_by
       ${whereSql}
       ORDER BY lr.from_date DESC, lr.created_at DESC`,
      params
    );

    return res.json({ leaves: rows });
  } catch (err) {
    return res.status(500).json({ message: 'Failed to load doctor leaves' });
  }
}

/**
 * POST /api/leaves
 * Admin or Doctor adds a doctor leave directly (no approve/reject step).
 */
async function applyLeave(req, res) {
  const { doctor_id, from_date, to_date, reason } = req.body;
  if (!from_date || !to_date || !reason || !String(reason).trim()) {
    return res.status(400).json({ message: 'From date, to date, and reason are required' });
  }
  if (to_date < from_date) {
    return res.status(400).json({ message: 'To date cannot be before from date' });
  }

  const conn = await pool.getConnection();
  try {
    await conn.beginTransaction();

    let doctorUserId = req.user.id;
    if (req.user.role === 'admin') {
      if (!doctor_id) {
        await conn.rollback();
        return res.status(400).json({ message: 'Please select a doctor' });
      }
      const [[docRow]] = await conn.query(
        `SELECT dp.user_id
         FROM doctor_profiles dp
         JOIN users u ON u.id = dp.user_id
         WHERE dp.id = ? AND u.status = 'active'
         LIMIT 1`,
        [Number(doctor_id)]
      );
      if (!docRow) {
        await conn.rollback();
        return res.status(404).json({ message: 'Selected doctor not found or inactive' });
      }
      doctorUserId = docRow.user_id;
    } else if (req.user.role !== 'doctor') {
      await conn.rollback();
      return res.status(403).json({ message: 'Only Admin or Doctor can add doctor leave' });
    }

    const [ins] = await conn.query(
      `INSERT INTO leave_requests (user_id, leave_type, from_date, to_date, reason, status, approved_by)
       VALUES (?, 'doctor', ?, ?, ?, 'approved', ?)`,
      [doctorUserId, from_date, to_date, String(reason).trim(), req.user.id]
    );

    const cancelledCount = await appointmentService.handleDoctorLeaveAppointments(conn, {
      doctorUserId,
      fromDate: from_date,
      toDate: to_date
    });

    await conn.commit();

    const [[created]] = await pool.query(
      `SELECT lr.*, dp.id AS doctor_id, dp.specialization, u.name AS user_name, u.phone AS user_phone, u.email AS user_email
       FROM leave_requests lr
       JOIN users u ON u.id = lr.user_id
       LEFT JOIN doctor_profiles dp ON dp.user_id = u.id
       WHERE lr.id = ?`,
      [ins.insertId]
    );

    return res.status(201).json({
      message: cancelledCount
        ? `Doctor leave added (${cancelledCount} scheduled slot(s) cancelled).`
        : 'Doctor leave added.',
      leave: created,
      cancelled_sessions_count: cancelledCount
    });
  } catch (err) {
    await conn.rollback();
    console.error('Add doctor leave error:', err);
    return res.status(500).json({ message: 'Failed to add doctor leave' });
  } finally {
    conn.release();
  }
}

module.exports = {
  listLeaves,
  applyLeave
};
