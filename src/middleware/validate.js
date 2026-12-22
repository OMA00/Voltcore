// ============================================================
// Request-body validation. Rejects bad input with HTTP 400 and ONE plain sentence, before a
// handler (or the database) sees it.
//
// Rule types:
//   email   text in the form x@y.z, 254 characters at most (the limit for an email address)
//   string  text; minLength/maxLength count characters, minBytes/maxBytes count UTF-8 bytes
//   number  a real number, or text that is entirely a number ("1500"). "1500abc", [1500],
//           "", Infinity and NaN are rejected. parseFloat("1500abc") would have said 1500.
//
// Passwords are limited in BYTES because bcrypt only uses the first 72 bytes: a longer
// password would be cut silently, and "é" or an emoji is more than one byte.
//
// The body is never changed here. (The old sanitizeBody stripped tabs, newlines and spaces
// from every string, which silently changed passwords; it was never wired and is removed.)
// ============================================================

const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/
const NUMERIC_TEXT = /^-?\d+(\.\d+)?$/

/** A finite number, or text that is entirely a number; otherwise null. */
export function strictNumber(value) {
  if (typeof value === 'number') return Number.isFinite(value) ? value : null
  if (typeof value === 'string' && NUMERIC_TEXT.test(value.trim())) return Number(value.trim())
  return null
}

const bytes = s => Buffer.byteLength(s, 'utf8')

function check(rules, value) {
  const m = rules.messages || {}
  const missing = value === undefined || value === null || value === ''
  if (missing) return rules.required ? (m.required || `${rules.label} is required.`) : null

  if (rules.type === 'email') {
    if (typeof value !== 'string' || !EMAIL.test(value)) return m.invalid || 'Please enter a valid email address, like name@example.com.'
    if (value.length > 254) return m.tooLong || 'That email address is too long (254 characters at most).'
    return null
  }

  if (rules.type === 'string') {
    if (typeof value !== 'string') return m.invalid || `${rules.label} must be text.`
    if (rules.minLength !== undefined && value.length < rules.minLength) return m.tooShort || `${rules.label} must be at least ${rules.minLength} characters.`
    if (rules.maxLength !== undefined && value.length > rules.maxLength) return m.tooLong || `${rules.label} must be ${rules.maxLength} characters or fewer.`
    if (rules.minBytes !== undefined && bytes(value) < rules.minBytes) return m.tooShort || `${rules.label} is too short.`
    if (rules.maxBytes !== undefined && bytes(value) > rules.maxBytes) return m.tooLong || `${rules.label} is too long.`
    return null
  }

  if (rules.type === 'number') {
    const n = strictNumber(value)
    if (n === null) return m.invalid || `${rules.label} must be a number.`
    if (rules.min !== undefined && n < rules.min) return m.tooSmall || `${rules.label} must be at least ${rules.min}.`
    if (rules.max !== undefined && n > rules.max) return m.tooLarge || `${rules.label} must be at most ${rules.max}.`
    return null
  }

  throw new Error(`validate.js: unknown rule type ${rules.type}`)
}

/** Express middleware: 400 with the first problem found, in plain words. */
export function validateBody(schema) {
  return (req, res, next) => {
    const body = req.body && typeof req.body === 'object' && !Array.isArray(req.body) ? req.body : {}
    for (const rules of Object.values(schema)) {
      const problem = check(rules, body[rules.field])
      if (problem) return res.status(400).json({ error: problem })
    }
    next()
  }
}

/** POST /api/auth/register */
export const REGISTER_SCHEMA = {
  email: {
    field: 'email', type: 'email', required: true, label: 'Email',
    messages: { required: 'Please enter your email address.' }
  },
  password: {
    field: 'password', type: 'string', required: true, label: 'Password', minBytes: 8, maxBytes: 72,
    messages: {
      required: 'Please choose a password.',
      tooShort: 'Password must be at least 8 characters.',
      tooLong: 'Password is too long: 72 bytes at most (letters like é and emoji count as 2 to 4).'
    }
  },
  firstName: { field: 'firstName', type: 'string', label: 'First name', maxLength: 100 },
  lastName: { field: 'lastName', type: 'string', label: 'Last name', maxLength: 100 }
}

/**
 * POST /api/auth/login. Email and password must be TEXT. An object such as
 * { "contains": "@" } used to reach Prisma as a filter, so one password could be tried
 * against every account without knowing any email address. No format or length rules
 * beyond that: accounts created before register validation existed must still log in.
 */
export const LOGIN_SCHEMA = {
  email: {
    field: 'email', type: 'string', required: true, label: 'Email', maxLength: 254,
    messages: { required: 'Email and password required', invalid: 'Email and password must be text.', tooLong: 'Invalid credentials' }
  },
  password: {
    field: 'password', type: 'string', required: true, label: 'Password',
    messages: { required: 'Email and password required', invalid: 'Email and password must be text.' }
  }
}
