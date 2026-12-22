// ============================================================
// Security headers on every response (wired in index.js right after the app is created,
// before static files, so the admin and dashboard pages get them too).
//
// - X-Content-Type-Options: nosniff   browsers must not guess a file's type
// - X-Frame-Options: DENY             no page can be framed (clickjacking on /admin)
// - X-XSS-Protection: 0               turns OFF the old browser XSS filter. The filter is
//                                     gone from modern browsers and could be abused in
//                                     old ones; "0" is the current advice.
// - Referrer-Policy                   other sites see only our origin, never a full URL
// - Permissions-Policy                no page may use location, microphone or camera
//
// No Content-Security-Policy on purpose: admin.html and dashboard.html use inline scripts,
// which a strict CSP would block. Add one only after those scripts move to files.
// ============================================================
export const SECURITY_HEADERS = {
  'X-Content-Type-Options': 'nosniff',
  'X-Frame-Options': 'DENY',
  'X-XSS-Protection': '0',
  'Referrer-Policy': 'strict-origin-when-cross-origin',
  'Permissions-Policy': 'geolocation=(), microphone=(), camera=()'
}

export function securityHeaders(req, res, next) {
  for (const [name, value] of Object.entries(SECURITY_HEADERS)) res.setHeader(name, value)
  next()
}
