const pool = require('../config/database');
const {
  FIXED_CLASS_DURATION_MINUTES,
  normalizeTime,
  computeEndTime,
  expandDateRange,
  addDays,
  getStandardClinicSlots
} = require('../utils/timeUtils');

const ACTIVE_SESSION_STATUSES = ['scheduled'];

/**
 * Loads active assignment details including doctor and patient user IDs.
 */
async function getAssignmentDetails(conn, assignmentId) {
  const [rows] = await conn.query(
    `SELECT
        a.id,
        a.doctor_id,
        a.patient_id,
        a.therapy_id,
        a.start_date,
        a.end_date,
        a.status,
        dp.user_id AS doctor_user_id,
        du.name AS doctor_name,
        pp.user_id AS patient_user_id,
        pu.name AS patient_name,
        pp.patient_code,
        t.name AS therapy_name
     FROM doctor_patient_assignments a
     JOIN doctor_profiles dp ON dp.id = a.doctor_id
     JOIN users du ON du.id = dp.user_id
     JOIN patient_profiles pp ON pp.id = a.patient_id
     JOIN users pu ON pu.id = pp.user_id
     JOIN therapy_types t ON t.id = a.therapy_id
     WHERE a.id = ?
     LIMIT 1`,
    [assignmentId]
  );
  return rows[0] || null;
}

/**
 * Validates that neither the doctor nor the patient has an approved leave or
 * an overlapping scheduled session on `sessionDate` during [startTime, endTime).
 */
async function checkSlotConflicts(
  conn,
  {
    doctorId,
    patientId,
    doctorUserId,
    patientUserId,
    sessionDate,
    startTime,
    endTime,
    excludeSessionId = null
  }
) {
  // 1. Approved leave check for Doctor & Patient
  const [leaveConflicts] = await conn.query(
    `SELECT id, user_id, leave_type, from_date, to_date
     FROM leave_requests
     WHERE status = 'approved'
       AND user_id IN (?, ?)
       AND ? BETWEEN from_date AND to_date
     LIMIT 1`,
    [doctorUserId, patientUserId, sessionDate]
  );

  if (leaveConflicts.length) {
    const leave = leaveConflicts[0];
    const who = leave.leave_type === 'doctor' ? 'Doctor' : 'Patient';
    return {
      ok: false,
      code: 'APPROVED_LEAVE_CONFLICT',
      message: `${who} is on approved leave on ${sessionDate} (${leave.from_date} to ${leave.to_date}).`
    };
  }

  // 2. Doctor overlap check (locking matching active sessions inside transaction)
  const doctorParams = [doctorId, sessionDate, ...ACTIVE_SESSION_STATUSES, endTime, startTime];
  let doctorExcludeSql = '';
  if (excludeSessionId) {
    doctorExcludeSql = 'AND cs.id <> ?';
    doctorParams.push(excludeSessionId);
  }

  const [doctorOverlaps] = await conn.query(
    `SELECT cs.id, cs.start_time, cs.end_time, pu.name AS patient_name
     FROM class_sessions cs
     JOIN doctor_patient_assignments a ON a.id = cs.assignment_id
     JOIN patient_profiles pp ON pp.id = a.patient_id
     JOIN users pu ON pu.id = pp.user_id
     WHERE a.doctor_id = ?
       AND cs.session_date = ?
       AND cs.status IN (?)
       AND cs.start_time < ?
       AND cs.end_time > ?
       ${doctorExcludeSql}
     LIMIT 1
     FOR UPDATE`,
    doctorParams
  );

  if (doctorOverlaps.length) {
    const c = doctorOverlaps[0];
    return {
      ok: false,
      code: 'DOCTOR_OVERLAP',
      message: `Doctor already has a class with ${c.patient_name} on ${sessionDate} from ${c.start_time.slice(0, 5)} to ${c.end_time.slice(0, 5)}.`
    };
  }

  // 3. Patient overlap check
  const patientParams = [patientId, sessionDate, ...ACTIVE_SESSION_STATUSES, endTime, startTime];
  let patientExcludeSql = '';
  if (excludeSessionId) {
    patientExcludeSql = 'AND cs.id <> ?';
    patientParams.push(excludeSessionId);
  }

  const [patientOverlaps] = await conn.query(
    `SELECT cs.id, cs.start_time, cs.end_time, du.name AS doctor_name
     FROM class_sessions cs
     JOIN doctor_patient_assignments a ON a.id = cs.assignment_id
     JOIN doctor_profiles dp ON dp.id = a.doctor_id
     JOIN users du ON du.id = dp.user_id
     WHERE a.patient_id = ?
       AND cs.session_date = ?
       AND cs.status IN (?)
       AND cs.start_time < ?
       AND cs.end_time > ?
       ${patientExcludeSql}
     LIMIT 1
     FOR UPDATE`,
    patientParams
  );

  if (patientOverlaps.length) {
    const c = patientOverlaps[0];
    return {
      ok: false,
      code: 'PATIENT_OVERLAP',
      message: `Patient already has a class with ${c.doctor_name} on ${sessionDate} from ${c.start_time.slice(0, 5)} to ${c.end_time.slice(0, 5)}.`
    };
  }

  return { ok: true };
}

/**
 * Inserts a notification for a user inside a transaction or pool.
 */
async function createNotification(conn, userId, title, message) {
  await conn.query(
    'INSERT INTO notifications (user_id, title, message) VALUES (?, ?, ?)',
    [userId, title, message]
  );
}

/**
 * Creates a single 45-minute therapy session inside a DB transaction.
 */
async function createSingleSession({ assignmentId, sessionDate, startTime, notes = null }) {
  const normalizedStart = normalizeTime(startTime);
  const endTime = computeEndTime(normalizedStart, FIXED_CLASS_DURATION_MINUTES);

  const conn = await pool.getConnection();
  try {
    await conn.beginTransaction();

    const assignment = await getAssignmentDetails(conn, assignmentId);
    if (!assignment) {
      throw Object.assign(new Error('Doctor-Patient assignment not found'), { statusCode: 404 });
    }
    if (assignment.status !== 'active') {
      throw Object.assign(new Error('Assignment is not active'), { statusCode: 400 });
    }

    const conflict = await checkSlotConflicts(conn, {
      doctorId: assignment.doctor_id,
      patientId: assignment.patient_id,
      doctorUserId: assignment.doctor_user_id,
      patientUserId: assignment.patient_user_id,
      sessionDate,
      startTime: normalizedStart,
      endTime
    });

    if (!conflict.ok) {
      throw Object.assign(new Error(conflict.message), { statusCode: 409, code: conflict.code });
    }

    const [insertRes] = await conn.query(
      `INSERT INTO class_sessions (template_id, assignment_id, session_date, start_time, end_time, status, notes)
       VALUES (NULL, ?, ?, ?, ?, 'scheduled', ?)`,
      [assignmentId, sessionDate, normalizedStart, endTime, notes]
    );

    await createNotification(
      conn,
      assignment.patient_user_id,
      'New Therapy Class Scheduled',
      `${assignment.therapy_name} with ${assignment.doctor_name} on ${sessionDate} (${normalizedStart.slice(0, 5)} - ${endTime.slice(0, 5)}).`
    );
    await createNotification(
      conn,
      assignment.doctor_user_id,
      'New Therapy Class Scheduled',
      `${assignment.therapy_name} for ${assignment.patient_name} on ${sessionDate} (${normalizedStart.slice(0, 5)} - ${endTime.slice(0, 5)}).`
    );

    await conn.commit();

    const [created] = await pool.query('SELECT * FROM class_sessions WHERE id = ?', [insertRes.insertId]);
    return created[0];
  } catch (err) {
    await conn.rollback();
    throw err;
  } finally {
    conn.release();
  }
}

/**
 * Creates a Daily Recurring Schedule Template (effective_from .. effective_to)
 * and generates daily 45-minute class_sessions.
 * If any day has an approved leave, that date is skipped and reported.
 * If any day has a time overlap, the transaction fails unless skipConflicts=true.
 */
async function createDailySchedule({
  assignmentId,
  effectiveFrom,
  effectiveTo,
  startTime,
  notes = null,
  skipConflicts = false
}) {
  const normalizedStart = normalizeTime(startTime);
  const endTime = computeEndTime(normalizedStart, FIXED_CLASS_DURATION_MINUTES);
  const dates = expandDateRange(effectiveFrom, effectiveTo);

  if (dates.length > 90) {
    throw Object.assign(new Error('Daily schedule range cannot exceed 90 days per batch'), { statusCode: 400 });
  }

  const conn = await pool.getConnection();
  try {
    await conn.beginTransaction();

    const assignment = await getAssignmentDetails(conn, assignmentId);
    if (!assignment) {
      throw Object.assign(new Error('Doctor-Patient assignment not found'), { statusCode: 404 });
    }
    if (assignment.status !== 'active') {
      throw Object.assign(new Error('Assignment is not active'), { statusCode: 400 });
    }

    const [tplRes] = await conn.query(
      `INSERT INTO schedule_templates (assignment_id, effective_from, effective_to, start_time, end_time, frequency, status)
       VALUES (?, ?, ?, ?, ?, 'daily', 'active')`,
      [assignmentId, effectiveFrom, effectiveTo, normalizedStart, endTime]
    );
    const templateId = tplRes.insertId;

    const createdSessions = [];
    const skippedDates = [];

    for (const sessionDate of dates) {
      const conflict = await checkSlotConflicts(conn, {
        doctorId: assignment.doctor_id,
        patientId: assignment.patient_id,
        doctorUserId: assignment.doctor_user_id,
        patientUserId: assignment.patient_user_id,
        sessionDate,
        startTime: normalizedStart,
        endTime
      });

      if (!conflict.ok) {
        if (conflict.code === 'APPROVED_LEAVE_CONFLICT' || skipConflicts) {
          skippedDates.push({ date: sessionDate, reason: conflict.message });
          continue;
        }
        throw Object.assign(new Error(conflict.message), { statusCode: 409, code: conflict.code });
      }

      const [sessionRes] = await conn.query(
        `INSERT INTO class_sessions (template_id, assignment_id, session_date, start_time, end_time, status, notes)
         VALUES (?, ?, ?, ?, ?, 'scheduled', ?)`,
        [templateId, assignmentId, sessionDate, normalizedStart, endTime, notes]
      );
      createdSessions.push({
        id: sessionRes.insertId,
        session_date: sessionDate,
        start_time: normalizedStart,
        end_time: endTime
      });
    }

    if (createdSessions.length === 0) {
      throw Object.assign(
        new Error('No sessions could be scheduled in this date range due to conflicts or approved leaves.'),
        { statusCode: 409 }
      );
    }

    await createNotification(
      conn,
      assignment.patient_user_id,
      'Daily Therapy Schedule Created',
      `${createdSessions.length} daily ${assignment.therapy_name} classes scheduled with ${assignment.doctor_name} (${normalizedStart.slice(0, 5)} - ${endTime.slice(0, 5)}) from ${effectiveFrom} to ${effectiveTo}.`
    );
    await createNotification(
      conn,
      assignment.doctor_user_id,
      'Daily Therapy Schedule Assigned',
      `${createdSessions.length} daily ${assignment.therapy_name} classes assigned for ${assignment.patient_name} (${normalizedStart.slice(0, 5)} - ${endTime.slice(0, 5)}) from ${effectiveFrom} to ${effectiveTo}.`
    );

    await conn.commit();

    return {
      templateId,
      duration_minutes: FIXED_CLASS_DURATION_MINUTES,
      start_time: normalizedStart,
      end_time: endTime,
      created_count: createdSessions.length,
      skipped_dates: skippedDates
    };
  } catch (err) {
    await conn.rollback();
    throw err;
  } finally {
    conn.release();
  }
}

/**
 * Updates a class session (reschedule time/date or change status/notes).
 * Re-validates 45-min duration & overlaps when time/date or re-activation changes.
 */
async function updateSession(sessionId, { sessionDate, startTime, status, notes }) {
  const conn = await pool.getConnection();
  try {
    await conn.beginTransaction();

    const [existingRows] = await conn.query(
      `SELECT cs.*, a.doctor_id, a.patient_id, dp.user_id AS doctor_user_id, pp.user_id AS patient_user_id
       FROM class_sessions cs
       JOIN doctor_patient_assignments a ON a.id = cs.assignment_id
       JOIN doctor_profiles dp ON dp.id = a.doctor_id
       JOIN patient_profiles pp ON pp.id = a.patient_id
       WHERE cs.id = ?
       LIMIT 1
       FOR UPDATE`,
      [sessionId]
    );

    if (!existingRows.length) {
      throw Object.assign(new Error('Class session not found'), { statusCode: 404 });
    }

    const existing = existingRows[0];
    const nextDate = sessionDate || existing.session_date;
    const nextStart = startTime ? normalizeTime(startTime) : existing.start_time;
    const nextEnd = startTime
      ? computeEndTime(nextStart, FIXED_CLASS_DURATION_MINUTES)
      : existing.end_time;
    const nextStatus = status || existing.status;
    const nextNotes = notes !== undefined ? notes : existing.notes;

    if (nextStatus === 'scheduled') {
      const conflict = await checkSlotConflicts(conn, {
        doctorId: existing.doctor_id,
        patientId: existing.patient_id,
        doctorUserId: existing.doctor_user_id,
        patientUserId: existing.patient_user_id,
        sessionDate: nextDate,
        startTime: nextStart,
        endTime: nextEnd,
        excludeSessionId: sessionId
      });

      if (!conflict.ok) {
        throw Object.assign(new Error(conflict.message), { statusCode: 409, code: conflict.code });
      }
    }

    await conn.query(
      `UPDATE class_sessions
       SET session_date = ?, start_time = ?, end_time = ?, status = ?, notes = ?
       WHERE id = ?`,
      [nextDate, nextStart, nextEnd, nextStatus, nextNotes, sessionId]
    );

    await conn.commit();

    const [updated] = await pool.query('SELECT * FROM class_sessions WHERE id = ?', [sessionId]);
    return updated[0];
  } catch (err) {
    await conn.rollback();
    throw err;
  } finally {
    conn.release();
  }
}

/**
 * Patient Leave Policy = 'reschedule':
 * Finds all scheduled sessions for the patient during [fromDate, toDate],
 * marks them 'rescheduled', and automatically books each missed class into
 * the next available 45-minute open slot starting from toDate + 1.
 */
async function reschedulePatientSessionsForLeave(conn, { patientUserId, fromDate, toDate, adminRemark }) {
  const [missedSessions] = await conn.query(
    `SELECT
        cs.id,
        cs.template_id,
        cs.assignment_id,
        cs.session_date,
        cs.start_time,
        cs.end_time,
        a.doctor_id,
        a.patient_id,
        dp.user_id AS doctor_user_id,
        du.name AS doctor_name,
        pu.name AS patient_name,
        t.name AS therapy_name
     FROM class_sessions cs
     JOIN doctor_patient_assignments a ON a.id = cs.assignment_id
     JOIN doctor_profiles dp ON dp.id = a.doctor_id
     JOIN users du ON du.id = dp.user_id
     JOIN patient_profiles pp ON pp.id = a.patient_id
     JOIN users pu ON pu.id = pp.user_id
     JOIN therapy_types t ON t.id = a.therapy_id
     WHERE pp.user_id = ?
       AND cs.status = 'scheduled'
       AND cs.session_date BETWEEN ? AND ?
     ORDER BY cs.session_date ASC, cs.start_time ASC
     FOR UPDATE`,
    [patientUserId, fromDate, toDate]
  );

  const clinicSlots = getStandardClinicSlots();
  const rescheduledResults = [];

  for (const session of missedSessions) {
    // Mark original session as rescheduled
    const oldNote = adminRemark
      ? `Rescheduled due to approved patient leave (${adminRemark})`
      : 'Rescheduled due to approved patient leave';

    await conn.query(
      `UPDATE class_sessions SET status = 'rescheduled', notes = ? WHERE id = ?`,
      [oldNote, session.id]
    );

    // Search forward up to 60 days after leave ends, trying patient's preferred time first
    const candidateSlots = [
      { start_time: session.start_time, end_time: session.end_time },
      ...clinicSlots.filter((s) => s.start_time !== session.start_time)
    ];

    let bookedSlot = null;
    for (let dayOffset = 1; dayOffset <= 60 && !bookedSlot; dayOffset += 1) {
      const candidateDate = addDays(toDate, dayOffset);

      for (const slot of candidateSlots) {
        const conflict = await checkSlotConflicts(conn, {
          doctorId: session.doctor_id,
          patientId: session.patient_id,
          doctorUserId: session.doctor_user_id,
          patientUserId,
          sessionDate: candidateDate,
          startTime: slot.start_time,
          endTime: slot.end_time
        });

        if (conflict.ok) {
          const [ins] = await conn.query(
            `INSERT INTO class_sessions
               (template_id, assignment_id, session_date, start_time, end_time, status, notes)
             VALUES (?, ?, ?, ?, ?, 'scheduled', ?)`,
            [
              session.template_id,
              session.assignment_id,
              candidateDate,
              slot.start_time,
              slot.end_time,
              `Auto-rescheduled from ${session.session_date} (${session.start_time.slice(0, 5)})`
            ]
          );
          bookedSlot = {
            original_session_id: session.id,
            original_date: session.session_date,
            new_session_id: ins.insertId,
            new_date: candidateDate,
            start_time: slot.start_time,
            end_time: slot.end_time
          };
          break;
        }
      }
    }

    if (bookedSlot) {
      rescheduledResults.push(bookedSlot);
      await createNotification(
        conn,
        patientUserId,
        'Class Automatically Rescheduled',
        `Your ${session.therapy_name} class on ${session.session_date} was rescheduled to ${bookedSlot.new_date} (${bookedSlot.start_time.slice(0, 5)} - ${bookedSlot.end_time.slice(0, 5)}) with ${session.doctor_name}.`
      );
      await createNotification(
        conn,
        session.doctor_user_id,
        'Patient Class Rescheduled',
        `${session.patient_name}'s class from ${session.session_date} was auto-rescheduled to ${bookedSlot.new_date} (${bookedSlot.start_time.slice(0, 5)} - ${bookedSlot.end_time.slice(0, 5)}).`
      );
    } else {
      rescheduledResults.push({
        original_session_id: session.id,
        original_date: session.session_date,
        new_session_id: null,
        error: 'No free 45-minute slot found within next 60 days'
      });
    }
  }

  return rescheduledResults;
}

/**
 * Handles Doctor Leave approval by cancelling affected scheduled sessions in [fromDate, toDate]
 * and notifying affected patients.
 */
async function handleDoctorLeaveSessions(conn, { doctorUserId, fromDate, toDate, adminRemark }) {
  const [affected] = await conn.query(
    `SELECT
        cs.id,
        cs.session_date,
        cs.start_time,
        pp.user_id AS patient_user_id,
        du.name AS doctor_name,
        t.name AS therapy_name
     FROM class_sessions cs
     JOIN doctor_patient_assignments a ON a.id = cs.assignment_id
     JOIN doctor_profiles dp ON dp.id = a.doctor_id
     JOIN users du ON du.id = dp.user_id
     JOIN patient_profiles pp ON pp.id = a.patient_id
     JOIN therapy_types t ON t.id = a.therapy_id
     WHERE dp.user_id = ?
       AND cs.status = 'scheduled'
       AND cs.session_date BETWEEN ? AND ?
     FOR UPDATE`,
    [doctorUserId, fromDate, toDate]
  );

  for (const session of affected) {
    const note = adminRemark
      ? `Cancelled due to approved doctor leave (${adminRemark})`
      : 'Cancelled due to approved doctor leave';

    await conn.query(
      `UPDATE class_sessions SET status = 'cancelled', notes = ? WHERE id = ?`,
      [note, session.id]
    );

    await createNotification(
      conn,
      session.patient_user_id,
      'Class Cancelled - Doctor on Leave',
      `Your ${session.therapy_name} class with ${session.doctor_name} on ${session.session_date} (${session.start_time.slice(0, 5)}) was cancelled due to doctor leave. Admin will reschedule.`
    );
  }

  return affected.length;
}

module.exports = {
  checkSlotConflicts,
  createSingleSession,
  createDailySchedule,
  updateSession,
  reschedulePatientSessionsForLeave,
  handleDoctorLeaveSessions,
  createNotification
};
