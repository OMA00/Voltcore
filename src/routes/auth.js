import express from 'express'
import { registerUser, loginUser, requireAuth } from '../services/auth.js'
import { prisma } from '../db/prisma.js'
import { notifyWelcome } from '../services/notifications.js'
import { validateBody, REGISTER_SCHEMA, LOGIN_SCHEMA } from '../middleware/validate.js'


const router = express.Router()

// Messages services/auth.js throws on purpose: safe to show as they are. Any other error
// (database, library) gets a plain sentence instead, because a raw error can carry field
// names, query details and the email that was sent. The log keeps only the error's code
// and first line, for the same reason (Prisma puts the sent values on later lines).
const KNOWN_MESSAGES = new Set([
  'Email and password required',
  'Password must be at least 8 characters',
  'Email already registered',
  'Invalid credentials'
])

function authError(res, route, status, err) {
  if (KNOWN_MESSAGES.has(err?.message)) return res.status(status).json({ error: err.message })
  const firstLine = String(err?.message || err).trim().split('\n')[0].slice(0, 200)
  console.error(`⚠️ ${route} failed: ${err?.code || err?.name || 'Error'}: ${firstLine}`)
  res.status(500).json({ error: 'Something went wrong on our side. Please try again in a minute.' })
}

// ============================================================
// POST /api/auth/register
// ============================================================
// Email, password and names are checked before the handler runs (middleware/validate.js).
router.post('/register', validateBody(REGISTER_SCHEMA), async (req, res) => {
  try {
    const { email, password, firstName, lastName } = req.body
    if (!email || !password) {
      return res.status(400).json({ error: 'Email and password required' })
    }

    const { user, token } = await registerUser(email, password, firstName, lastName)

    // Moved here from module top level, where `user` did not exist.
    notifyWelcome(user).catch(e => console.error('Welcome notification failed:', e.message))

    res.cookie('token', token, {
      httpOnly: true,
      secure: process.env.NODE_ENV === 'production',
      sameSite: 'lax',
      maxAge: 7 * 24 * 60 * 60 * 1000
    })

    res.json({
      success: true,
      token,
      user: {
        id: user.id,
        email: user.email,
        firstName: user.firstName
      }
    })
  } catch (err) {
    authError(res, 'POST /api/auth/register', 400, err)
  }
})

// ============================================================
// POST /api/auth/login
// ============================================================
// Email and password must be text (middleware/validate.js LOGIN_SCHEMA): an object as the
// email used to reach Prisma as a filter (operator injection).
router.post('/login', validateBody(LOGIN_SCHEMA), async (req, res) => {
  try {
    const { email, password } = req.body
    const { user, token } = await loginUser(email, password)

    res.cookie('token', token, {
      httpOnly: true,
      secure: process.env.NODE_ENV === 'production',
      sameSite: 'lax',
      maxAge: 7 * 24 * 60 * 60 * 1000
    })

    res.json({
      success: true,
      token,
      user: {
        id: user.id,
        email: user.email,
        firstName: user.firstName
      }
    })
  } catch (err) {
    authError(res, 'POST /api/auth/login', 401, err)
  }
})

// ============================================================
// POST /api/auth/logout
// ============================================================
router.post('/logout', (req, res) => {
  res.clearCookie('token')
  res.json({ success: true })
})

// ============================================================
// GET /api/auth/me
// ============================================================
router.get('/me', requireAuth, async (req, res) => {
  const wallet = await prisma.creditWallet.findUnique({
    where: { userId: req.user.id }
  })

  res.json({
    user: {
      id: req.user.id,
      email: req.user.email,
      firstName: req.user.firstName,
      lastName: req.user.lastName,
      referralCode: req.user.referralCode,
      maxConcurrentJobs: req.user.maxConcurrentJobs,
      createdAt: req.user.createdAt
    },
    wallet: { balance: wallet?.balance || 0 }
  })
})

export default router