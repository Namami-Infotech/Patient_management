const FIXED_CLASS_DURATION_MINUTES = 45;

/**
 * Parses "HH:MM" or "HH:MM:SS" into total minutes from midnight.
 */
function timeToMinutes(timeStr) {
  if (typeof timeStr !== 'string') {
    throw new Error('Invalid time format');
  }
  const match = timeStr.trim().match(/^(\d{1,2}):(\d{2})(?::(\d{2}))?$/);
  if (!match) {
    throw new Error(`Invalid time string: ${timeStr}`);
  }
  const hours = Number(match[1]);
  const minutes = Number(match[2]);
  if (hours < 0 || hours > 23 || minutes < 0 || minutes > 59) {
    throw new Error(`Time out of range: ${timeStr}`);
  }
  return hours * 60 + minutes;
}

/**
 * Formats minutes from midnight into "HH:MM:SS".
 */
function minutesToTime(totalMinutes) {
  const hours = Math.floor(totalMinutes / 60);
  const minutes = totalMinutes % 60;
  return `${String(hours).padStart(2, '0')}:${String(minutes).padStart(2, '0')}:00`;
}

/**
 * Normalizes "HH:MM" or "HH:MM:SS" to "HH:MM:SS".
 */
function normalizeTime(timeStr) {
  return minutesToTime(timeToMinutes(timeStr));
}

/**
 * Computes the end time strictly 45 minutes after start_time.
 */
function computeEndTime(startTimeStr, durationMinutes = FIXED_CLASS_DURATION_MINUTES) {
  const startMins = timeToMinutes(startTimeStr);
  const endMins = startMins + durationMinutes;
  if (endMins > 24 * 60) {
    throw new Error('Class session cannot cross midnight');
  }
  return minutesToTime(endMins);
}

/**
 * Checks whether two [start, end) time intervals overlap.
 */
function timesOverlap(startA, endA, startB, endB) {
  const a0 = timeToMinutes(startA);
  const a1 = timeToMinutes(endA);
  const b0 = timeToMinutes(startB);
  const b1 = timeToMinutes(endB);
  return a0 < b1 && a1 > b0;
}

/**
 * Generates inclusive YYYY-MM-DD strings between fromDate and toDate.
 */
function expandDateRange(fromDate, toDate) {
  const start = new Date(`${fromDate}T00:00:00Z`);
  const end = new Date(`${toDate}T00:00:00Z`);
  if (Number.isNaN(start.getTime()) || Number.isNaN(end.getTime())) {
    throw new Error('Invalid date format. Expected YYYY-MM-DD');
  }
  if (end < start) {
    throw new Error('End date cannot be before start date');
  }
  const dates = [];
  const cursor = new Date(start);
  while (cursor <= end) {
    dates.push(cursor.toISOString().slice(0, 10));
    cursor.setUTCDate(cursor.getUTCDate() + 1);
  }
  return dates;
}

/**
 * Adds `days` calendar days to a YYYY-MM-DD string.
 */
function addDays(dateStr, days) {
  const date = new Date(`${dateStr}T00:00:00Z`);
  date.setUTCDate(date.getUTCDate() + days);
  return date.toISOString().slice(0, 10);
}

/**
 * Generates standard 45-minute clinic time slots from 09:00 to 18:00.
 */
function getStandardClinicSlots() {
  const slots = [];
  for (let mins = 9 * 60; mins + FIXED_CLASS_DURATION_MINUTES <= 18 * 60; mins += FIXED_CLASS_DURATION_MINUTES) {
    slots.push({
      start_time: minutesToTime(mins),
      end_time: minutesToTime(mins + FIXED_CLASS_DURATION_MINUTES)
    });
  }
  return slots;
}

function getNowInClinicTz(timeZone = process.env.CLINIC_TIMEZONE || 'Asia/Kolkata') {
  const formatter = new Intl.DateTimeFormat('en-CA', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23'
  });
  const parts = Object.fromEntries(formatter.formatToParts(new Date()).map((p) => [p.type, p.value]));
  const date = `${parts.year}-${parts.month}-${parts.day}`;
  const minutes = Number(parts.hour) * 60 + Number(parts.minute);
  return { date, minutes };
}

function isSlotInPast(dateStr, startTimeStr, now = getNowInClinicTz()) {
  if (!dateStr || !startTimeStr) return false;
  if (dateStr < now.date) return true;
  if (dateStr > now.date) return false;
  return timeToMinutes(startTimeStr) <= now.minutes;
}

module.exports = {
  FIXED_CLASS_DURATION_MINUTES,
  timeToMinutes,
  minutesToTime,
  normalizeTime,
  computeEndTime,
  timesOverlap,
  expandDateRange,
  addDays,
  getStandardClinicSlots,
  getNowInClinicTz,
  isSlotInPast
};
