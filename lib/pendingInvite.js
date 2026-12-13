// lib/pendingInvite.js
// Remembers an invite link across signup: someone opens /join/<code> while
// logged out, creates an account (email code or Google), and finishes
// onboarding. signup.js then sends them back to /join/<code> to join the club.
// Kept for 24 hours in this browser only.

const KEY = 'unscripted_pending_invite'
const MAX_AGE_MS = 24 * 60 * 60 * 1000
const VALID = /^[A-Za-z0-9]{4,64}$/

export function savePendingInvite(code) {
  if (!VALID.test(String(code || ''))) return
  try { localStorage.setItem(KEY, JSON.stringify({ code, at: Date.now() })) } catch (e) { /* storage blocked */ }
}

export function readPendingInvite() {
  try {
    const v = JSON.parse(localStorage.getItem(KEY) || 'null')
    if (v && VALID.test(v.code) && Date.now() - v.at < MAX_AGE_MS) return v.code
  } catch (e) { /* ignore */ }
  return null
}

export function clearPendingInvite() {
  try { localStorage.removeItem(KEY) } catch (e) { /* ignore */ }
}
