const pool = require('../config/database');
const appointmentService = require('../services/appointmentService');

async function resolvePatientIdForActor(req, requestedPatientId) {
  if (req.user.role === 'patient') {
    const [[row]] = await pool.query('SELECT id FROM patient_profiles WHERE user_id = ? LIMIT 1', [req.user.id]);
    if (!row) {
      throw Object.assign(new Error('Patient profile not found'), { statusCode: 404 });
    }
    return row.id;
  }
  if (!requestedPatientId) {
    throw Object.assign(new Error('Please choose a patient first'), { statusCode: 400 });
  }
  return Number(requestedPatientId);
}

/**
 * GET /api/appointments/session-types
 * Syncs specializations from active doctor_profiles.specialization and returns all active session types.
 */
async function listSessionTypes(req, res) {
  try {
    const [docSpecs] = await pool.query(
      `SELECT dp.specialization
       FROM doctor_profiles dp
       JOIN users u ON u.id = dp.user_id
       WHERE u.status = 'active' AND dp.specialization IS NOT NULL AND dp.specialization <> ''`
    );

    for (const row of docSpecs) {
      const parts = String(row.specialization)
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean);
      for (const name of parts) {
        await pool.query(
          `INSERT INTO session_types (name, duration_minutes, description, status)
           VALUES (?, 45, ?, TRUE)
           ON DUPLICATE KEY UPDATE status = TRUE`,
          [name, `${name} session (45 min)`]
        );
      }
    }

    const [rows] = await pool.query('SELECT * FROM session_types WHERE status = TRUE ORDER BY name ASC');
    return res.json({ sessionTypes: rows });
  } catch (err) {
    return res.status(500).json({ message: 'Failed to load session types' });
  }
}

/**
 * DELETE /api/appointments/session-types/:id (Admin only)
 */
async function deleteSessionType(req, res) {
  try {
    const id = Number(req.params.id);
    const [[usedPkg]] = await pool.query(
      'SELECT COUNT(*) AS cnt FROM appointment_package_items WHERE session_type_id = ?',
      [id]
    );
    const [[usedAppt]] = await pool.query(
      'SELECT COUNT(*) AS cnt FROM appointments WHERE session_type_id = ?',
      [id]
    );
    if (usedPkg.cnt > 0 || usedAppt.cnt > 0) {
      await pool.query('UPDATE session_types SET status = FALSE WHERE id = ?', [id]);
    } else {
      await pool.query('DELETE FROM session_types WHERE id = ?', [id]);
    }
    return res.json({ message: 'Specialization removed' });
  } catch (err) {
    return res.status(500).json({ message: 'Failed to remove specialization' });
  }
}

/**
 * POST /api/appointments/session-types (Admin only)
 */
async function createSessionType(req, res) {
  try {
    const { name, description } = req.body;
    if (!name || !name.trim()) {
      return res.status(400).json({ message: 'Session type name is required' });
    }
    const [ins] = await pool.query(
      'INSERT INTO session_types (name, duration_minutes, description, status) VALUES (?, 45, ?, TRUE)',
      [name.trim(), description || `${name.trim()} therapy session (45 min)`]
    );
    const [[created]] = await pool.query('SELECT * FROM session_types WHERE id = ?', [ins.insertId]);
    return res.status(201).json({ sessionType: created });
  } catch (err) {
    if (err.code === 'ER_DUP_ENTRY') {
      return res.status(409).json({ message: 'Session type already exists' });
    }
    return res.status(500).json({ message: 'Failed to create session type' });
  }
}

/**
 * GET /api/appointments/patients (Admin only)
 */
async function listActivePatients(req, res) {
  try {
    const [rows] = await pool.query(
      `SELECT pp.id AS patient_id, pp.patient_code, u.name, u.phone, u.email, pp.age, pp.gender
       FROM patient_profiles pp
       JOIN users u ON u.id = pp.user_id
       WHERE u.status = 'active'
       ORDER BY u.name ASC`
    );
    return res.json({ patients: rows });
  } catch (err) {
    return res.status(500).json({ message: 'Failed to load patients' });
  }
}

/**
 * GET /api/appointments/doctors?session_type_id=...
 * Returns active doctors matching the chosen specialization from doctor_profiles.specialization.
 */
async function listDoctorsBySpecialization(req, res) {
  try {
    const { session_type_id, session_type_ids } = req.query;
    const rawIds = session_type_ids
      ? String(session_type_ids)
          .split(',')
          .map((x) => Number(x.trim()))
          .filter(Boolean)
      : session_type_id
        ? [Number(session_type_id)]
        : [];

    const doctors = await appointmentService.getDoctorsBySessionType(rawIds);
    return res.json({
      doctors: doctors.map(({ user_id, ...rest }) => rest)
    });
  } catch (err) {
    console.error('List doctors by specialization error:', err);
    return res.status(500).json({ message: 'Failed to load matching doctors' });
  }
}

/**
 * GET /api/appointments/planner?session_type_id=...&session_type_ids=...&show_all=1&patient_id=...&date=YYYY-MM-DD
 */
async function getPlanner(req, res) {
  try {
    const { session_type_id, session_type_ids, show_all, patient_id, date } = req.query;
    if (!date) {
      return res.status(400).json({ message: 'Date is required' });
    }
    const parsedIds = session_type_ids
      ? String(session_type_ids)
          .split(',')
          .map((x) => Number(x.trim()))
          .filter(Boolean)
      : session_type_id
        ? [Number(session_type_id)]
        : [];

    const resolvedPatientId = await resolvePatientIdForActor(req, patient_id);
    const planner = await appointmentService.getPlannerCalendar({
      sessionTypeId: session_type_id ? Number(session_type_id) : null,
      sessionTypeIds: parsedIds,
      showAll: show_all === '1' || show_all === 'true',
      patientId: resolvedPatientId,
      date
    });
    return res.json(planner);
  } catch (err) {
    return res.status(err.statusCode || 500).json({ message: err.message });
  }
}

/**
 * GET /api/appointments/slots?doctor_id=...&patient_id=...&date=YYYY-MM-DD
 */
async function getSlots(req, res) {
  try {
    const { doctor_id, patient_id, date } = req.query;
    if (!doctor_id || !date) {
      return res.status(400).json({ message: 'Doctor and date are required' });
    }
    const resolvedPatientId = await resolvePatientIdForActor(req, patient_id);
    const result = await appointmentService.getDoctorSlotsForDate({
      doctorId: Number(doctor_id),
      patientId: resolvedPatientId,
      date
    });
    return res.json(result);
  } catch (err) {
    return res.status(err.statusCode || 500).json({ message: err.message });
  }
}

/**
 * GET /api/appointments/packages?patient_id=...
 */
async function listPackages(req, res) {
  try {
    const patientId = await resolvePatientIdForActor(req, req.query.patient_id);
    const enriched = await appointmentService.getPackagesForPatient(patientId);
    return res.json({ packages: enriched });
  } catch (err) {
    return res.status(err.statusCode || 500).json({ message: err.message });
  }
}

/**
 * POST /api/appointments/packages
 */
async function createPackage(req, res) {
  try {
    const patientId = await resolvePatientIdForActor(req, req.body.patient_id);
    const pkg = await appointmentService.createAppointmentPackage({
      patientId,
      createdByUserId: req.user.id,
      items: req.body.items
    });
    return res.status(201).json({ package: pkg });
  } catch (err) {
    return res.status(err.statusCode || 500).json({ message: err.message });
  }
}

/**
 * POST /api/appointments/book
 */
async function bookSlot(req, res) {
  try {
    const { package_item_id, doctor_id, patient_id, session_type_id, appointment_date, start_time, notes } = req.body;
    if (!doctor_id || !appointment_date || !start_time) {
      return res.status(400).json({ message: 'Doctor, appointment date, and start time are required' });
    }

    const resolvedPatientId = await resolvePatientIdForActor(req, patient_id);
    const result = await appointmentService.bookAppointmentSlot({
      packageItemId: package_item_id ? Number(package_item_id) : null,
      doctorId: Number(doctor_id),
      patientId: resolvedPatientId,
      sessionTypeId: session_type_id ? Number(session_type_id) : null,
      appointmentDate: appointment_date,
      startTime: start_time,
      notes,
      bookedByUserId: req.user.id
    });

    return res.status(201).json({
      message: 'Appointment slot booked successfully',
      ...result
    });
  } catch (err) {
    return res.status(err.statusCode || 500).json({ message: err.message, code: err.code });
  }
}

/**
 * POST /api/appointments/book-batch
 */
async function bookBatch(req, res) {
  try {
    const { package_id, patient_id, items, slots } = req.body;
    if (req.user.role === 'patient' && !package_id) {
      return res.status(403).json({
        message: 'Only Admin can assign a session plan. Please contact Admin to assign your sessions first.'
      });
    }
    const resolvedPatientId = await resolvePatientIdForActor(req, patient_id);
    const result = await appointmentService.bookAppointmentBatch({
      packageId: package_id ? Number(package_id) : null,
      patientId: resolvedPatientId,
      createdByUserId: req.user.id,
      items,
      slots
    });
    return res.status(201).json({
      message: `${result.appointments.length} appointment(s) confirmed successfully`,
      ...result
    });
  } catch (err) {
    return res.status(err.statusCode || 500).json({ message: err.message, code: err.code });
  }
}

/**
 * GET /api/appointments?patient_id=...
 */
async function listAppointments(req, res) {
  try {
    const clauses = [];
    const params = [];

    if (req.user.role === 'patient') {
      const patientId = await resolvePatientIdForActor(req);
      clauses.push('a.patient_id = ?');
      params.push(patientId);
    } else if (req.query.patient_id) {
      clauses.push('a.patient_id = ?');
      params.push(Number(req.query.patient_id));
    }

    if (req.query.date) {
      clauses.push('a.appointment_date = ?');
      params.push(req.query.date);
    }

    const whereSql = clauses.length ? `WHERE ${clauses.join(' AND ')}` : '';
    const [rows] = await pool.query(
      `SELECT
          a.*,
          du.name AS doctor_name,
          dp.specialization,
          pu.name AS patient_name,
          pp.patient_code,
          st.name AS session_type_name
       FROM appointments a
       JOIN doctor_profiles dp ON dp.id = a.doctor_id
       JOIN users du ON du.id = dp.user_id
       JOIN patient_profiles pp ON pp.id = a.patient_id
       JOIN users pu ON pu.id = pp.user_id
       JOIN session_types st ON st.id = a.session_type_id
       ${whereSql}
       ORDER BY a.appointment_date DESC, a.start_time ASC
       LIMIT 100`,
      params
    );
    return res.json({ appointments: rows });
  } catch (err) {
    return res.status(err.statusCode || 500).json({ message: err.message });
  }
}

/**
 * PATCH /api/appointments/:id/cancel
 */
async function cancelAppointment(req, res) {
  try {
    const result = await appointmentService.cancelAppointment({
      appointmentId: Number(req.params.id),
      actorUser: req.user
    });
    return res.json(result);
  } catch (err) {
    return res.status(err.statusCode || 500).json({ message: err.message });
  }
}

module.exports = {
  listSessionTypes,
  createSessionType,
  deleteSessionType,
  listActivePatients,
  listDoctorsBySpecialization,
  getPlanner,
  getSlots,
  listPackages,
  createPackage,
  bookSlot,
  bookBatch,
  listAppointments,
  cancelAppointment
};
