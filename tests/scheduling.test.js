const test = require('node:test');
const assert = require('node:assert/strict');
const {
  FIXED_CLASS_DURATION_MINUTES,
  computeEndTime,
  timesOverlap,
  expandDateRange,
  getStandardClinicSlots,
  isSlotInPast
} = require('../utils/timeUtils');
const { doctorHasAnySpecialization } = require('../utils/specializationUtils');

test('blocks past dates and past or started time slots on today', () => {
  const now = { date: '2026-12-08', minutes: 16 * 60 + 27 }; // 16:27
  assert.equal(isSlotInPast('2026-12-07', '17:15:00', now), true);
  assert.equal(isSlotInPast('2026-12-08', '12:00:00', now), true);
  assert.equal(isSlotInPast('2026-12-08', '15:45:00', now), true);
  assert.equal(isSlotInPast('2026-12-08', '16:30:00', now), false);
  assert.equal(isSlotInPast('2026-12-09', '09:00:00', now), false);
});

test('computes fixed 45-minute end time accurately', () => {
  assert.equal(FIXED_CLASS_DURATION_MINUTES, 45);
  assert.equal(computeEndTime('13:35'), '14:20:00');
  assert.equal(computeEndTime('14:20:00'), '15:05:00');
  assert.equal(computeEndTime('15:50'), '16:35:00');
});

test('detects overlapping intervals and allows adjacent 45-minute slots', () => {
  // 13:35-14:20 vs 14:00-14:45 -> overlap!
  assert.equal(timesOverlap('13:35:00', '14:20:00', '14:00:00', '14:45:00'), true);
  // 13:35-14:20 vs 14:20-15:05 -> adjacent, no overlap!
  assert.equal(timesOverlap('13:35:00', '14:20:00', '14:20:00', '15:05:00'), false);
});

test('expands inclusive daily date range', () => {
  const days = expandDateRange('2026-11-25', '2026-11-27');
  assert.deepEqual(days, ['2026-11-25', '2026-11-26', '2026-11-27']);
});

test('generates 45-minute standard clinic slots from 09:00 to 18:00', () => {
  const slots = getStandardClinicSlots();
  assert.equal(slots.length, 12);
  assert.deepEqual(slots[0], { start_time: '09:00:00', end_time: '09:45:00' });
  assert.deepEqual(slots.at(-1), { start_time: '17:15:00', end_time: '18:00:00' });
});

test('matches doctor specializations strictly by comma-separated token', () => {
  assert.equal(doctorHasAnySpecialization('Meditation', ['Behavioural']), false);
  assert.equal(doctorHasAnySpecialization('Physiotherapy & Rehab', ['OT']), false);
  assert.equal(doctorHasAnySpecialization('Behavioural, Yoga', ['behavioural']), true);
  assert.equal(doctorHasAnySpecialization('Behavioural, OT', ['OT']), true);
});
