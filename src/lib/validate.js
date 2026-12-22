import { validationError } from './errors.js';

export function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/**
 * Small validation toolkit used by route modules. Collect every problem and
 * throw one VALIDATION_ERROR with field-level details.
 */
export class FieldValidator {
  constructor() {
    this.errors = [];
  }

  add(field, message) {
    this.errors.push({ field, message });
  }

  object(value, field = 'body') {
    if (!isPlainObject(value)) {
      this.add(field, 'must be a JSON object');
      return false;
    }
    return true;
  }

  string(value, field, { required = false, min = 1, max = 1000, pattern = null, trim = true } = {}) {
    if (value === undefined || value === null) {
      if (required) this.add(field, 'is required');
      return undefined;
    }
    if (typeof value !== 'string') {
      this.add(field, 'must be a string');
      return undefined;
    }
    const result = trim ? value.trim() : value;
    if (result.length < min) {
      this.add(field, min === 1 ? 'must not be empty' : `must be at least ${min} characters`);
      return undefined;
    }
    if (result.length > max) {
      this.add(field, `must be at most ${max} characters`);
      return undefined;
    }
    if (pattern && !pattern.test(result)) {
      this.add(field, 'has an invalid format');
      return undefined;
    }
    return result;
  }

  number(value, field, { required = false, min = -Infinity, max = Infinity, integer = false } = {}) {
    if (value === undefined || value === null) {
      if (required) this.add(field, 'is required');
      return undefined;
    }
    if (typeof value !== 'number' || !Number.isFinite(value)) {
      this.add(field, 'must be a finite number');
      return undefined;
    }
    if (integer && !Number.isInteger(value)) {
      this.add(field, 'must be an integer');
      return undefined;
    }
    if (value < min || value > max) {
      this.add(field, `must be between ${min} and ${max}`);
      return undefined;
    }
    return value;
  }

  boolean(value, field, { required = false } = {}) {
    if (value === undefined || value === null) {
      if (required) this.add(field, 'is required');
      return undefined;
    }
    if (typeof value !== 'boolean') {
      this.add(field, 'must be a boolean');
      return undefined;
    }
    return value;
  }

  oneOf(value, field, allowed, { required = false } = {}) {
    if (value === undefined || value === null) {
      if (required) this.add(field, 'is required');
      return undefined;
    }
    if (!allowed.includes(value)) {
      this.add(field, `must be one of: ${allowed.join(', ')}`);
      return undefined;
    }
    return value;
  }

  custom(condition, field, message) {
    if (!condition) this.add(field, message);
    return condition;
  }

  throwIfInvalid(message) {
    if (this.errors.length > 0) throw validationError(this.errors, message);
  }
}

export const EMAIL_REGEX = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
