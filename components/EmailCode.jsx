import { useState, useEffect } from 'react'
import { supabase } from '../lib/supabase'

// Confirm-your-email box: the person types the 6-digit code from the
// "Confirm signup" email (Supabase template uses {{ .Token }}).
// Used on the signup "Check your inbox" screen and on login when an account
// hasn't been confirmed yet.
//
// On success the browser has a session, and /auth/callback routes the person
// exactly as the old email link did (finish onboarding, their club, or home).
// Older emails that still contain a link keep working through
// /auth/confirm and /auth/callback, so nobody mid-signup is stranded.
//
// Props:
//   email      the address the code was sent to
//   startIn    seconds before "Send a new code" unlocks (30 right after an email went out, 0 otherwise)

const WAIT = 30

export default function EmailCode({ email, startIn = WAIT }) {
  const [code, setCode] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [resendState, setResendState] = useState('idle') // idle | sending | sent | error
  const [resendIn, setResendIn] = useState(startIn)
  const [done, setDone] = useState(false)

  useEffect(() => {
    if (resendIn <= 0) return
    const t = setTimeout(() => setResendIn(n => n - 1), 1000)
    return () => clearTimeout(t)
  }, [resendIn])

  async function verify(e) {
    if (e) e.preventDefault()
    if (busy || done) return
    const token = code.replace(/\D/g, '')
    if (token.length < 6) { setError('Enter the 6-digit code from the email.'); return }
    setBusy(true); setError('')
    let { error: err } = await supabase.auth.verifyOtp({ email, token, type: 'email' })
    // Older Supabase setups issue signup codes under the 'signup' type
    if (err && !isRateLimit(err)) {
      const second = await supabase.auth.verifyOtp({ email, token, type: 'signup' })
      if (!second.error) err = null
    }
    if (err) {
      setBusy(false)
      setError(isRateLimit(err)
        ? 'Too many tries in a short time. Please wait a few minutes and try again.'
        : 'That code didn’t work. It may have a typo, have expired, or been replaced by a newer one. Check the latest email, or send a new code.')
      return
    }
    setDone(true)
    window.location.replace('/auth/callback')
  }

  async function resend() {
    if (resendIn > 0 || resendState === 'sending') return
    setResendState('sending'); setError('')
    const { error: err } = await supabase.auth.resend({
      type: 'signup', email,
      options: { emailRedirectTo: `${window.location.origin}/auth/callback` },
    })
    setResendState(err ? 'error' : 'sent')
    setResendIn(WAIT)
    if (!err) setCode('')
  }

  const input = {
    width: '100%', padding: '14px 18px', background: 'var(--bg)',
    border: '1px solid var(--bd2)', borderRadius: 10, fontFamily: 'var(--ui)',
    fontSize: 24, letterSpacing: 8, textAlign: 'center', color: 'var(--ink)',
    outline: 'none', boxSizing: 'border-box', marginBottom: 12,
  }
  const primary = {
    fontFamily: 'var(--ui)', fontSize: 12, fontWeight: 700, letterSpacing: 2,
    textTransform: 'uppercase', color: '#FFF', background: 'var(--ink)',
    border: 'none', borderRadius: 10, padding: '14px 28px', cursor: 'pointer',
    width: '100%', opacity: busy || done ? 0.5 : 1,
  }
  const secondary = {
    fontFamily: 'var(--ui)', fontSize: 12, fontWeight: 700, color: 'var(--ink)',
    background: 'none', border: '1.5px solid var(--bd2)', borderRadius: 10,
    padding: '12px 18px', width: '100%', marginTop: 12,
    cursor: resendIn > 0 || resendState === 'sending' ? 'default' : 'pointer',
    opacity: resendIn > 0 || resendState === 'sending' ? 0.5 : 1,
  }
  const note = { fontFamily: 'var(--ui)', fontSize: 12, lineHeight: 1.5, marginTop: 10 }

  return (
    <form onSubmit={verify} style={{ textAlign: 'left' }}>
      <label htmlFor="email-code" style={{ fontFamily: 'var(--ui)', fontSize: 10, fontWeight: 700, letterSpacing: 2.5, textTransform: 'uppercase', color: 'var(--txD)', marginBottom: 10, display: 'block' }}>
        Confirmation code
      </label>
      <input
        id="email-code"
        style={input}
        type="text"
        inputMode="numeric"
        autoComplete="one-time-code"
        maxLength={10}
        placeholder="123456"
        value={code}
        onChange={e => { setCode(e.target.value.replace(/\D/g, '')); setError('') }}
        autoFocus
      />
      {error && <div role="alert" style={{ ...note, color: '#A0603E', marginTop: 0, marginBottom: 12 }}>{error}</div>}
      <button type="submit" style={primary} disabled={busy || done}>
        {done ? 'Confirmed…' : busy ? 'Checking…' : 'Confirm email'}
      </button>
      <button type="button" style={secondary} disabled={resendIn > 0 || resendState === 'sending'} onClick={resend}>
        {resendState === 'sending' ? 'Sending…' : resendIn > 0 ? `Send a new code in ${resendIn}s` : 'Send a new code'}
      </button>
      {resendState === 'sent' && <div style={{ ...note, color: 'var(--sg)' }}>New code sent. Only the newest code works.</div>}
      {resendState === 'error' && <div style={{ ...note, color: '#A0603E' }}>Couldn{'’'}t send just now. Wait a minute and try again.</div>}
    </form>
  )
}

function isRateLimit(err) {
  return err?.status === 429 || err?.code === 'over_request_rate_limit' || err?.code === 'over_email_send_rate_limit' || /rate limit/i.test(err?.message || '')
}
