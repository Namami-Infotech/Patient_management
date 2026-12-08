const pool = require('../config/database');
const {
  FIXED_CLASS_DURATION_MINUTES,
  normalizeTime,
  computeEndTime,
  timesOverlap,
  addDays,
  getStandardClinicSlots,
  getNowInClinicTz,
  isSlotInPast
} = require('../utils/timeUtils');
const { doctorHasAnySpecialization } = require('../utils/specializationUtils');

async function createNotification(conn, userId, title, message) {
  await conn.query('INSERT INTO notifications (user_id, title, message) VALUES (?, ?, ?)', [
    userId,
    title,
    message
  ]);
}

/**
 * Checks whether a doctor or patient has an approved leave or overlapping
 * scheduled appointment on `appointmentDate` during [startTime, endTime).
 */
async function checkAppointmentConflicts(
  conn,
  {
    doctorId,
    patientId,
    doctorUserId,
    patientUserId,
    appointmentDate,
    startTime,
    endTime,
    excludeAppointmentId = null
  }
) {
  // 1. Approved leave check
  const [leaveConflicts] = await conn.query(
    `SELECT id, user_id, leave_type, from_date, to_date
     FROM leave_requests
     WHERE status = 'approved'
       AND user_id IN (?, ?)
       AND ? BETWEEN from_date AND to_date
     LIMIT 1`,
    [doctorUserId, patientUserId, appointmentDate]
  );

  if (leaveConflicts.length) {
    const leave = leaveConflicts[0];
    const who = leave.leave_type === 'doctor' ? 'Doctor' : 'Patient';
    return {
      ok: false,
      code: 'APPROVED_LEAVE_CONFLICT',
      message: `${who} is on approved leave on ${appointmentDate} (${leave.from_date} to ${leave.to_date}).`
    };
  }

  // 2. Doctor overlap check (doctor must not have any other patient's class at this slot)
  const docParams = [doctorId, appointmentDate, endTime, startTime];
  let docExcludeSql = '';
  if (excludeAppointmentId) {
    docExcludeSql = 'AND a.id <> ?';
    docParams.push(excludeAppointmentId);
  }

  const [doctorOverlaps] = await conn.query(
    `SELECT a.id, a.start_time, a.end_time, pu.name AS patient_name
     FROM appointments a
     JOIN patient_profiles pp ON pp.id = a.patient_id
     JOIN users pu ON pu.id = pp.user_id
     WHERE a.doctor_id = ?
       AND a.appointment_date = ?
       AND a.status IN ('scheduled', 'completed')
       AND a.start_time < ?
       AND a.end_time > ?
       ${docExcludeSql}
     LIMIT 1
     FOR UPDATE`,
    docParams
  );

  if (doctorOverlaps.length) {
    const c = doctorOverlaps[0];
    return {
      ok: false,
      code: 'DOCTOR_OVERLAP',
      message: `Doctor already has another patient session on ${appointmentDate} (${c.start_time.slice(0, 5)}–${c.end_time.slice(0, 5)}).`
    };
  }

  // 3. Patient time-overlap check (multiple slots per day allowed as long as times do not overlap)
  const patParams = [patientId, appointmentDate, endTime, startTime];
  let patExcludeSql = '';
  if (excludeAppointmentId) {
    patExcludeSql = 'AND a.id <> ?';
    patParams.push(excludeAppointmentId);
  }

  const [patientOverlaps] = await conn.query(
    `SELECT a.id, a.start_time, a.end_time, du.name AS doctor_name, st.name AS session_type_name
     FROM appointments a
     JOIN doctor_profiles dp ON dp.id = a.doctor_id
     JOIN users du ON du.id = dp.user_id
     JOIN session_types st ON st.id = a.session_type_id
     WHERE a.patient_id = ?
       AND a.appointment_date = ?
       AND a.status IN ('scheduled', 'completed')
       AND a.start_time < ?
       AND a.end_time > ?
       ${patExcludeSql}
     LIMIT 1
     FOR UPDATE`,
    patParams
  );

  if (patientOverlaps.length) {
    const c = patientOverlaps[0];
    return {
      ok: false,
      code: 'PATIENT_OVERLAP',
      message: `Patient already has ${c.session_type_name} with ${c.doctor_name} on ${appointmentDate} (${c.start_time.slice(0, 5)}–${c.end_time.slice(0, 5)}).`
    };
  }

  return { ok: true };
}

/**
 * Returns all 45-min clinic slots for a given doctor, patient, and date,
 * flagging each slot as available, doctor_booked, patient_conflict, doctor_leave, or patient_leave.
 */
async function getDoctorSlotsForDate({ doctorId, patientId, date }) {
  const [[doctorRow]] = await pool.query(
    `SELECT dp.id, dp.user_id, u.name AS doctor_name
     FROM doctor_profiles dp
     JOIN users u ON u.id = dp.user_id
     WHERE dp.id = ? AND u.status = 'active'
     LIMIT 1`,
    [doctorId]
  );
  if (!doctorRow) {
    throw Object.assign(new Error('Doctor not found or inactive'), { statusCode: 404 });
  }

  let patientUserId = null;
  if (patientId) {
    const [[patRow]] = await pool.query(
      `SELECT pp.id, pp.user_id
       FROM patient_profiles pp
       JOIN users u ON u.id = pp.user_id
       WHERE pp.id = ? AND u.status = 'active'
       LIMIT 1`,
      [patientId]
    );
    if (!patRow) {
      throw Object.assign(new Error('Patient not found or inactive'), { statusCode: 404 });
    }
    patientUserId = patRow.user_id;
  }

  const leaveUserIds = patientUserId ? [doctorRow.user_id, patientUserId] : [doctorRow.user_id];
  const [leaves] = await pool.query(
    `SELECT user_id, leave_type
     FROM leave_requests
     WHERE status = 'approved'
       AND user_id IN (?)
       AND ? BETWEEN from_date AND to_date`,
    [leaveUserIds, date]
  );

  const doctorOnLeave = leaves.some((l) => l.user_id === doctorRow.user_id);
  const patientOnLeave = patientUserId ? leaves.some((l) => l.user_id === patientUserId) : false;

  const [doctorBooked] = await pool.query(
    `SELECT a.patient_id, a.status, a.start_time, a.end_time, st.name AS session_type_name
     FROM appointments a
     JOIN session_types st ON st.id = a.session_type_id
     WHERE a.doctor_id = ? AND a.appointment_date = ? AND a.status IN ('scheduled', 'completed', 'absent')
     ORDER BY FIELD(a.status, 'scheduled', 'completed', 'absent') ASC`,
    [doctorId, date]
  );

  let patientBooked = [];
  if (patientId) {
    const [pRows] = await pool.query(
      `SELECT a.start_time, a.end_time, a.status, st.name AS session_type_name, du.name AS doctor_name
       FROM appointments a
       JOIN session_types st ON st.id = a.session_type_id
       JOIN doctor_profiles dp ON dp.id = a.doctor_id
       JOIN users du ON du.id = dp.user_id
       WHERE a.patient_id = ? AND a.appointment_date = ? AND a.status IN ('scheduled', 'completed')`,
      [patientId, date]
    );
    patientBooked = pRows;
  }

  const now = getNowInClinicTz();
  const standardSlots = getStandardClinicSlots();
  const slots = standardSlots.map((slot) => {
    if (doctorOnLeave) {
      return { ...slot, availability: 'doctor_leave', reason: 'Doctor on approved leave' };
    }
    if (patientOnLeave) {
      return { ...slot, availability: 'patient_leave', reason: 'Patient on approved leave' };
    }
    const docHits = doctorBooked.filter((b) => timesOverlap(slot.start_time, slot.end_time, b.start_time, b.end_time));
    const docHit =
      docHits.find((b) => b.status === 'scheduled' || b.status === 'completed') ||
      docHits.find((b) => patientId && Number(b.patient_id) === Number(patientId) && b.status === 'absent');
    if (docHit) {
      const ownSlot = patientId && Number(docHit.patient_id) === Number(patientId);
      if (ownSlot && docHit.status === 'completed') {
        return { ...slot, availability: 'completed', reason: `Visited (${docHit.session_type_name})` };
      }
      if (ownSlot && docHit.status === 'absent') {
        return { ...slot, availability: 'absent', reason: `Absent (${docHit.session_type_name})` };
      }
      return { ...slot, availability: 'doctor_booked', reason: 'Doctor already booked' };
    }
    const patHit = patientBooked.find((b) => timesOverlap(slot.start_time, slot.end_time, b.start_time, b.end_time));
    if (patHit) {
      return {
        ...slot,
        availability: 'patient_conflict',
        reason: `Patient already booked (${patHit.session_type_name} with ${patHit.doctor_name})`
      };
    }
    if (isSlotInPast(date, slot.start_time, now)) {
      return { ...slot, availability: 'past', reason: 'Time slot has already passed' };
    }
    return { ...slot, availability: 'available', reason: null };
  });

  const freeSlotsCount = slots.filter((s) => s.availability === 'available').length;
  return {
    date,
    doctor_id: Number(doctorId),
    doctor_name: doctorRow.doctor_name,
    total_slots: slots.length,
    free_slots_count: freeSlotsCount,
    booked_slots_count: slots.length - freeSlotsCount,
    slots
  };
}

/**
 * Matches active doctors directly from doctor_profiles.specialization.
 */
async function getDoctorsBySessionType(sessionTypeIds = []) {
  const [docs] = await pool.query(
    `SELECT dp.id AS doctor_id, dp.user_id, u.name, u.email, u.phone, dp.specialization, dp.qualification, dp.experience_years
     FROM doctor_profiles dp
     JOIN users u ON u.id = dp.user_id
     WHERE u.status = 'active'
     ORDER BY u.name ASC`
  );

  const ids = sessionTypeIds.map(Number).filter(Boolean);
  if (!ids.length) return docs;

  const [typeRows] = await pool.query('SELECT id, name FROM session_types WHERE id IN (?)', [ids]);
  const typeNames = typeRows.map((t) => t.name);

  return docs.filter((doc) => doctorHasAnySpecialization(doc.specialization, typeNames));
}

/**
 * Returns the Time x Doctors calendar matrix for selected session type(s), patient, and date.
 */
async function getPlannerCalendar({ sessionTypeId, sessionTypeIds = [], showAll = false, patientId, date }) {
  const filterIds = showAll
    ? []
    : sessionTypeIds.length
      ? sessionTypeIds
      : sessionTypeId
        ? [sessionTypeId]
        : [];
  const doctors = await getDoctorsBySessionType(filterIds);

  let patientUserId = null;
  if (patientId) {
    const [[patRow]] = await pool.query(
      `SELECT pp.id, pp.user_id
       FROM patient_profiles pp
       JOIN users u ON u.id = pp.user_id
       WHERE pp.id = ? AND u.status = 'active'
       LIMIT 1`,
      [patientId]
    );
    if (!patRow) {
      throw Object.assign(new Error('Patient not found or inactive'), { statusCode: 404 });
    }
    patientUserId = patRow.user_id;
  }

  const doctorIds = doctors.map((d) => d.doctor_id);
  const doctorUserIds = doctors.map((d) => d.user_id);

  let doctorAppointments = [];
  if (doctorIds.length) {
    const [dAppts] = await pool.query(
      `SELECT a.doctor_id, a.patient_id, a.start_time, a.end_time, a.status, st.name AS session_type_name, pu.name AS patient_name
       FROM appointments a
       JOIN session_types st ON st.id = a.session_type_id
       JOIN patient_profiles pp ON pp.id = a.patient_id
       JOIN users pu ON pu.id = pp.user_id
       WHERE a.doctor_id IN (?) AND a.appointment_date = ? AND a.status IN ('scheduled', 'completed', 'absent')
       ORDER BY FIELD(a.status, 'scheduled', 'completed', 'absent') ASC`,
      [doctorIds, date]
    );
    doctorAppointments = dAppts;
  }

  let patientAppointments = [];
  if (patientId) {
    const [pAppts] = await pool.query(
      `SELECT a.doctor_id, a.start_time, a.end_time, a.status, st.name AS session_type_name, du.name AS doctor_name
       FROM appointments a
       JOIN session_types st ON st.id = a.session_type_id
       JOIN doctor_profiles dp ON dp.id = a.doctor_id
       JOIN users du ON du.id = dp.user_id
       WHERE a.patient_id = ? AND a.appointment_date = ? AND a.status IN ('scheduled', 'completed')`,
      [patientId, date]
    );
    patientAppointments = pAppts;
  }

  const leaveUserIds = [...new Set([...doctorUserIds, ...(patientUserId ? [patientUserId] : [])])];
  let approvedLeaves = [];
  if (leaveUserIds.length) {
    const [lRows] = await pool.query(
      `SELECT user_id, leave_type
       FROM leave_requests
       WHERE status = 'approved' AND user_id IN (?) AND ? BETWEEN from_date AND to_date`,
      [leaveUserIds, date]
    );
    approvedLeaves = lRows;
  }

  const patientOnLeave = patientUserId ? approvedLeaves.some((l) => l.user_id === patientUserId) : false;
  const now = getNowInClinicTz();
  const standardSlots = getStandardClinicSlots();

  let bookedCount = 0;
  let availableCount = 0;

  const rows = standardSlots.map((slot) => {
    const patHit = patientAppointments.find((b) =>
      timesOverlap(slot.start_time, slot.end_time, b.start_time, b.end_time)
    );

    const cells = {};
    for (const doc of doctors) {
      const docOnLeave = approvedLeaves.some((l) => l.user_id === doc.user_id);
      const docHits = doctorAppointments.filter(
        (b) => b.doctor_id === doc.doctor_id && timesOverlap(slot.start_time, slot.end_time, b.start_time, b.end_time)
      );
      const docHit =
        docHits.find((b) => b.status === 'scheduled' || b.status === 'completed') ||
        docHits.find((b) => patientId && Number(b.patient_id) === Number(patientId) && b.status === 'absent');

      if (docOnLeave || patientOnLeave) {
        cells[doc.doctor_id] = {
          doctor_id: doc.doctor_id,
          availability: 'leave',
          label: 'On Leave',
          reason: docOnLeave ? 'Doctor is on approved leave' : 'Patient is on approved leave'
        };
      } else if (docHit) {
        const bookedWithThisPatient = patientId && Number(docHit.patient_id) === Number(patientId);
        if (docHit.status === 'completed') {
          bookedCount += 1;
          cells[doc.doctor_id] = {
            doctor_id: doc.doctor_id,
            availability: bookedWithThisPatient ? 'completed' : 'booked',
            label: bookedWithThisPatient ? 'Visited' : 'Doctor Busy',
            reason: bookedWithThisPatient
              ? `Visited (${docHit.session_type_name})`
              : `Doctor busy (${docHit.session_type_name})`
          };
        } else if (docHit.status === 'absent' && bookedWithThisPatient) {
          cells[doc.doctor_id] = {
            doctor_id: doc.doctor_id,
            availability: 'absent',
            label: 'Absent',
            reason: `Absent (${docHit.session_type_name})`
          };
        } else {
          bookedCount += 1;
          cells[doc.doctor_id] = {
            doctor_id: doc.doctor_id,
            availability: bookedWithThisPatient ? 'conflict' : 'booked',
            label: bookedWithThisPatient ? 'Confirmed' : 'Doctor Busy',
            reason: bookedWithThisPatient
              ? `Confirmed (${docHit.session_type_name})`
              : `Doctor busy (${docHit.session_type_name})`
          };
        }
      } else if (patHit) {
        cells[doc.doctor_id] = {
          doctor_id: doc.doctor_id,
          availability: 'conflict',
          label: 'Patient Busy',
          reason: `Patient has ${patHit.session_type_name} with ${patHit.doctor_name}`
        };
      } else if (isSlotInPast(date, slot.start_time, now)) {
        cells[doc.doctor_id] = {
          doctor_id: doc.doctor_id,
          availability: 'past',
          label: 'Passed',
          reason: 'This time slot has already passed'
        };
      } else {
        availableCount += 1;
        cells[doc.doctor_id] = {
          doctor_id: doc.doctor_id,
          availability: 'available',
          label: 'Available',
          reason: null
        };
      }
    }

    return {
      start_time: slot.start_time,
      end_time: slot.end_time,
      cells
    };
  });

  return {
    date,
    patient_appointments_count: patientAppointments.length,
    doctors: doctors.map(({ user_id, ...rest }) => rest),
    summary: {
      doctors_count: doctors.length,
      booked_count: bookedCount,
      available_count: availableCount
    },
    rows
  };
}

/**
 * Ensures a patient does not already have an unfinished active session plan
 * (remaining_sessions > 0) before assigning a new fixed plan.
 */
async function assertNoActivePlanForPatient(conn, patientId) {
  const [activeRows] = await conn.query(
    `SELECT ap.id, COALESCE(SUM(api.remaining_sessions), 0) AS total_left
     FROM appointment_packages ap
     LEFT JOIN appointment_package_items api ON api.package_id = ap.id
     WHERE ap.patient_id = ? AND ap.status = 'active'
     GROUP BY ap.id
     HAVING total_left > 0
     LIMIT 1
     FOR UPDATE`,
    [patientId]
  );

  if (activeRows.length) {
    const left = Number(activeRows[0].total_left);
    throw Object.assign(
      new Error(
        `This patient already has an active session plan with ${left} remaining session(s). Finish all assigned sessions before assigning a new plan.`
      ),
      { statusCode: 400 }
    );
  }
}

/**
 * Creates a multi-session booking package for a patient (Admin only).
 */
async function createAppointmentPackage({ patientId, createdByUserId, items }) {
  if (!Array.isArray(items) || items.length === 0) {
    throw Object.assign(new Error('Select at least one session type with session count'), { statusCode: 400 });
  }

  const conn = await pool.getConnection();
  try {
    await conn.beginTransaction();

    const [[pat]] = await conn.query('SELECT id FROM patient_profiles WHERE id = ? LIMIT 1', [patientId]);
    if (!pat) {
      throw Object.assign(new Error('Patient not found'), { statusCode: 404 });
    }

    await assertNoActivePlanForPatient(conn, patientId);

    const [pkgRes] = await conn.query(
      `INSERT INTO appointment_packages (patient_id, created_by_user_id, status)
       VALUES (?, ?, 'active')`,
      [patientId, createdByUserId]
    );
    const packageId = pkgRes.insertId;

    for (const rawItem of items) {
      const sessionTypeId = Number(rawItem.session_type_id);
      const count = Number(rawItem.total_sessions);
      if (!sessionTypeId || !Number.isInteger(count) || count < 1 || count > 60) {
        throw Object.assign(new Error('Each selected session type must have 1 to 60 sessions'), { statusCode: 400 });
      }
      await conn.query(
        `INSERT INTO appointment_package_items (package_id, session_type_id, total_sessions, remaining_sessions)
         VALUES (?, ?, ?, ?)`,
        [packageId, sessionTypeId, count, count]
      );
    }

    await conn.commit();
    return await getPackageById(packageId);
  } catch (err) {
    await conn.rollback();
    throw err;
  } finally {
    conn.release();
  }
}

async function getPackageById(packageId) {
  const [[pkg]] = await pool.query(
    `SELECT ap.*, pu.name AS patient_name, pp.patient_code
     FROM appointment_packages ap
     JOIN patient_profiles pp ON pp.id = ap.patient_id
     JOIN users pu ON pu.id = pp.user_id
     WHERE ap.id = ?
     LIMIT 1`,
    [packageId]
  );
  if (!pkg) return null;

  const [items] = await pool.query(
    `SELECT api.*,
            st.name AS session_type_name,
            st.duration_minutes,
            COALESCE((SELECT COUNT(*) FROM appointments a WHERE a.package_item_id = api.id AND a.status = 'completed'), 0) AS taken_sessions,
            COALESCE((SELECT COUNT(*) FROM appointments a WHERE a.package_item_id = api.id AND a.status = 'scheduled'), 0) AS scheduled_sessions
     FROM appointment_package_items api
     JOIN session_types st ON st.id = api.session_type_id
     WHERE api.package_id = ?
     ORDER BY api.id ASC`,
    [packageId]
  );

  return { ...pkg, items };
}

/**
 * Returns recent packages (up to 10) for a patient with taken/scheduled counts per item.
 */
async function getPackagesForPatient(patientId) {
  const [packages] = await pool.query(
    `SELECT ap.*, pu.name AS patient_name, pp.patient_code
     FROM appointment_packages ap
     JOIN patient_profiles pp ON pp.id = ap.patient_id
     JOIN users pu ON pu.id = pp.user_id
     WHERE ap.patient_id = ?
     ORDER BY ap.id DESC
     LIMIT 10`,
    [patientId]
  );
  if (!packages.length) return [];

  const packageIds = packages.map((p) => p.id);
  const [items] = await pool.query(
    `SELECT api.*,
            st.name AS session_type_name,
            st.duration_minutes,
            COALESCE((SELECT COUNT(*) FROM appointments a WHERE a.package_item_id = api.id AND a.status = 'completed'), 0) AS taken_sessions,
            COALESCE((SELECT COUNT(*) FROM appointments a WHERE a.package_item_id = api.id AND a.status = 'scheduled'), 0) AS scheduled_sessions
     FROM appointment_package_items api
     JOIN session_types st ON st.id = api.session_type_id
     WHERE api.package_id IN (?)
     ORDER BY api.id ASC`,
    [packageIds]
  );

  return packages.map((p) => ({
    ...p,
    items: items.filter((i) => i.package_id === p.id)
  }));
}

/**
 * Computes per-patient session quota, taken (completed), scheduled, and remaining summary.
 */
async function getPatientSessionSummaryMap(patientIds = []) {
  const ids = patientIds.map(Number).filter(Boolean);
  const map = new Map();
  if (!ids.length) return map;

  const [packages] = await pool.query(
    `SELECT ap.id, ap.patient_id, ap.status, ap.created_at
     FROM appointment_packages ap
     WHERE ap.patient_id IN (?)
     ORDER BY ap.id DESC`,
    [ids]
  );

  const pkgIds = packages.map((p) => p.id);
  let items = [];
  if (pkgIds.length) {
    const [itemRows] = await pool.query(
      `SELECT api.*,
              st.name AS session_type_name,
              st.duration_minutes,
              COALESCE((SELECT COUNT(*) FROM appointments a WHERE a.package_item_id = api.id AND a.status = 'completed'), 0) AS taken_sessions,
              COALESCE((SELECT COUNT(*) FROM appointments a WHERE a.package_item_id = api.id AND a.status = 'scheduled'), 0) AS scheduled_sessions
       FROM appointment_package_items api
       JOIN session_types st ON st.id = api.session_type_id
       WHERE api.package_id IN (?)
       ORDER BY api.id ASC`,
      [pkgIds]
    );
    items = itemRows;
  }

  const [allTimeRows] = await pool.query(
    `SELECT patient_id,
            COALESCE(SUM(status = 'completed'), 0) AS all_time_taken,
            COALESCE(SUM(status = 'scheduled'), 0) AS all_time_scheduled
     FROM appointments
     WHERE patient_id IN (?)
     GROUP BY patient_id`,
    [ids]
  );
  const allTimeByPatient = new Map(allTimeRows.map((r) => [Number(r.patient_id), r]));

  for (const pid of ids) {
    const patPkgs = packages
      .filter((p) => Number(p.patient_id) === pid)
      .map((p) => ({
        ...p,
        items: items.filter((i) => Number(i.package_id) === Number(p.id))
      }));

    const activePkg =
      patPkgs.find(
        (p) =>
          p.status === 'active' &&
          p.items.reduce((sum, i) => sum + Number(i.remaining_sessions || 0), 0) > 0
      ) || null;

    const currentPkg = activePkg || patPkgs[0] || null;
    const planItems = currentPkg?.items || [];
    const totalAssigned = planItems.reduce((sum, i) => sum + Number(i.total_sessions || 0), 0);
    const totalRemaining = planItems.reduce((sum, i) => sum + Number(i.remaining_sessions || 0), 0);
    const totalTaken = planItems.reduce((sum, i) => sum + Number(i.taken_sessions || 0), 0);
    const totalScheduled = planItems.reduce((sum, i) => sum + Number(i.scheduled_sessions || 0), 0);
    const totals = allTimeByPatient.get(pid);

    map.set(pid, {
      has_active_plan: Boolean(activePkg),
      can_assign_new: !activePkg,
      active_package: activePkg,
      latest_package: currentPkg,
      total_assigned: totalAssigned,
      total_remaining: totalRemaining,
      total_booked: totalAssigned - totalRemaining,
      total_taken: totalTaken,
      total_scheduled: totalScheduled,
      all_time_taken: Number(totals?.all_time_taken || 0),
      all_time_scheduled: Number(totals?.all_time_scheduled || 0),
      items: planItems
    });
  }

  return map;
}

/**
 * Core transactional helper that verifies package quota, specialization match,
 * doctor/patient non-overlap, approved leave, inserts the scheduled appointment,
 * and decrements remaining_sessions inside an active transaction `conn`.
 */
async function bookSlotWithinTx(
  conn,
  {
    packageItemId,
    doctorId,
    patientId,
    sessionTypeId,
    appointmentDate,
    startTime,
    notes = null,
    bookedByUserId
  }
) {
  const normalizedStart = normalizeTime(startTime);
  const endTime = computeEndTime(normalizedStart, FIXED_CLASS_DURATION_MINUTES);

  if (isSlotInPast(appointmentDate, normalizedStart)) {
    throw Object.assign(
      new Error('Cannot book a past date or time slot. Please choose an upcoming time slot.'),
      { statusCode: 400 }
    );
  }

  let resolvedSessionTypeId = Number(sessionTypeId);
  let resolvedPatientId = Number(patientId);
  let targetPackageItemId = packageItemId ? Number(packageItemId) : null;
  let lockedItem = null;

  if (!targetPackageItemId && resolvedPatientId && resolvedSessionTypeId) {
    const [[matchingItem]] = await conn.query(
      `SELECT api.id
       FROM appointment_package_items api
       JOIN appointment_packages ap ON ap.id = api.package_id
       WHERE ap.patient_id = ?
         AND ap.status = 'active'
         AND api.session_type_id = ?
         AND api.remaining_sessions > 0
       ORDER BY api.id ASC
       LIMIT 1
       FOR UPDATE`,
      [resolvedPatientId, resolvedSessionTypeId]
    );
    if (!matchingItem) {
      throw Object.assign(
        new Error('No remaining sessions of this type in the assigned plan. Admin must assign sessions first.'),
        { statusCode: 400 }
      );
    }
    targetPackageItemId = matchingItem.id;
  }

  if (targetPackageItemId) {
    const [[itemRow]] = await conn.query(
      `SELECT api.*, ap.patient_id, ap.status AS package_status, st.name AS session_type_name
       FROM appointment_package_items api
       JOIN appointment_packages ap ON ap.id = api.package_id
       JOIN session_types st ON st.id = api.session_type_id
       WHERE api.id = ?
       LIMIT 1
       FOR UPDATE`,
      [targetPackageItemId]
    );
    if (!itemRow) {
      throw Object.assign(new Error('Booking package item not found'), { statusCode: 404 });
    }
    if (itemRow.package_status !== 'active') {
      throw Object.assign(new Error('Booking package is not active'), { statusCode: 400 });
    }
    if (itemRow.remaining_sessions <= 0) {
      throw Object.assign(
        new Error(`All ${itemRow.total_sessions} ${itemRow.session_type_name} sessions in this plan are already booked.`),
        { statusCode: 400 }
      );
    }
    if (resolvedPatientId && resolvedPatientId !== Number(itemRow.patient_id)) {
      throw Object.assign(new Error('Package does not belong to the selected patient'), { statusCode: 403 });
    }
    resolvedPatientId = Number(itemRow.patient_id);
    resolvedSessionTypeId = Number(itemRow.session_type_id);
    lockedItem = itemRow;
  } else {
    throw Object.assign(
      new Error('An assigned session plan item is required before booking a slot.'),
      { statusCode: 400 }
    );
  }

  const [[doc]] = await conn.query(
    `SELECT dp.id, dp.user_id, dp.specialization, u.name AS doctor_name, u.status
     FROM doctor_profiles dp
     JOIN users u ON u.id = dp.user_id
     WHERE dp.id = ?
     LIMIT 1`,
    [doctorId]
  );
  if (!doc || doc.status !== 'active') {
    throw Object.assign(new Error('Selected doctor not found or inactive'), { statusCode: 404 });
  }

  const [[pat]] = await conn.query(
    `SELECT pp.id, pp.user_id, pp.patient_code, u.name AS patient_name, u.status
     FROM patient_profiles pp
     JOIN users u ON u.id = pp.user_id
     WHERE pp.id = ?
     LIMIT 1`,
    [resolvedPatientId]
  );
  if (!pat || pat.status !== 'active') {
    throw Object.assign(new Error('Selected patient not found or inactive'), { statusCode: 404 });
  }

  const [[stype]] = await conn.query('SELECT id, name FROM session_types WHERE id = ? LIMIT 1', [
    resolvedSessionTypeId
  ]);
  if (!stype) {
    throw Object.assign(new Error('Session type not found'), { statusCode: 404 });
  }

  if (!doctorHasAnySpecialization(doc.specialization, [stype.name])) {
    throw Object.assign(
      new Error(
        `${doc.doctor_name} (${doc.specialization || 'No specialization'}) does not specialize in ${stype.name}. Please choose a ${stype.name} specialist.`
      ),
      { statusCode: 400 }
    );
  }

  const conflict = await checkAppointmentConflicts(conn, {
    doctorId: doc.id,
    patientId: pat.id,
    doctorUserId: doc.user_id,
    patientUserId: pat.user_id,
    appointmentDate,
    startTime: normalizedStart,
    endTime
  });
  if (!conflict.ok) {
    throw Object.assign(new Error(conflict.message), { statusCode: 409, code: conflict.code });
  }

  const [insRes] = await conn.query(
    `INSERT INTO appointments
       (package_item_id, doctor_id, patient_id, session_type_id, appointment_date, start_time, end_time, status, notes, booked_by_user_id)
     VALUES (?, ?, ?, ?, ?, ?, ?, 'scheduled', ?, ?)`,
    [
      targetPackageItemId || null,
      doc.id,
      pat.id,
      stype.id,
      appointmentDate,
      normalizedStart,
      endTime,
      notes || null,
      bookedByUserId
    ]
  );

  let updatedRemaining = null;
  if (lockedItem) {
    updatedRemaining = lockedItem.remaining_sessions - 1;
    await conn.query('UPDATE appointment_package_items SET remaining_sessions = ? WHERE id = ?', [
      updatedRemaining,
      lockedItem.id
    ]);

    const [[remainingSum]] = await conn.query(
      'SELECT COALESCE(SUM(remaining_sessions), 0) AS total_left FROM appointment_package_items WHERE package_id = ?',
      [lockedItem.package_id]
    );
    if (Number(remainingSum.total_left) === 0) {
      await conn.query("UPDATE appointment_packages SET status = 'completed' WHERE id = ?", [lockedItem.package_id]);
    }
  }

  await createNotification(
    conn,
    pat.user_id,
    'Appointment Booked',
    `${stype.name} session with ${doc.doctor_name} booked on ${appointmentDate} (${normalizedStart.slice(0, 5)} - ${endTime.slice(0, 5)}).`
  );
  await createNotification(
    conn,
    doc.user_id,
    'New Patient Appointment',
    `${pat.patient_name} (${pat.patient_code}) booked ${stype.name} on ${appointmentDate} (${normalizedStart.slice(0, 5)} - ${endTime.slice(0, 5)}).`
  );

  return {
    appointmentId: insRes.insertId,
    remaining_sessions: updatedRemaining
  };
}

/**
 * Books a single 45-minute appointment slot inside a DB transaction.
 */
async function bookAppointmentSlot(payload) {
  const conn = await pool.getConnection();
  try {
    await conn.beginTransaction();
    const res = await bookSlotWithinTx(conn, payload);
    await conn.commit();

    const [[booked]] = await pool.query(
      `SELECT a.*, du.name AS doctor_name, dp.specialization, pu.name AS patient_name, pp.patient_code, st.name AS session_type_name
       FROM appointments a
       JOIN doctor_profiles dp ON dp.id = a.doctor_id
       JOIN users du ON du.id = dp.user_id
       JOIN patient_profiles pp ON pp.id = a.patient_id
       JOIN users pu ON pu.id = pp.user_id
       JOIN session_types st ON st.id = a.session_type_id
       WHERE a.id = ?`,
      [res.appointmentId]
    );

    return {
      appointment: booked,
      remaining_sessions: res.remaining_sessions
    };
  } catch (err) {
    await conn.rollback();
    throw err;
  } finally {
    conn.release();
  }
}

/**
 * Atomically creates (or reuses) a booking package and confirms all staged slots
 * inside one transaction when the user clicks Confirm in Step 4.
 */
async function bookAppointmentBatch({ packageId = null, patientId, createdByUserId, items = [], slots = [] }) {
  if (!Array.isArray(slots) || slots.length === 0) {
    throw Object.assign(new Error('Select at least one slot before confirming.'), { statusCode: 400 });
  }

  const conn = await pool.getConnection();
  try {
    await conn.beginTransaction();

    const [[pat]] = await conn.query(
      `SELECT pp.id FROM patient_profiles pp JOIN users u ON u.id = pp.user_id WHERE pp.id = ? AND u.status = 'active' LIMIT 1`,
      [patientId]
    );
    if (!pat) {
      throw Object.assign(new Error('Patient not found or inactive'), { statusCode: 404 });
    }

    let resolvedPackageId = packageId ? Number(packageId) : null;
    const itemByTypeId = new Map();

    if (resolvedPackageId) {
      const [[existingPkg]] = await conn.query(
        'SELECT id, patient_id FROM appointment_packages WHERE id = ? LIMIT 1 FOR UPDATE',
        [resolvedPackageId]
      );
      if (!existingPkg || Number(existingPkg.patient_id) !== Number(patientId)) {
        throw Object.assign(new Error('Booking package not found for patient'), { statusCode: 404 });
      }
      const [existingItems] = await conn.query(
        'SELECT id, session_type_id FROM appointment_package_items WHERE package_id = ?',
        [resolvedPackageId]
      );
      for (const row of existingItems) {
        itemByTypeId.set(Number(row.session_type_id), row.id);
      }
    } else {
      if (!Array.isArray(items) || !items.length) {
        throw Object.assign(new Error('Select at least one session type with session count'), { statusCode: 400 });
      }
      await assertNoActivePlanForPatient(conn, patientId);
      const [pkgRes] = await conn.query(
        `INSERT INTO appointment_packages (patient_id, created_by_user_id, status)
         VALUES (?, ?, 'active')`,
        [patientId, createdByUserId]
      );
      resolvedPackageId = pkgRes.insertId;

      for (const rawItem of items) {
        const sessionTypeId = Number(rawItem.session_type_id);
        const count = Number(rawItem.total_sessions);
        if (!sessionTypeId || !Number.isInteger(count) || count < 1 || count > 60) {
          throw Object.assign(new Error('Each selected session type must have 1 to 60 sessions'), { statusCode: 400 });
        }
        const [itemIns] = await conn.query(
          `INSERT INTO appointment_package_items (package_id, session_type_id, total_sessions, remaining_sessions)
           VALUES (?, ?, ?, ?)`,
          [resolvedPackageId, sessionTypeId, count, count]
        );
        itemByTypeId.set(sessionTypeId, itemIns.insertId);
      }
    }

    const insertedIds = [];
    for (const s of slots) {
      const sessionTypeId = Number(s.session_type_id);
      const packageItemId = s.package_item_id ? Number(s.package_item_id) : itemByTypeId.get(sessionTypeId);
      if (!packageItemId) {
        throw Object.assign(new Error('Selected slot does not match any session type in this booking plan.'), {
          statusCode: 400
        });
      }
      const bookedRes = await bookSlotWithinTx(conn, {
        packageItemId,
        doctorId: Number(s.doctor_id),
        patientId,
        sessionTypeId,
        appointmentDate: s.appointment_date,
        startTime: s.start_time,
        notes: s.notes || null,
        bookedByUserId: createdByUserId
      });
      insertedIds.push(bookedRes.appointmentId);
    }

    await conn.commit();

    const pkg = await getPackageById(resolvedPackageId);
    const [bookedRows] = await pool.query(
      `SELECT a.*, du.name AS doctor_name, dp.specialization, pu.name AS patient_name, pp.patient_code, st.name AS session_type_name
       FROM appointments a
       JOIN doctor_profiles dp ON dp.id = a.doctor_id
       JOIN users du ON du.id = dp.user_id
       JOIN patient_profiles pp ON pp.id = a.patient_id
       JOIN users pu ON pu.id = pp.user_id
       JOIN session_types st ON st.id = a.session_type_id
       WHERE a.id IN (?)
       ORDER BY a.appointment_date ASC, a.start_time ASC`,
      [insertedIds]
    );

    return {
      package: pkg,
      appointments: bookedRows
    };
  } catch (err) {
    await conn.rollback();
    throw err;
  } finally {
    conn.release();
  }
}

/**
 * Cancels an appointment and restores 1 remaining_session if it came from an active package.
 */
async function cancelAppointment({ appointmentId, actorUser }) {
  const conn = await pool.getConnection();
  try {
    await conn.beginTransaction();

    const [[appt]] = await conn.query(
      `SELECT a.*, pp.user_id AS patient_user_id, dp.user_id AS doctor_user_id
       FROM appointments a
       JOIN patient_profiles pp ON pp.id = a.patient_id
       JOIN doctor_profiles dp ON dp.id = a.doctor_id
       WHERE a.id = ?
       LIMIT 1
       FOR UPDATE`,
      [appointmentId]
    );

    if (!appt) {
      throw Object.assign(new Error('Appointment not found'), { statusCode: 404 });
    }
    if (actorUser.role === 'patient' && appt.patient_user_id !== actorUser.id) {
      throw Object.assign(new Error('You can only cancel your own appointments'), { statusCode: 403 });
    }
    if (appt.status !== 'scheduled') {
      throw Object.assign(new Error(`Cannot cancel appointment in ${appt.status} state`), { statusCode: 400 });
    }

    await conn.query("UPDATE appointments SET status = 'cancelled' WHERE id = ?", [appointmentId]);

    if (appt.package_item_id) {
      const [[item]] = await conn.query('SELECT * FROM appointment_package_items WHERE id = ? FOR UPDATE', [
        appt.package_item_id
      ]);
      if (item && item.remaining_sessions < item.total_sessions) {
        await conn.query('UPDATE appointment_package_items SET remaining_sessions = remaining_sessions + 1 WHERE id = ?', [
          item.id
        ]);
        await conn.query("UPDATE appointment_packages SET status = 'active' WHERE id = ?", [item.package_id]);
      }
    }

    await conn.commit();
    return { message: 'Appointment cancelled' };
  } catch (err) {
    await conn.rollback();
    throw err;
  } finally {
    conn.release();
  }
}

/**
 * Reschedules a patient's scheduled appointments during approved leave into open 45-min slots.
 */
async function reschedulePatientAppointmentsForLeave(conn, { patientUserId, fromDate, toDate, adminRemark }) {
  const [missed] = await conn.query(
    `SELECT
        a.*,
        dp.user_id AS doctor_user_id,
        du.name AS doctor_name,
        pu.name AS patient_name,
        st.name AS session_type_name
     FROM appointments a
     JOIN doctor_profiles dp ON dp.id = a.doctor_id
     JOIN users du ON du.id = dp.user_id
     JOIN patient_profiles pp ON pp.id = a.patient_id
     JOIN users pu ON pu.id = pp.user_id
     JOIN session_types st ON st.id = a.session_type_id
     WHERE pp.user_id = ?
       AND a.status = 'scheduled'
       AND a.appointment_date BETWEEN ? AND ?
     ORDER BY a.appointment_date ASC, a.start_time ASC
     FOR UPDATE`,
    [patientUserId, fromDate, toDate]
  );

  const clinicSlots = getStandardClinicSlots();
  const rescheduledResults = [];

  for (const appt of missed) {
    const oldNote = adminRemark
      ? `Rescheduled due to approved patient leave (${adminRemark})`
      : 'Rescheduled due to approved patient leave';

    await conn.query("UPDATE appointments SET status = 'rescheduled', notes = ? WHERE id = ?", [oldNote, appt.id]);

    const candidateSlots = [
      { start_time: appt.start_time, end_time: appt.end_time },
      ...clinicSlots.filter((s) => s.start_time !== appt.start_time)
    ];

    let bookedSlot = null;
    for (let dayOffset = 1; dayOffset <= 60 && !bookedSlot; dayOffset += 1) {
      const candidateDate = addDays(toDate, dayOffset);
      for (const slot of candidateSlots) {
        const conflict = await checkAppointmentConflicts(conn, {
          doctorId: appt.doctor_id,
          patientId: appt.patient_id,
          doctorUserId: appt.doctor_user_id,
          patientUserId,
          appointmentDate: candidateDate,
          startTime: slot.start_time,
          endTime: slot.end_time
        });

        if (conflict.ok) {
          const [ins] = await conn.query(
            `INSERT INTO appointments
               (package_item_id, doctor_id, patient_id, session_type_id, appointment_date, start_time, end_time, status, notes, booked_by_user_id)
             VALUES (?, ?, ?, ?, ?, ?, ?, 'scheduled', ?, ?)`,
            [
              appt.package_item_id,
              appt.doctor_id,
              appt.patient_id,
              appt.session_type_id,
              candidateDate,
              slot.start_time,
              slot.end_time,
              `Auto-rescheduled from ${appt.appointment_date} (${appt.start_time.slice(0, 5)})`,
              appt.booked_by_user_id
            ]
          );
          bookedSlot = {
            original_session_id: appt.id,
            original_date: appt.appointment_date,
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
        'Appointment Automatically Rescheduled',
        `Your ${appt.session_type_name} session on ${appt.appointment_date} was rescheduled to ${bookedSlot.new_date} (${bookedSlot.start_time.slice(0, 5)} - ${bookedSlot.end_time.slice(0, 5)}) with ${appt.doctor_name}.`
      );
      await createNotification(
        conn,
        appt.doctor_user_id,
        'Patient Appointment Rescheduled',
        `${appt.patient_name}'s ${appt.session_type_name} from ${appt.appointment_date} was auto-rescheduled to ${bookedSlot.new_date} (${bookedSlot.start_time.slice(0, 5)} - ${bookedSlot.end_time.slice(0, 5)}).`
      );
    } else {
      rescheduledResults.push({
        original_session_id: appt.id,
        original_date: appt.appointment_date,
        new_session_id: null,
        error: 'No free 45-minute slot found within next 60 days'
      });
    }
  }

  return rescheduledResults;
}

/**
 * Cancels doctor's scheduled appointments during approved doctor leave.
 */
async function handleDoctorLeaveAppointments(conn, { doctorUserId, fromDate, toDate, adminRemark }) {
  const [affected] = await conn.query(
    `SELECT a.id, a.package_item_id, a.appointment_date, a.start_time, pp.user_id AS patient_user_id, du.name AS doctor_name, st.name AS session_type_name
     FROM appointments a
     JOIN doctor_profiles dp ON dp.id = a.doctor_id
     JOIN users du ON du.id = dp.user_id
     JOIN patient_profiles pp ON pp.id = a.patient_id
     JOIN session_types st ON st.id = a.session_type_id
     WHERE dp.user_id = ?
       AND a.status = 'scheduled'
       AND a.appointment_date BETWEEN ? AND ?
     FOR UPDATE`,
    [doctorUserId, fromDate, toDate]
  );

  for (const appt of affected) {
    const note = adminRemark
      ? `Cancelled due to doctor leave (${adminRemark})`
      : 'Cancelled due to doctor leave';

    await conn.query("UPDATE appointments SET status = 'cancelled', notes = ? WHERE id = ?", [note, appt.id]);

    if (appt.package_item_id) {
      const [[item]] = await conn.query('SELECT * FROM appointment_package_items WHERE id = ? FOR UPDATE', [
        appt.package_item_id
      ]);
      if (item && item.remaining_sessions < item.total_sessions) {
        await conn.query('UPDATE appointment_package_items SET remaining_sessions = remaining_sessions + 1 WHERE id = ?', [
          item.id
        ]);
        await conn.query("UPDATE appointment_packages SET status = 'active' WHERE id = ?", [item.package_id]);
      }
    }

    await createNotification(
      conn,
      appt.patient_user_id,
      'Appointment Cancelled - Doctor on Leave',
      `Your ${appt.session_type_name} appointment with ${appt.doctor_name} on ${appt.appointment_date} (${appt.start_time.slice(0, 5)}) was cancelled due to doctor leave.`
    );
  }

  return affected.length;
}

module.exports = {
  createNotification,
  checkAppointmentConflicts,
  getDoctorSlotsForDate,
  getDoctorsBySessionType,
  getPlannerCalendar,
  createAppointmentPackage,
  getPackageById,
  getPackagesForPatient,
  getPatientSessionSummaryMap,
  bookAppointmentSlot,
  bookAppointmentBatch,
  cancelAppointment,
  reschedulePatientAppointmentsForLeave,
  handleDoctorLeaveAppointments
};
