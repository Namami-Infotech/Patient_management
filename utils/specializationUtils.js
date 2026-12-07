/**
 * Splits a doctor's comma-separated specialization string into normalized lowercase tokens.
 */
function parseSpecializations(specialization) {
  return String(specialization || '')
    .split(',')
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean);
}

/**
 * Returns true if the doctor's specialization list contains any of the requested type names (exact token match).
 */
function doctorHasAnySpecialization(specialization, typeNames = []) {
  const tokens = parseSpecializations(specialization);
  if (!tokens.length || !Array.isArray(typeNames) || !typeNames.length) return false;

  return typeNames.some((rawName) => {
    const target = String(rawName || '').trim().toLowerCase();
    return Boolean(target) && tokens.includes(target);
  });
}

module.exports = {
  parseSpecializations,
  doctorHasAnySpecialization
};
