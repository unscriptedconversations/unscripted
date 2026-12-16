// pages/api/calendar-dispatch.js
// Sends club calendar reminders. Called every 15 minutes by Supabase's timer
// (club_calendar_2.sql), never by browsers.
//
//   • Meetings: about 24 hours before, every member gets a notification, and an
//     email unless they turned off club emails or said they can't make it.
//   • Announcements / private reminders: at the time the host chose, the club's
//     hosts get a notification and an email ("time to send …" / "reminder: …").
//
// claim_due_calendar_reminders() marks each reminder as sent before we send,
// so a reminder goes out at most once even if two runs overlap.
//
// Server-only secrets (Vercel → Settings → Environment Variables):
//   CRON_SECRET                shared with the Supabase timer (x-cron-secret header)
//   SUPABASE_SERVICE_ROLE_KEY  bypasses RLS — never expose to the browser
//   RESEND_API_KEY, EMAIL_FROM sending email (skipped, with notifications still sent, if missing)

import { createClient } from '@supabase/supabase-js'
import { timingSafeEqual } from 'crypto'

const SITE = 'https://www.unscriptedbook.club'
const BATCH = 100 // Resend batch limit

const esc = s => String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;')
const clean = (s, n) => String(s ?? '').replace(/[<>"\r\n]/g, '').slice(0, n)
const isLink = s => /^https?:\/\/\S+$/i.test(String(s || '').trim())

function secretOk(given, expected) {
  if (!given || !expected) return false
  const a = Buffer.from(String(given)), b = Buffer.from(String(expected))
  return a.length === b.length && timingSafeEqual(a, b)
}

// "Thu, Jan 8 · 7:00 PM EST" in the time zone the host scheduled it in
function formatWhen(ev) {
  const tz = ev.tz || 'America/New_York'
  const opts = { timeZone: tz }
  try {
    const start = new Date(ev.starts_at)
    const day = start.toLocaleDateString('en-US', { ...opts, weekday: 'short', month: 'short', day: 'numeric' })
    const t1 = start.toLocaleTimeString('en-US', { ...opts, hour: 'numeric', minute: '2-digit' })
    const zone = start.toLocaleTimeString('en-US', { ...opts, timeZoneName: 'short' }).split(' ').pop()
    if (ev.ends_at) {
      const t2 = new Date(ev.ends_at).toLocaleTimeString('en-US', { ...opts, hour: 'numeric', minute: '2-digit' })
      return `${day} · ${t1} – ${t2} ${zone}`
    }
    return `${day} · ${t1} ${zone}`
  } catch (e) {
    return new Date(ev.starts_at).toUTCString()
  }
}

function shell({ kicker, heading, rows, buttonText, buttonUrl, footer }) {
  const rowHtml = rows.filter(Boolean).map(([label, value, link]) =>
    `<tr><td style="padding:6px 12px 6px 0;font-family:Arial,sans-serif;font-size:11px;letter-spacing:1.5px;text-transform:uppercase;color:#8A8A85;vertical-align:top;white-space:nowrap">${esc(label)}</td>` +
    `<td style="padding:6px 0;font-size:15px;line-height:1.5">${link ? `<a href="${esc(value)}" style="color:#A0603E">${esc(value)}</a>` : esc(value).replace(/\n/g, '<br>')}</td></tr>`).join('')
  return `<!doctype html><html><body style="margin:0;padding:24px;background:#F7F3EC;font-family:Georgia,serif;color:#2C2C2A">
<div style="max-width:560px;margin:0 auto;background:#FFFFFF;border-radius:14px;padding:32px">
<div style="font-family:Arial,sans-serif;font-size:11px;letter-spacing:2px;text-transform:uppercase;color:#A0603E;margin-bottom:8px">${esc(kicker)}</div>
<h1 style="font-size:24px;line-height:1.25;margin:0 0 20px;font-weight:600">${esc(heading)}</h1>
<table style="border-collapse:collapse;margin:0 0 24px">${rowHtml}</table>
<p style="margin:0"><a href="${esc(buttonUrl)}" style="display:inline-block;background:#A0603E;color:#FFFFFF;text-decoration:none;font-family:Arial,sans-serif;font-size:12px;font-weight:700;letter-spacing:1.5px;text-transform:uppercase;padding:12px 20px;border-radius:10px">${esc(buttonText)}</a></p>
</div>
<p style="max-width:560px;margin:16px auto 0;font-family:Arial,sans-serif;font-size:11px;color:#8A8A85;line-height:1.6;text-align:center">${footer}</p>
</body></html>`
}

function textVersion({ kicker, heading, rows, buttonText, buttonUrl, footerText }) {
  const lines = rows.filter(Boolean).map(([label, value]) => `${label}: ${value}`)
  return `${kicker}\n\n${heading}\n\n${lines.join('\n')}\n\n${buttonText}: ${buttonUrl}\n\n--\n${footerText}`
}

async function sendBatch(resendKey, payload) {
  let sent = 0
  for (let i = 0; i < payload.length; i += BATCH) {
    const chunk = payload.slice(i, i + BATCH)
    try {
      const r = await fetch('https://api.resend.com/emails/batch', {
        method: 'POST',
        headers: { Authorization: `Bearer ${resendKey}`, 'Content-Type': 'application/json' },
        body: JSON.stringify(chunk),
      })
      if (r.ok) sent += chunk.length
      else console.error('calendar-dispatch: batch failed', r.status, (await r.text()).slice(0, 200))
    } catch (e) {
      console.error('calendar-dispatch: batch error', String(e?.message || e).slice(0, 200))
    }
  }
  return sent
}

async function emailsFor(admin, ids) {
  const out = {}
  for (let i = 0; i < ids.length; i += 10) {
    await Promise.all(ids.slice(i, i + 10).map(async id => {
      try {
        const { data } = await admin.auth.admin.getUserById(id)
        if (/\S+@\S+\.\S+/.test(data?.user?.email || '')) out[id] = data.user.email
      } catch (e) { /* skip */ }
    }))
  }
  return out
}

export default async function handler(req, res) {
  if (req.method !== 'POST' && req.method !== 'GET') {
    res.setHeader('Allow', 'POST, GET')
    return res.status(405).json({ error: 'Method not allowed' })
  }
  const expected = process.env.CRON_SECRET
  const given = req.headers['x-cron-secret'] || (req.headers.authorization || '').replace(/^Bearer\s+/i, '')
  if (!expected) return res.status(503).json({ error: 'Not configured', code: 'NO_CRON_SECRET' })
  if (!secretOk(given, expected)) return res.status(401).json({ error: 'Unauthorized' })

  const url = process.env.NEXT_PUBLIC_SUPABASE_URL
  const serviceKey = process.env.SUPABASE_SERVICE_ROLE_KEY
  if (!url || !serviceKey) return res.status(503).json({ error: 'Not configured', code: 'NO_SERVICE_KEY' })
  const resendKey = process.env.RESEND_API_KEY
  const from = process.env.EMAIL_FROM
  const canEmail = !!(resendKey && from)

  const admin = createClient(url, serviceKey, { auth: { persistSession: false, autoRefreshToken: false } })
  const { data: due, error: claimErr } = await admin.rpc('claim_due_calendar_reminders')
  if (claimErr) {
    console.error('calendar-dispatch: claim failed', claimErr.message)
    return res.status(500).json({ error: 'Claim failed', code: claimErr.code || 'CLAIM_FAILED' })
  }
  if (!due || !due.length) return res.status(200).json({ ok: true, reminders: 0 })

  const summary = { ok: true, reminders: due.length, notifications: 0, emails: 0 }

  for (const item of due) {
    const { data: ev } = await admin.from('club_events').select('*').eq('id', item.event_id).maybeSingle()
    if (!ev) continue
    const { data: club } = await admin.from('clubs').select('id, name, creator_id').eq('id', ev.club_id).maybeSingle()
    if (!club) continue
    const clubName = clean(club.name || 'Your club', 60)
    const calendarUrl = `${SITE}/club/${club.id}?tab=calendar`
    const when = formatWhen(ev)
    const actor = ev.created_by || club.creator_id

    if (item.audience === 'members') {
      // Everyone in the club except people who said they can't make it
      const { data: rows } = await admin.from('club_members')
        .select('member_id, member:members(id, status, club_email_opt_out)').eq('club_id', club.id)
      const { data: rsvps } = await admin.from('club_event_rsvps').select('member_id, status').eq('event_id', ev.id)
      const notGoing = new Set((rsvps || []).filter(r => r.status === 'not_going').map(r => r.member_id))
      const people = (rows || []).map(r => r.member).filter(m => m && m.status !== 'disabled' && !notGoing.has(m.id))
      if (!people.length || !actor) continue

      const { error: nErr } = await admin.from('notifications').insert(people.map(m => ({
        recipient_id: m.id, actor_id: actor, type: 'event_reminder',
        link: `/club/${club.id}?tab=calendar`, preview: `${clean(ev.title, 60)} · ${clean(when, 40)}`,
      })))
      if (!nErr) summary.notifications += people.length

      if (canEmail) {
        const emailable = people.filter(m => !m.club_email_opt_out)
        const addr = await emailsFor(admin, emailable.map(m => m.id))
        const rowsFor = [
          ['When', when],
          ev.location ? ['Where', ev.location.trim(), isLink(ev.location)] : null,
          ev.chapters ? ['Reading', ev.chapters] : null,
          ev.notes ? ['Notes', ev.notes.slice(0, 600)] : null,
        ]
        const payload = emailable.filter(m => addr[m.id]).map(m => {
          const settingsUrl = `${SITE}/profile/${m.id}?tab=account`
          const ctx = {
            kicker: clubName, heading: `Coming up: ${ev.title}`, rows: rowsFor,
            buttonText: 'See details & RSVP', buttonUrl: calendarUrl,
            footer: `You're getting this because you're a member of ${esc(clubName)} on unscripted.<br><a href="${esc(settingsUrl)}" style="color:#8A8A85">Turn off club emails</a>`,
            footerText: `You're getting this because you're a member of ${clubName} on unscripted. Turn off club emails: ${settingsUrl}`,
          }
          return { from: `${clubName} via unscripted <${from}>`, to: [addr[m.id]], subject: `Reminder: ${clean(ev.title, 80)} · ${when}`, html: shell(ctx), text: textVersion(ctx) }
        })
        summary.emails += await sendBatch(resendKey, payload)
      }
      continue
    }

    // Hosts: creator + everyone with the host role
    const { data: hostRows } = await admin.from('club_members').select('member_id').eq('club_id', club.id).eq('role', 'host')
    const hostIds = [...new Set([...(hostRows || []).map(h => h.member_id), club.creator_id].filter(Boolean))]
    const { data: hosts } = await admin.from('members').select('id, status').in('id', hostIds.length ? hostIds : ['00000000-0000-0000-0000-000000000000'])
    const active = (hosts || []).filter(h => h.status !== 'disabled')
    if (!active.length) continue
    const isAnnouncement = ev.kind === 'announcement'

    const { error: hErr } = await admin.from('notifications').insert(active.map(h => ({
      recipient_id: h.id, actor_id: actor || h.id, type: 'host_reminder',
      link: `/club/${club.id}?tab=calendar`,
      preview: `${isAnnouncement ? 'Time to send: ' : ''}${clean(ev.title, 60)} · ${clubName}`,
    })))
    if (!hErr) summary.notifications += active.length

    if (canEmail) {
      const addr = await emailsFor(admin, active.map(h => h.id))
      const ctx = {
        kicker: `${clubName} · host reminder`,
        heading: isAnnouncement ? `Time to send: ${ev.title}` : `Reminder: ${ev.title}`,
        rows: [
          ['Scheduled', when],
          ev.notes ? ['Notes', ev.notes.slice(0, 600)] : null,
          isAnnouncement ? ['How', 'Club Settings → Email members, or post it in the club feed.'] : null,
        ],
        buttonText: 'Open the club calendar', buttonUrl: calendarUrl,
        footer: `You set this reminder on your club's calendar. Only hosts can see it.`,
        footerText: `You set this reminder on your club's calendar. Only hosts can see it.`,
      }
      const payload = active.filter(h => addr[h.id]).map(h => ({
        from: `unscripted <${from}>`, to: [addr[h.id]],
        subject: `${isAnnouncement ? 'Time to send' : 'Reminder'}: ${clean(ev.title, 80)} · ${clubName}`,
        html: shell(ctx), text: textVersion(ctx),
      }))
      summary.emails += await sendBatch(resendKey, payload)
    }
  }

  return res.status(200).json(summary)
}
