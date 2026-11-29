const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

/**
 * Parse an integer value strictly when provided.
 * @param {unknown} value
 * @returns {number | null}
 */
export function parseIntStrict(value) {
  if (typeof value === 'number' && Number.isInteger(value)) return value;
  if (typeof value === 'string' && /^-?\d+$/.test(value.trim())) {
    return Number.parseInt(value.trim(), 10);
  }
  return null;
}

/**
 * Validate fields against simple declarative rules and return Laravel-style errors.
 * @param {Record<string, unknown>} data
 * @param {Record<string, { required?: boolean, type?: 'string' | 'email' | 'integer', min?: number, max?: number }>} rules
 * @returns {{ valid: boolean, errors: Record<string, string[]> }}
 */
export function validate(data, rules) {
  const errors = {};

  for (const [field, rule] of Object.entries(rules)) {
    const raw = data[field];
    const missing = raw === undefined || raw === null || raw === '';

    if (rule.required && missing) {
      errors[field] = [`The ${field} field is required.`];
      continue;
    }

    if (missing) continue;

    if (rule.type === 'string' || rule.type === 'email') {
      if (typeof raw !== 'string') {
        errors[field] = [`The ${field} must be a string.`];
        continue;
      }
      if (rule.type === 'email' && !EMAIL_RE.test(raw)) {
        errors[field] = [`The ${field} must be a valid email address.`];
        continue;
      }
      if (rule.min !== undefined && raw.length < rule.min) {
        errors[field] = [`The ${field} must be at least ${rule.min} characters.`];
        continue;
      }
      if (rule.max !== undefined && raw.length > rule.max) {
        errors[field] = [`The ${field} may not be greater than ${rule.max} characters.`];
      }
    } else if (rule.type === 'integer') {
      if (parseIntStrict(raw) === null) {
        errors[field] = [`The ${field} must be an integer.`];
      }
    }
  }

  return { valid: Object.keys(errors).length === 0, errors };
}
