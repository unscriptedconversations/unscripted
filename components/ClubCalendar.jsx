import { useState, useEffect } from 'react'
import { supabase } from '../lib/supabase'

// Club calendar (club_calendar_1.sql). Shown on the club page's Calendar tab.
//   Meetings       members + hosts see; members RSVP; "Add to my calendar" (.ics);
//                  members get a reminder ~24h before (pages/api/calendar-dispatch.js)
//   Announcements  members + hosts see; hosts get a "time to send" reminder
//   Reminders      hosts only (private to-dos); hosts get a reminder
// Only hosts add, edit or delete entries (enforced in the database).
// Times are entered and shown in the viewer's own time zone; the host's zone is
// saved with the entry so reminder emails show the time as the host set it.

const KINDS = {
  meeting: { label: 'Meeting', icon: '\uD83D\uDCD6', hint: 'Members see it, can RSVP, and get a reminder the day before.' },
  announcement: { label: 'Announcement', icon: '\uD83D\uDCE3', hint: 'Members see it. You get a reminder to send it.' },
  reminder: { label: 'Private reminder', icon: '\uD83D\uDD12', hint: 'Only hosts see it. You get a reminder at the time you pick.' },
}
const RSVP = [['going', 'Going'], ['maybe', 'Maybe'], ['not_going', 'Can\u2019t make it']]
const LEAD = [['0', 'At that time'], ['60', '1 hour before'], ['1440', '1 day before'], ['10080', '1 week before']]
const PAST_GRACE_MS = 3 * 60 * 60 * 1000 // an entry counts as "past" 3h after it starts

const pad = n => String(n).padStart(2, '0')
const localDate = d => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`
const localTime = d => `${pad(d.getHours())}:${pad(d.getMinutes())}`
const isLink = s => /^https?:\/\/\S+$/i.test(String(s || '').trim())
const viewerTz = () => { try { return Intl.DateTimeFormat().resolvedOptions().timeZone || 'America/New_York' } catch (e) { return 'America/New_York' } }

function whenText(ev) {
  const s = new Date(ev.starts_at)
  const t = d => d.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })
  const zone = s.toLocaleTimeString([], { timeZoneName: 'short' }).split(' ').pop()
  return ev.ends_at ? `${t(s)} \u2013 ${t(new Date(ev.ends_at))} ${zone}` : `${t(s)} ${zone}`
}

function icsFor(ev, clubName, url) {
  const stamp = d => d.toISOString().replace(/[-:]/g, '').replace(/\.\d{3}/, '')
  const esc = s => String(s || '').replace(/\\/g, '\\\\').replace(/\r?\n/g, '\\n').replace(/,/g, '\\,').replace(/;/g, '\\;')
  const start = new Date(ev.starts_at)
  const end = ev.ends_at ? new Date(ev.ends_at) : new Date(start.getTime() + 60 * 60 * 1000)
  const desc = [ev.chapters && `Reading: ${ev.chapters}`, ev.notes, url].filter(Boolean).join('\n\n')
  return [
    'BEGIN:VCALENDAR', 'VERSION:2.0', 'PRODID:-//unscripted//club calendar//EN', 'CALSCALE:GREGORIAN', 'METHOD:PUBLISH',
    'BEGIN:VEVENT',
    `UID:${ev.id}@unscriptedbook.club`,
    `DTSTAMP:${stamp(new Date())}`,
    `DTSTART:${stamp(start)}`,
    `DTEND:${stamp(end)}`,
    `SUMMARY:${esc(`${ev.title} (${clubName})`)}`,
    desc ? `DESCRIPTION:${esc(desc)}` : null,
    ev.location ? `LOCATION:${esc(ev.location)}` : null,
    `URL:${esc(url)}`,
    'END:VEVENT', 'END:VCALENDAR',
  ].filter(Boolean).join('\r\n')
}

const KIND_DOT = { meeting: 'var(--tc)', announcement: 'var(--sg)', reminder: 'var(--txD)' }
const WEEKDAYS = ['S', 'M', 'T', 'W', 'T', 'F', 'S']

// New entries default to the day picked on the month grid (or a week from now)
function blankForm(club, dateKey) {
  const todayKey = localDate(new Date())
  const d = new Date(Date.now() + 7 * 24 * 60 * 60 * 1000)
  return {
    id: null, kind: 'meeting', title: '', notes: '',
    date: dateKey && dateKey >= todayKey ? dateKey : localDate(d), start: '19:00', end: '20:00',
    location: club?.meeting_url || '', chapters: '',
    remindMembers: true, lead: '0',
  }
}

export default function ClubCalendar({ club, currentUser, isHost, memberships = [] }) {
  const [events, setEvents] = useState([])
  const [rsvps, setRsvps] = useState([])
  const [loading, setLoading] = useState(true)
  const [loadError, setLoadError] = useState('')
  const [form, setForm] = useState(null) // null = closed
  const [saving, setSaving] = useState(false)
  const [formError, setFormError] = useState('')
  const [confirmDel, setConfirmDel] = useState(null)
  const [busyId, setBusyId] = useState(null)
  const [showPast, setShowPast] = useState(false)
  const [openGuests, setOpenGuests] = useState(null)
  // Month grid (like the iPhone Calendar) or a plain list
  const [mode, setMode] = useState('month')
  const [cursor, setCursor] = useState(() => { const d = new Date(); return new Date(d.getFullYear(), d.getMonth(), 1) })
  const [selected, setSelected] = useState(() => localDate(new Date()))

  useEffect(() => { if (club?.id) load() }, [club?.id])

  async function load() {
    setLoading(true); setLoadError('')
    const { data, error } = await supabase.from('club_events').select('*').eq('club_id', club.id).order('starts_at')
    if (error) { setLoadError(`Couldn\u2019t load the calendar.${error.code ? ` (Error code: ${error.code})` : ''}`); setLoading(false); return }
    setEvents(data || [])
    const meetingIds = (data || []).filter(e => e.kind === 'meeting').map(e => e.id)
    if (meetingIds.length) {
      const { data: r } = await supabase.from('club_event_rsvps').select('event_id, member_id, status').in('event_id', meetingIds)
      setRsvps(r || [])
    } else setRsvps([])
    setLoading(false)
  }

  const memberName = id => {
    const m = memberships.find(x => x.member_id === id)?.member
    return m ? `${m.first_name || ''} ${m.last_name || ''}`.trim() || 'A member' : 'A member'
  }
  const myRsvp = evId => rsvps.find(r => r.event_id === evId && r.member_id === currentUser?.id)?.status || null
  const rsvpList = (evId, status) => rsvps.filter(r => r.event_id === evId && r.status === status)

  async function setMyRsvp(ev, status) {
    if (!currentUser || busyId) return
    setBusyId(ev.id)
    const current = myRsvp(ev.id)
    const res = current === status
      ? await supabase.from('club_event_rsvps').delete().eq('event_id', ev.id).eq('member_id', currentUser.id)
      : await supabase.from('club_event_rsvps').upsert({ event_id: ev.id, member_id: currentUser.id, status, updated_at: new Date().toISOString() }, { onConflict: 'event_id,member_id' })
    setBusyId(null)
    if (res.error) { window.alert('Couldn\u2019t save your RSVP. Please try again.'); return }
    setRsvps(rs => {
      const rest = rs.filter(r => !(r.event_id === ev.id && r.member_id === currentUser.id))
      return current === status ? rest : [...rest, { event_id: ev.id, member_id: currentUser.id, status }]
    })
  }

  function downloadIcs(ev) {
    const url = `${window.location.origin}/club/${club.id}?tab=calendar`
    const blob = new Blob([icsFor(ev, club.name, url)], { type: 'text/calendar;charset=utf-8' })
    const a = document.createElement('a')
    a.href = URL.createObjectURL(blob)
    a.download = `${(ev.title || 'meeting').replace(/[^\w\- ]+/g, '').trim().slice(0, 40) || 'meeting'}.ics`
    document.body.appendChild(a); a.click(); a.remove()
    setTimeout(() => URL.revokeObjectURL(a.href), 2000)
  }

  function openEdit(ev) {
    const s = new Date(ev.starts_at)
    const lead = ev.host_remind_at ? String(Math.max(0, Math.round((s - new Date(ev.host_remind_at)) / 60000))) : '0'
    setForm({
      id: ev.id, kind: ev.kind, title: ev.title || '', notes: ev.notes || '',
      date: localDate(s), start: localTime(s), end: ev.ends_at ? localTime(new Date(ev.ends_at)) : '',
      location: ev.location || '', chapters: ev.chapters || '',
      remindMembers: ev.remind_members !== false,
      lead: LEAD.some(([v]) => v === lead) ? lead : '0',
    })
    setFormError('')
  }

  async function save() {
    if (!form || saving) return
    const title = form.title.trim()
    if (!title) { setFormError('Give it a title.'); return }
    if (!form.date || !form.start) { setFormError('Pick a date and a time.'); return }
    const start = new Date(`${form.date}T${form.start}`)
    if (isNaN(start)) { setFormError('That date or time doesn\u2019t look right.'); return }
    let end = null
    if (form.kind === 'meeting' && form.end) {
      end = new Date(`${form.date}T${form.end}`)
      if (isNaN(end)) { setFormError('That end time doesn\u2019t look right.'); return }
      if (end <= start) end = new Date(end.getTime() + 24 * 60 * 60 * 1000) // runs past midnight
    }
    if (!form.id && start < new Date(Date.now() - 5 * 60 * 1000)) { setFormError('That time has already passed. Pick a time in the future.'); return }
    const lead = Number(form.lead) || 0
    const row = {
      kind: form.kind, title: title.slice(0, 120), notes: form.notes.trim().slice(0, 2000) || null,
      starts_at: start.toISOString(), ends_at: end ? end.toISOString() : null, tz: viewerTz(),
      location: form.kind === 'meeting' ? (form.location.trim().slice(0, 300) || null) : null,
      chapters: form.kind === 'meeting' ? (form.chapters.trim().slice(0, 120) || null) : null,
      remind_members: form.kind === 'meeting' ? !!form.remindMembers : false,
      host_remind_at: form.kind === 'meeting' ? null : new Date(start.getTime() - lead * 60000).toISOString(),
    }
    setSaving(true); setFormError('')
    const res = form.id
      ? await supabase.from('club_events').update(row).eq('id', form.id)
      : await supabase.from('club_events').insert({ ...row, club_id: club.id, created_by: currentUser.id })
    setSaving(false)
    if (res.error) { setFormError(`Couldn\u2019t save. Please try again.${res.error.code ? ` (Error code: ${res.error.code})` : ''}`); return }
    setForm(null)
    // Show the saved entry's day on the month grid
    setSelected(form.date)
    setCursor(new Date(start.getFullYear(), start.getMonth(), 1))
    load()
  }

  async function remove(ev) {
    setBusyId(ev.id)
    const { error } = await supabase.from('club_events').delete().eq('id', ev.id)
    setBusyId(null); setConfirmDel(null)
    if (error) { window.alert('Couldn\u2019t delete that. Please try again.'); return }
    setEvents(es => es.filter(e => e.id !== ev.id))
  }

  // ── styles ──
  const card = { background: 'var(--sf)', border: '1px solid var(--bd)', borderRadius: 16, padding: '18px 20px', marginBottom: 12, display: 'flex', gap: 16 }
  const small = { fontFamily: 'var(--ui)', fontSize: 12, color: 'var(--txD)' }
  const kicker = { fontFamily: 'var(--ui)', fontSize: 9, fontWeight: 700, letterSpacing: 2.5, textTransform: 'uppercase', color: 'var(--tc)' }
  const pill = active => ({ fontFamily: 'var(--ui)', fontSize: 11, fontWeight: 700, padding: '7px 12px', borderRadius: 999, cursor: 'pointer', border: active ? '1.5px solid var(--tc)' : '1.5px solid var(--bd2)', background: active ? 'rgba(194,122,90,0.08)' : 'none', color: active ? 'var(--tc)' : 'var(--txM)' })
  const linkBtn = { fontFamily: 'var(--ui)', fontSize: 11, fontWeight: 700, color: 'var(--txD)', background: 'none', border: 'none', padding: '4px 0', cursor: 'pointer' }
  const primary = { fontFamily: 'var(--ui)', fontSize: 11, fontWeight: 700, letterSpacing: 2, textTransform: 'uppercase', color: '#FFF', background: 'var(--tc)', border: 'none', borderRadius: 10, padding: '12px 20px', cursor: 'pointer' }
  const secondary = { ...primary, color: 'var(--ink)', background: 'none', border: '1.5px solid var(--bd2)' }

  const now = Date.now()
  const upcoming = events.filter(e => new Date(e.starts_at).getTime() + PAST_GRACE_MS >= now)
  const past = events.filter(e => new Date(e.starts_at).getTime() + PAST_GRACE_MS < now).reverse()

  function renderEvent(ev, isPast) {
    const s = new Date(ev.starts_at)
    const k = KINDS[ev.kind] || KINDS.meeting
    const mine = myRsvp(ev.id)
    const going = rsvpList(ev.id, 'going'), maybe = rsvpList(ev.id, 'maybe')
    return (
      <div key={ev.id} style={{ ...card, opacity: isPast ? 0.6 : 1 }}>
        <div style={{ width: 54, flexShrink: 0, textAlign: 'center', borderRight: '1px solid var(--bd)', paddingRight: 14 }}>
          <div style={{ ...kicker, color: 'var(--txD)' }}>{s.toLocaleDateString([], { month: 'short' })}</div>
          <div style={{ fontFamily: 'var(--hd)', fontSize: 28, fontWeight: 600, color: 'var(--ink)', lineHeight: 1.1 }}>{s.getDate()}</div>
          <div style={{ ...small, fontSize: 11 }}>{s.toLocaleDateString([], { weekday: 'short' })}</div>
        </div>
        <div style={{ flex: 1, minWidth: 0 }}>
          <div style={{ ...kicker, color: ev.kind === 'reminder' ? 'var(--txD)' : 'var(--tc)' }}><span aria-hidden="true">{k.icon}</span> {k.label}</div>
          <div style={{ fontFamily: 'var(--hd)', fontSize: 19, fontWeight: 600, color: 'var(--ink)', margin: '4px 0 4px', overflowWrap: 'anywhere' }}>{ev.title}</div>
          <div style={small}>{whenText(ev)}</div>
          {ev.location && <div style={{ ...small, marginTop: 4, overflowWrap: 'anywhere' }}>{isLink(ev.location)
            ? <a href={ev.location.trim()} target="_blank" rel="noopener noreferrer" style={{ color: 'var(--tc)' }}>Join the call {'\u2197'}</a>
            : <>{'\uD83D\uDCCD'} {ev.location}</>}</div>}
          {ev.chapters && <div style={{ ...small, marginTop: 4 }}>Reading: <span style={{ color: 'var(--txM)' }}>{ev.chapters}</span></div>}
          {ev.notes && <div style={{ fontFamily: 'var(--hd)', fontSize: 14, color: 'var(--txM)', marginTop: 8, lineHeight: 1.55, whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' }}>{ev.notes}</div>}
          {isHost && ev.kind !== 'meeting' && ev.host_remind_at && !isPast && <div style={{ ...small, marginTop: 6 }}>{'\u23F0'} Reminder to hosts: {new Date(ev.host_remind_at).toLocaleString([], { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' })}{ev.host_reminder_sent_at ? ' (sent)' : ''}</div>}

          {ev.kind === 'meeting' && !isPast && <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', marginTop: 12 }}>
            {RSVP.map(([v, l]) => <button key={v} style={{ ...pill(mine === v), opacity: busyId === ev.id ? 0.6 : 1 }} disabled={busyId === ev.id} onClick={() => setMyRsvp(ev, v)} aria-pressed={mine === v}>{l}</button>)}
          </div>}
          {ev.kind === 'meeting' && (going.length > 0 || maybe.length > 0) && <div style={{ marginTop: 8 }}>
            <button style={linkBtn} onClick={() => setOpenGuests(openGuests === ev.id ? null : ev.id)}>
              {going.length} going{maybe.length ? ` \u00B7 ${maybe.length} maybe` : ''} {openGuests === ev.id ? '\u25B4' : '\u25BE'}
            </button>
            {openGuests === ev.id && <div style={{ ...small, lineHeight: 1.7 }}>
              {going.length > 0 && <div><strong style={{ color: 'var(--txM)' }}>Going:</strong> {going.map(r => memberName(r.member_id)).join(', ')}</div>}
              {maybe.length > 0 && <div><strong style={{ color: 'var(--txM)' }}>Maybe:</strong> {maybe.map(r => memberName(r.member_id)).join(', ')}</div>}
            </div>}
          </div>}

          <div style={{ display: 'flex', gap: 16, flexWrap: 'wrap', marginTop: 10 }}>
            {ev.kind === 'meeting' && !isPast && <button style={linkBtn} onClick={() => downloadIcs(ev)}>+ Add to my calendar</button>}
            {isHost && !isPast && <button style={linkBtn} onClick={() => openEdit(ev)}>Edit</button>}
            {isHost && (confirmDel === ev.id
              ? <span style={{ ...small, display: 'inline-flex', gap: 8, alignItems: 'center' }}>Delete for everyone?
                  <button style={{ ...linkBtn, color: '#A0603E' }} disabled={busyId === ev.id} onClick={() => remove(ev)}>{busyId === ev.id ? '\u2026' : 'Yes'}</button>
                  <button style={linkBtn} onClick={() => setConfirmDel(null)}>Cancel</button></span>
              : <button style={linkBtn} onClick={() => setConfirmDel(ev.id)}>Delete</button>)}
          </div>
        </div>
      </div>
    )
  }

  // ── month grid ──
  const todayKey = localDate(new Date())
  const byDay = {}
  for (const ev of events) {
    const k = localDate(new Date(ev.starts_at))
    ;(byDay[k] = byDay[k] || []).push(ev)
  }
  const year = cursor.getFullYear(), month = cursor.getMonth()
  const offset = new Date(year, month, 1).getDay()
  const daysInMonth = new Date(year, month + 1, 0).getDate()
  const cellCount = Math.ceil((offset + daysInMonth) / 7) * 7
  const cells = Array.from({ length: cellCount }, (_, i) => {
    const day = i - offset + 1
    return day >= 1 && day <= daysInMonth ? day : null
  })
  const goMonth = delta => setCursor(new Date(year, month + delta, 1))
  const goToday = () => { const d = new Date(); setCursor(new Date(d.getFullYear(), d.getMonth(), 1)); setSelected(localDate(d)) }
  const selectedDate = new Date(`${selected}T12:00`)
  const selectedEvents = byDay[selected] || []
  const navBtn = { fontFamily: 'var(--ui)', fontSize: 20, lineHeight: 1, color: 'var(--tc)', background: 'none', border: 'none', cursor: 'pointer', padding: '4px 10px' }
  const segBtn = active => ({ fontFamily: 'var(--ui)', fontSize: 11, fontWeight: 700, padding: '6px 14px', border: 'none', borderRadius: 8, cursor: 'pointer', background: active ? 'var(--sf)' : 'transparent', color: active ? 'var(--ink)' : 'var(--txD)', boxShadow: active ? '0 1px 3px rgba(0,0,0,0.12)' : 'none' })

  const monthView = (
    <div>
      <div style={{ background: 'var(--sf)', border: '1px solid var(--bd)', borderRadius: 16, padding: '16px 14px 10px', marginBottom: 20 }}>
        <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', padding: '0 6px 12px' }}>
          <div style={{ fontFamily: 'var(--hd)', fontSize: 22, fontWeight: 600, color: 'var(--ink)' }}>
            {cursor.toLocaleDateString([], { month: 'long' })} <span style={{ color: 'var(--tc)' }}>{year}</span>
          </div>
          <div style={{ display: 'flex', alignItems: 'center' }}>
            <button style={navBtn} onClick={() => goMonth(-1)} aria-label="Previous month">{'‹'}</button>
            <button style={{ ...navBtn, fontSize: 12, fontWeight: 700 }} onClick={goToday}>Today</button>
            <button style={navBtn} onClick={() => goMonth(1)} aria-label="Next month">{'›'}</button>
          </div>
        </div>
        <div style={{ display: 'grid', gridTemplateColumns: 'repeat(7, 1fr)', borderBottom: '1px solid var(--bd)', paddingBottom: 6, marginBottom: 4 }}>
          {WEEKDAYS.map((w, i) => <div key={i} style={{ textAlign: 'center', fontFamily: 'var(--ui)', fontSize: 10, fontWeight: 700, color: i === 0 || i === 6 ? 'var(--txD)' : 'var(--txM)' }}>{w}</div>)}
        </div>
        <div style={{ display: 'grid', gridTemplateColumns: 'repeat(7, 1fr)', rowGap: 2 }}>
          {cells.map((day, i) => {
            if (!day) return <div key={i} />
            const key = `${year}-${pad(month + 1)}-${pad(day)}`
            const evs = byDay[key] || []
            const isToday = key === todayKey
            const isSel = key === selected
            const label = `${new Date(year, month, day).toLocaleDateString([], { weekday: 'long', month: 'long', day: 'numeric' })}${evs.length ? `, ${evs.length} ${evs.length === 1 ? 'entry' : 'entries'}` : ''}`
            return (
              <button key={i} onClick={() => setSelected(key)} aria-label={label} aria-pressed={isSel}
                style={{ background: 'none', border: 'none', borderTop: i >= 7 ? '1px solid var(--bd)' : 'none', padding: '6px 0 4px', cursor: 'pointer', display: 'flex', flexDirection: 'column', alignItems: 'center', minHeight: 50 }}>
                <span style={{
                  width: 30, height: 30, borderRadius: '50%', display: 'flex', alignItems: 'center', justifyContent: 'center',
                  fontFamily: 'var(--ui)', fontSize: 15, fontWeight: isToday || isSel ? 700 : 500,
                  background: isSel ? (isToday ? 'var(--tc)' : 'var(--ink)') : 'transparent',
                  color: isSel ? '#FFF' : isToday ? 'var(--tc)' : 'var(--ink)',
                }}>{day}</span>
                <span style={{ display: 'flex', gap: 3, height: 6, marginTop: 3 }} aria-hidden="true">
                  {evs.slice(0, 3).map(ev => <span key={ev.id} style={{ width: 5, height: 5, borderRadius: '50%', background: KIND_DOT[ev.kind] || 'var(--tc)' }} />)}
                </span>
              </button>
            )
          })}
        </div>
        <div style={{ display: 'flex', gap: 14, justifyContent: 'center', paddingTop: 10, borderTop: '1px solid var(--bd)', marginTop: 4 }}>
          {Object.entries(KINDS).filter(([k]) => isHost || k !== 'reminder').map(([k, v]) => (
            <span key={k} style={{ ...small, fontSize: 11, display: 'inline-flex', alignItems: 'center', gap: 5 }}>
              <span style={{ width: 6, height: 6, borderRadius: '50%', background: KIND_DOT[k] }} />{v.label}
            </span>
          ))}
        </div>
      </div>

      <div style={{ display: 'flex', alignItems: 'baseline', justifyContent: 'space-between', gap: 12, marginBottom: 12 }}>
        <div style={{ fontFamily: 'var(--ui)', fontSize: 11, fontWeight: 700, letterSpacing: 2, textTransform: 'uppercase', color: selected === todayKey ? 'var(--tc)' : 'var(--txD)' }}>
          {selected === todayKey ? 'Today · ' : ''}{selectedDate.toLocaleDateString([], { weekday: 'long', month: 'long', day: 'numeric' })}
        </div>
        {isHost && !form && selected >= todayKey && <button style={linkBtn} onClick={() => { setForm(blankForm(club, selected)); setFormError('') }}>+ Add on this day</button>}
      </div>
      {selectedEvents.length
        ? selectedEvents.map(ev => renderEvent(ev, new Date(ev.starts_at).getTime() + PAST_GRACE_MS < now))
        : <div style={{ ...small, padding: '18px 0 8px' }}>{events.length === 0
            ? (isHost ? 'Nothing scheduled yet. Pick a day and add a meeting, an announcement to send, or a private reminder.' : 'When the host schedules a meeting, it’ll show up here.')
            : 'Nothing on this day.'}</div>}
      {selectedEvents.length === 0 && upcoming.length > 0 && <div style={{ marginTop: 18 }}>
        <div style={{ ...small, fontSize: 11, fontWeight: 700, letterSpacing: 2, textTransform: 'uppercase', marginBottom: 10 }}>Next up</div>
        {renderEvent(upcoming[0], false)}
      </div>}
    </div>
  )

  const f = form
  return (
    <div style={{ maxWidth: 680, paddingBottom: 80 }}>
      <div style={{ display: 'flex', alignItems: 'baseline', justifyContent: 'space-between', gap: 12, marginBottom: 20 }}>
        <div style={{ fontFamily: 'var(--hd)', fontSize: 26, fontWeight: 600, color: 'var(--ink)' }}>Calendar</div>
        <div style={{ display: 'flex', alignItems: 'center', gap: 12 }}>
          <div role="group" aria-label="Calendar view" style={{ display: 'inline-flex', background: 'var(--sf2)', borderRadius: 10, padding: 3 }}>
            <button style={segBtn(mode === 'month')} aria-pressed={mode === 'month'} onClick={() => setMode('month')}>Month</button>
            <button style={segBtn(mode === 'list')} aria-pressed={mode === 'list'} onClick={() => setMode('list')}>List</button>
          </div>
          {isHost && !f && <button style={primary} onClick={() => { setForm(blankForm(club, mode === 'month' ? selected : null)); setFormError('') }}>+ Add</button>}
        </div>
      </div>

      {isHost && f && <div style={{ background: 'var(--sf)', border: '1.5px solid var(--tc)', borderRadius: 16, padding: '22px 22px 6px', marginBottom: 24 }}>
        <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', marginBottom: 8 }}>
          {Object.entries(KINDS).map(([v, k]) => <button key={v} style={pill(f.kind === v)} disabled={!!f.id} onClick={() => setForm({ ...f, kind: v })} aria-pressed={f.kind === v}>{k.icon} {k.label}</button>)}
        </div>
        <div style={{ ...small, marginBottom: 18 }}>{KINDS[f.kind].hint}</div>

        <label className="field-label" htmlFor="ev-title">Title</label>
        <input id="ev-title" className="field-input" maxLength={120} value={f.title} onChange={e => setForm({ ...f, title: e.target.value })}
          placeholder={f.kind === 'meeting' ? 'e.g. Chapters 1\u20135 discussion' : f.kind === 'announcement' ? 'e.g. Reveal next month\u2019s book' : 'e.g. Send the next-book poll'} />

        <div style={{ display: 'flex', gap: 12, flexWrap: 'wrap' }}>
          <div style={{ flex: '1 1 150px' }}>
            <label className="field-label" htmlFor="ev-date">Date</label>
            <input id="ev-date" className="field-input" type="date" value={f.date} onChange={e => setForm({ ...f, date: e.target.value })} />
          </div>
          <div style={{ flex: '1 1 110px' }}>
            <label className="field-label" htmlFor="ev-start">{f.kind === 'meeting' ? 'Starts' : 'Time'}</label>
            <input id="ev-start" className="field-input" type="time" value={f.start} onChange={e => setForm({ ...f, start: e.target.value })} />
          </div>
          {f.kind === 'meeting' && <div style={{ flex: '1 1 110px' }}>
            <label className="field-label" htmlFor="ev-end">Ends (optional)</label>
            <input id="ev-end" className="field-input" type="time" value={f.end} onChange={e => setForm({ ...f, end: e.target.value })} />
          </div>}
        </div>

        {f.kind === 'meeting' ? <>
          <label className="field-label" htmlFor="ev-loc">Where</label>
          <input id="ev-loc" className="field-input" maxLength={300} value={f.location} onChange={e => setForm({ ...f, location: e.target.value })} placeholder="Video call link or a place" />
          <label className="field-label" htmlFor="ev-ch">Reading (optional)</label>
          <input id="ev-ch" className="field-input" maxLength={120} value={f.chapters} onChange={e => setForm({ ...f, chapters: e.target.value })} placeholder={'e.g. Chapters 1\u20135'} />
          <label style={{ ...small, display: 'flex', gap: 8, alignItems: 'center', marginBottom: 20, cursor: 'pointer', color: 'var(--txM)' }}>
            <input type="checkbox" checked={f.remindMembers} onChange={e => setForm({ ...f, remindMembers: e.target.checked })} />
            Remind members the day before (notification + email)
          </label>
        </> : <>
          <label className="field-label" htmlFor="ev-lead">Remind {f.kind === 'reminder' ? 'me' : 'me to send it'}</label>
          <select id="ev-lead" className="field-input" value={f.lead} onChange={e => setForm({ ...f, lead: e.target.value })}>
            {LEAD.map(([v, l]) => <option key={v} value={v}>{l}</option>)}
          </select>
        </>}

        <label className="field-label" htmlFor="ev-notes">Notes (optional)</label>
        <textarea id="ev-notes" className="field-input" rows={3} maxLength={2000} value={f.notes} onChange={e => setForm({ ...f, notes: e.target.value })}
          placeholder={f.kind === 'reminder' ? 'Only hosts see this.' : 'Anything members should know.'} style={{ resize: 'vertical' }} />

        {formError && <div role="alert" style={{ ...small, color: '#A0603E', marginTop: -12, marginBottom: 14 }}>{formError}</div>}
        <div style={{ display: 'flex', gap: 10, marginBottom: 16 }}>
          <button style={{ ...primary, opacity: saving ? 0.6 : 1 }} disabled={saving} onClick={save}>{saving ? 'Saving\u2026' : f.id ? 'Save changes' : 'Add to calendar'}</button>
          <button style={secondary} disabled={saving} onClick={() => { setForm(null); setFormError('') }}>Cancel</button>
        </div>
      </div>}

      {loading ? <div style={small}>Loading{'\u2026'}</div>
        : loadError ? <div role="alert" style={{ ...small, color: '#A0603E' }}>{loadError}</div>
        : mode === 'month' ? monthView
        : <>
          {upcoming.length === 0 && <div style={{ ...card, display: 'block', textAlign: 'center', padding: '32px 24px' }}>
            <div style={{ fontFamily: 'var(--hd)', fontSize: 18, color: 'var(--ink)', marginBottom: 6 }}>Nothing scheduled yet</div>
            <div style={small}>{isHost ? 'Add your next meeting, an announcement to send, or a private reminder.' : 'When the host schedules a meeting, it\u2019ll show up here.'}</div>
          </div>}
          {upcoming.map(ev => renderEvent(ev, false))}
          {past.length > 0 && <div style={{ marginTop: 24 }}>
            <button style={linkBtn} onClick={() => setShowPast(p => !p)}>{showPast ? 'Hide' : 'Show'} past ({past.length})</button>
            {showPast && <div style={{ marginTop: 12 }}>{past.map(ev => renderEvent(ev, true))}</div>}
          </div>}
        </>}
    </div>
  )
}
