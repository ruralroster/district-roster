import { useCallback, useEffect, useState } from 'react';
import { ChevronLeft, ChevronRight, Plus, CalendarDays, List, Clock } from 'lucide-react';
import { supabase, SKILLS, POSITIONS, POSITION_LABEL, LEVEL_LABEL } from './supabase';
import { getMondayOfWeek, toLocalDateStr, isSameDate, formatShiftTime } from './dateUtils';
import BulkShifts from './BulkShifts';
import Sheet from './Sheet';
import { siteHues, siteStyle } from './siteColours';

// The Calendar is what DR App opens on. Two ways to look at it:
// - Upcoming (the default): this fortnight as day tiles, then the jobs
//   coming up, day by day, as cards. For a doctor that's their bookings,
//   applications, Rstar shifts and the open shifts they could do; for an
//   officer, their sites' shifts and who's applied.
// - Month: 4 weeks of square day tiles, coloured by status, with a legend
//   (the same look as roster-app's officer Calendar tab).
// Tapping a day or a job opens that day's shifts in a panel, where
// doctors apply and officers approve, fill, reopen and cancel.
const CALENDAR_WEEKS_SHOWN = 4;
// Upcoming starts with 4 weeks and grows 4 at a time.
const UPCOMING_WEEKS_STEP = 4;
const STRIP_WEEKS = 2;

const STATUS_STYLES = {
  officer: {
    none: { label: 'No district shifts' },
    open: { label: 'Open shift' },
    filled: { label: 'All filled' },
  },
  doctor: {
    none: { label: 'Nothing for you' },
    available: { label: "Shifts you can apply for, in the site's colour" },
    applied: { label: "You've applied" },
    booked: { label: "You're booked" },
    working: { label: 'Working (Rstar)' },
    off: { label: 'Not available' },
  },
};

const FILTERS = {
  doctor: [['all', 'All'], ['mine', 'My jobs'], ['open', 'Open to me']],
  officer: [['all', 'All'], ['open', 'Open'], ['filled', 'Filled']],
};

const addDays = (date, n) => {
  const d = new Date(date);
  d.setDate(d.getDate() + n);
  return d;
};

// "Today", "Tomorrow", or "Thursday 2 January".
function dayHeading(date, today) {
  if (isSameDate(date, today)) return 'Today';
  if (isSameDate(date, addDays(today, 1))) return 'Tomorrow';
  return date.toLocaleDateString('en-AU', { weekday: 'long', day: 'numeric', month: 'long' });
}

export default function Calendar({ districtId, sites, me, officerSiteIds, onChanged }) {
  const isOfficer = officerSiteIds.size > 0;
  // An officer who's also a district doctor (staff who do the rostering)
  // opens on Shifts for me; their last pick is remembered on this device.
  // Officers' sites load after this mounts, so the default is worked out
  // on each render rather than fixed in the initial state.
  const viewKey = `dr-calendar-view-${districtId}`;
  const [viewChoice, setViewChoice] = useState(() => {
    try { return localStorage.getItem(viewKey); } catch { return null; }
  });
  const setView = (v) => {
    setViewChoice(v);
    setFilter('all');
    try { localStorage.setItem(viewKey, v); } catch { /* just not remembered */ }
  };
  const view = !me ? 'officer' : !isOfficer ? 'doctor' : viewChoice === 'officer' ? 'officer' : 'doctor';
  // Upcoming or Month, remembered on this device.
  const [mode, setModeState] = useState(() => {
    try { return localStorage.getItem('dr-calendar-mode') === 'month' ? 'month' : 'upcoming'; } catch { return 'upcoming'; }
  });
  const setMode = (m) => {
    setModeState(m);
    try { localStorage.setItem('dr-calendar-mode', m); } catch { /* just not remembered */ }
  };
  const [filter, setFilter] = useState('all');
  const [weekStart, setWeekStart] = useState(() => getMondayOfWeek(new Date()));
  const [weeksAhead, setWeeksAhead] = useState(UPCOMING_WEEKS_STEP);
  // Shifts for me: every site you'd work at (DR App's point), or untick
  // Look across sites for your home site's only. On each time.
  const [acrossSites, setAcrossSites] = useState(true);
  const homeSiteId = me?.home_site_id ?? null;
  const [selectedDate, setSelectedDate] = useState(null);
  // Post shifts panel: null when closed, else the date to start on ('' for none).
  const [posting, setPosting] = useState(null);
  const [notices, setNotices] = useState([]);
  // Doctors see their own; officers their sites' (RLS).
  const [applications, setApplications] = useState([]);
  // Days the doctor has marked themselves unavailable ("2026-11-03").
  const [unavailable, setUnavailable] = useState(new Set());
  // Days the doctor's working (rostered, or working elsewhere, on
  // roster-app), blocked here, or on leave on roster-app (which doesn't
  // block): "2026-11-03" -> { working, off, on_leave }.
  const [dayStatusInfo, setDayStatusInfo] = useState(new Map());
  // For the doctor: notice_id -> { interested, problem } for open shifts
  // their skills fit. problem is why they can't do it (rest, unavailable).
  const [availability, setAvailability] = useState(new Map());
  const [doctors, setDoctors] = useState([]);
  const [shiftTypes, setShiftTypes] = useState([]);
  const [error, setError] = useState('');

  const today = new Date();
  today.setHours(0, 0, 0, 0);
  const thisMonday = getMondayOfWeek(today);

  // Month: 4 weeks from the week shown. Upcoming: from this Monday, as
  // many weeks as have been asked for.
  const firstDay = mode === 'month' ? weekStart : thisMonday;
  const dayCount = mode === 'month' ? CALENDAR_WEEKS_SHOWN * 7 : weeksAhead * 7;
  const days = [];
  for (let i = 0; i < dayCount; i++) days.push(addDays(firstDay, i));
  const weekCount = mode === 'month' ? CALENDAR_WEEKS_SHOWN : STRIP_WEEKS;
  const weeks = [];
  for (let w = 0; w < weekCount; w++) weeks.push(days.slice(w * 7, w * 7 + 7));
  const rangeStart = toLocalDateStr(days[0]);
  const rangeEnd = toLocalDateStr(days[days.length - 1]);

  const load = useCallback(async () => {
    const { data, error } = await supabase
      .from('district_notices')
      .select('*')
      .eq('district_id', districtId)
      .gte('shift_date', rangeStart)
      .lte('shift_date', rangeEnd)
      .neq('status', 'cancelled')
      // Hidden entries for roster-app shifts in the swap marketplace.
      .neq('source', 'roster_shift')
      .order('shift_date')
      .order('start_time');
    if (error) setError(error.message);
    setNotices(data ?? []);
    const ids = (data ?? []).map((n) => n.notice_id);
    const { data: apps } = ids.length
      ? await supabase.from('district_applications').select('*').in('notice_id', ids).order('created_at')
      : { data: [] };
    setApplications(apps ?? []);
    if (me) {
      const { data: days } = await supabase
        .from('district_unavailable_days')
        .select('date')
        .eq('doctor_id', me.doctor_id)
        .gte('date', rangeStart)
        .lte('date', rangeEnd);
      setUnavailable(new Set((days ?? []).map((d) => d.date)));
      const { data: avail } = await supabase.rpc('my_shift_availability', {
        p_district_id: districtId,
        p_from: rangeStart,
        p_to: rangeEnd,
      });
      setAvailability(new Map((avail ?? []).map((a) => [a.notice_id, a])));
      const { data: dayInfo } = await supabase.rpc('my_day_status', {
        p_district_id: districtId,
        p_from: rangeStart,
        p_to: rangeEnd,
      });
      setDayStatusInfo(new Map((dayInfo ?? []).map((d) => [d.day, d])));
    }
  }, [districtId, rangeStart, rangeEnd, me]);

  useEffect(() => {
    load();
  }, [load]);

  // After a change here, the Jobs to review count may change too (a
  // shift filled or cancelled after it started).
  const changed = () => {
    load();
    onChanged?.();
  };

  useEffect(() => {
    if (!isOfficer) return;
    supabase
      .from('district_doctors')
      .select('doctor_id, name, level')
      .eq('district_id', districtId)
      .eq('active', true)
      .order('name')
      .then(({ data }) => setDoctors(data ?? []));
    supabase
      .from('site_shift_types')
      .select('*')
      .in('site_id', [...officerSiteIds])
      .order('start_time')
      .order('name')
      .then(({ data }) => setShiftTypes(data ?? []));
  }, [districtId, isOfficer, officerSiteIds]);

  // My latest application for a notice, if any.
  const myApplication = (noticeId) =>
    me && applications.filter((a) => a.notice_id === noticeId && a.doctor_id === me.doctor_id).at(-1);

  // The notices this view is about: officers see their own sites'; doctors
  // see only open ones they can do (skills, a site they'd work at, rested,
  // not marked unavailable) at their home site, or every site they'd work
  // at when looking across sites, plus anything they've applied for or
  // are booked on.
  const canDo = (n) => n.status === 'open' && availability.has(n.notice_id) && !availability.get(n.notice_id).problem;
  const relevant = notices.filter((n) =>
    view === 'officer'
      ? officerSiteIds.has(n.site_id)
      : (canDo(n) && !!availability.get(n.notice_id)?.interested
         && (acrossSites || !homeSiteId || n.site_id === homeSiteId)) ||
        (me && n.filled_by_doctor_id === me.doctor_id) ||
        !!myApplication(n.notice_id),
  );

  // How a job stands for this view: 'booked', 'applied' or 'available'
  // for a doctor; 'open' or 'filled' for an officer.
  const jobState = (n) => {
    if (view === 'officer') return n.status === 'open' ? 'open' : 'filled';
    if (n.filled_by_doctor_id === me?.doctor_id) return 'booked';
    if (myApplication(n.notice_id)?.status === 'pending') return 'applied';
    return canDo(n) ? 'available' : 'past';
  };
  const pendingFor = (n) => applications.filter((a) => a.notice_id === n.notice_id && a.status === 'pending').length;
  const passesFilter = (n) => {
    const state = jobState(n);
    if (filter === 'mine') return state === 'booked' || state === 'applied';
    if (filter === 'open') return view === 'officer' ? state === 'open' : state === 'available';
    if (filter === 'filled') return state === 'filled';
    return state !== 'past';
  };

  function dayStatus(dateStr) {
    const list = relevant.filter((n) => n.shift_date === dateStr);
    const openCount = list.filter((n) => n.status === 'open').length;
    if (view === 'officer') {
      if (openCount > 0) return { status: 'open', count: openCount };
      return { status: list.length > 0 ? 'filled' : 'none', count: 0 };
    }
    const canCount = list.filter(canDo).length;
    if (list.some((n) => n.filled_by_doctor_id === me?.doctor_id)) return { status: 'booked', count: canCount };
    if (list.some((n) => myApplication(n.notice_id)?.status === 'pending')) return { status: 'applied', count: canCount };
    const info = dayStatusInfo.get(dateStr);
    if (info?.off || unavailable.has(dateStr)) return { status: 'off', count: 0 };
    // Rostered elsewhere: shifts the rest rules leave room for still show.
    if (canCount > 0) return { status: 'available', count: canCount };
    return { status: info?.working ? 'working' : 'none', count: 0 };
  }

  // The sites with shifts to show on a day, for its coloured dots: open
  // ones at an officer's sites, ones a doctor can do (or has) otherwise.
  const hues = siteHues(sites);
  const siteName = (id) => sites.find((s) => s.site_id === id)?.name ?? '';
  const daySites = (dateStr) => [
    ...new Set(
      relevant
        .filter((n) => n.shift_date === dateStr && (view === 'officer' ? n.status === 'open' : true))
        .map((n) => n.site_id),
    ),
  ];
  // A day with shifts a doctor can apply for takes the site's colour, or
  // stripes of each site's colour when there are several.
  const availableStyle = (dateStr) => {
    const ids = [...new Set(relevant.filter((n) => n.shift_date === dateStr && canDo(n)).map((n) => n.site_id))];
    const colour = (id) => `hsl(${hues.get(id) ?? 210} 60% 50%)`;
    if (ids.length === 1) return { background: colour(ids[0]), borderColor: colour(ids[0]) };
    const stripes = ids.map((id, i) => `${colour(id)} ${i * 8}px ${(i + 1) * 8}px`).join(', ');
    return { background: `repeating-linear-gradient(135deg, ${stripes})`, borderColor: 'transparent' };
  };
  const keySites = sites.filter((s) => relevant.some((n) => n.site_id === s.site_id));

  const styles = STATUS_STYLES[view];
  const shiftWeeks = (n) => setWeekStart(addDays(weekStart, n * 7));

  // From today on, for the summary and the list of upcoming jobs.
  const todayStr = toLocalDateStr(today);
  const ahead = relevant.filter((n) => n.shift_date >= todayStr);
  const summary =
    view === 'officer'
      ? [
          ['Open', ahead.filter((n) => n.status === 'open').length, 'open'],
          ['Applications', ahead.filter((n) => n.status === 'open').reduce((t, n) => t + pendingFor(n), 0), 'applied'],
          ['Filled', ahead.filter((n) => n.status === 'filled').length, 'filled'],
        ]
      : [
          ['Booked', ahead.filter((n) => jobState(n) === 'booked').length, 'booked'],
          ['Applied', ahead.filter((n) => jobState(n) === 'applied').length, 'applied'],
          ['Open to you', ahead.filter((n) => jobState(n) === 'available').length, 'available'],
        ];
  const nextJob = view === 'doctor' ? ahead.find((n) => jobState(n) === 'booked') : null;

  // The upcoming list: each day from today with a job (or, for a doctor,
  // an Rstar shift) that passes the filter.
  const agenda = days
    .filter((d) => d >= today)
    .map((d) => {
      const dateStr = toLocalDateStr(d);
      const jobs = relevant.filter((n) => n.shift_date === dateStr && passesFilter(n));
      const working = view === 'doctor' && filter !== 'open' ? dayStatusInfo.get(dateStr)?.working : null;
      return { date: d, dateStr, jobs, working };
    })
    .filter((d) => d.jobs.length > 0 || d.working);

  const dayTile = (date, compact) => {
    const dateStr = toLocalDateStr(date);
    const { status, count } = dayStatus(dateStr);
    const classes = ['cal-day', `cal-${status}`];
    if (compact) classes.push('compact');
    if (isSameDate(date, today)) classes.push('cal-today');
    if (date < today) classes.push('cal-past');
    if (selectedDate && isSameDate(date, selectedDate)) classes.push('cal-selected');
    return (
      <button
        key={dateStr}
        className={classes.join(' ')}
        style={status === 'available' ? availableStyle(dateStr) : undefined}
        title={[styles[status].label, count > 0 ? `${count} open` : null].filter(Boolean).join(' — ')}
        onClick={() => setSelectedDate(date)}
      >
        {compact && <span className="cal-weekday">{date.toLocaleDateString('en-AU', { weekday: 'narrow' })}</span>}
        {date.getDate() === 1 && !compact && (
          <span className="cal-month">{date.toLocaleDateString('en-AU', { month: 'short' })}</span>
        )}
        <span className="cal-date">{date.getDate()}</span>
        {count > 0 && <span className="cal-count">{count}</span>}
        <span className="cal-dots">
          {status !== 'available' && daySites(dateStr).slice(0, 6).map((id) => (
            <span key={id} className="site-dot" style={siteStyle(hues, id)} />
          ))}
        </span>
      </button>
    );
  };

  return (
    <div className="stack">
      <div className="page-head cal-head">
        <div>
          <h2>{view === 'officer' ? 'Your sites' : 'Your shifts'}</h2>
          <p className="muted small">
            {view === 'officer' ? 'District shifts posted for your sites.' : 'Your DR App jobs and open shifts you could pick up.'}
          </p>
        </div>
        <div className="inline">
          <div className="view-switch" role="group" aria-label="Show the calendar as">
            <button type="button" aria-pressed={mode === 'upcoming'} onClick={() => setMode('upcoming')}>
              <List size={16} aria-hidden="true" /> Upcoming
            </button>
            <button type="button" aria-pressed={mode === 'month'} onClick={() => setMode('month')}>
              <CalendarDays size={16} aria-hidden="true" /> Month
            </button>
          </div>
          {view === 'officer' && (
            <button className="post-button" onClick={() => setPosting(selectedDate ? toLocalDateStr(selectedDate) : '')}>
              <Plus size={18} aria-hidden="true" /> Post shifts
            </button>
          )}
        </div>
      </div>

      {isOfficer && me && (
        <div className="segmented">
          <button className={view === 'officer' ? 'active' : ''} onClick={() => setView('officer')}>My sites</button>
          <button className={view === 'doctor' ? 'active' : ''} onClick={() => setView('doctor')}>Shifts for me</button>
        </div>
      )}

      {view === 'doctor' && homeSiteId && (
        <label className="check">
          <input type="checkbox" checked={acrossSites} onChange={(e) => setAcrossSites(e.target.checked)} />
          Look across sites
          {!acrossSites && <span className="small muted">(showing {sites.find((x) => x.site_id === homeSiteId)?.name ?? 'your home site'} only)</span>}
        </label>
      )}

      {mode === 'upcoming' && nextJob && (
        <button className="next-job site-stripe" style={siteStyle(hues, nextJob.site_id)} onClick={() => setSelectedDate(new Date(`${nextJob.shift_date}T00:00`))}>
          <span className="next-job-label">Your next job</span>
          <span className="next-job-when">
            {dayHeading(new Date(`${nextJob.shift_date}T00:00`), today)} · {formatShiftTime(nextJob.start_time, nextJob.end_time)}
          </span>
          <span className="next-job-where">
            {siteName(nextJob.site_id)}{nextJob.title ? ` · ${nextJob.title}` : ''}
          </span>
        </button>
      )}

      {mode === 'upcoming' && (
        <div className="stat-row">
          {summary.map(([label, value, tone]) => (
            <div key={label} className={`stat stat-${tone}`}>
              <span className="stat-value">{value}</span>
              <span className="stat-label">{label}</span>
            </div>
          ))}
        </div>
      )}

      <div className={mode === 'upcoming' ? 'cal-card strip' : 'cal-card'}>
        {mode === 'month' ? (
          <div className="cal-header">
            <button className="cal-nav" onClick={() => shiftWeeks(-1)} aria-label="Previous week">
              <ChevronLeft size={24} />
            </button>
            <h3>
              {days[0].toLocaleDateString('en-AU', { day: 'numeric', month: 'short' })}
              {' – '}
              {days[days.length - 1].toLocaleDateString('en-AU', { day: 'numeric', month: 'short', year: 'numeric' })}
            </h3>
            <button className="cal-nav" onClick={() => shiftWeeks(1)} aria-label="Next week">
              <ChevronRight size={24} />
            </button>
          </div>
        ) : (
          <div className="cal-header">
            <h3>This fortnight</h3>
            <button className="link" onClick={() => setMode('month')}>Month view</button>
          </div>
        )}

        {mode === 'month' && (
          <div className="cal-grid cal-daynames">
            {['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'].map((d) => (
              <div key={d}>{d}</div>
            ))}
          </div>
        )}

        {weeks.map((week) => (
          <div key={toLocalDateStr(week[0])} className="cal-grid cal-week">
            {week.map((date) => dayTile(date, mode === 'upcoming'))}
          </div>
        ))}

        {mode === 'month' && (
          <div className="cal-legend">
            {Object.entries(styles).map(([key, style]) => (
              <div key={key}>
                <span className={`cal-swatch cal-${key}`} />
                {style.label}
              </div>
            ))}
            <div>
              <span className="cal-count static">2</span>
              Open shifts that day
            </div>
          </div>
        )}
        {keySites.length > 1 && (
          <div className="site-key">
            {keySites.map((s) => (
              <span key={s.site_id}>
                <span className="site-dot" style={siteStyle(hues, s.site_id)} />
                {s.name}
              </span>
            ))}
          </div>
        )}
        {error && <p className="error">{error}</p>}
      </div>

      {mode === 'upcoming' && (
        <section className="agenda" aria-label="Upcoming jobs">
          <div className="agenda-head">
            <h3>Coming up</h3>
            <div className="chips" role="group" aria-label="Show">
              {FILTERS[view].map(([key, label]) => (
                <button key={key} type="button" className={filter === key ? 'chip-button active' : 'chip-button'} aria-pressed={filter === key} onClick={() => setFilter(key)}>
                  {label}
                </button>
              ))}
            </div>
          </div>

          {agenda.length === 0 && (
            <div className="card empty-state">
              <CalendarDays size={32} aria-hidden="true" />
              <p className="muted small">
                {view === 'officer'
                  ? 'No district shifts at your sites in the next few weeks.'
                  : filter === 'mine'
                    ? "You've no DR App jobs in the next few weeks."
                    : 'No open shifts for you in the next few weeks. You\'ll be told when one comes up.'}
              </p>
            </div>
          )}

          {agenda.map(({ date, dateStr, jobs, working }) => (
            <div key={dateStr} className="agenda-day">
              <button className="agenda-date" onClick={() => setSelectedDate(date)}>
                <span>{dayHeading(date, today)}</span>
                {!isSameDate(date, today) && !isSameDate(date, addDays(today, 1)) ? null : (
                  <span className="muted small">{date.toLocaleDateString('en-AU', { weekday: 'short', day: 'numeric', month: 'short' })}</span>
                )}
              </button>
              <ul className="job-list">
                {working && (
                  <li>
                    <div className="job-card working">
                      <Clock size={16} aria-hidden="true" />
                      <span>Working on Rstar: {working}</span>
                    </div>
                  </li>
                )}
                {jobs.map((n) => {
                  const state = jobState(n);
                  const waiting = view === 'officer' && state === 'open' ? pendingFor(n) : 0;
                  return (
                    <li key={n.notice_id}>
                      <button className={`job-card site-stripe job-${state}`} style={siteStyle(hues, n.site_id)} onClick={() => setSelectedDate(date)}>
                        <span className="job-time">{formatShiftTime(n.start_time, n.end_time)}</span>
                        <span className="job-main">
                          <strong className="site-name">{siteName(n.site_id)}</strong>
                          <span className="muted small">
                            {[n.title, POSITION_LABEL[n.position] ?? 'Consultant', n.required_skill === 'Emergency' ? null : n.required_skill].filter(Boolean).join(' · ')}
                          </span>
                        </span>
                        <span className="job-tags">
                          {state === 'booked' && <span className="pill pill-booked">Booked</span>}
                          {state === 'applied' && <span className="pill pill-applied">Applied</span>}
                          {state === 'available' && <span className="pill pill-available">Apply</span>}
                          {state === 'open' && (
                            <span className="pill pill-open">{waiting > 0 ? `${waiting} applied` : 'Open'}</span>
                          )}
                          {state === 'filled' && (
                            <span className="pill pill-filled">
                              {doctors.find((d) => d.doctor_id === n.filled_by_doctor_id)?.name ?? 'Filled'}
                            </span>
                          )}
                          {n.service_disruption && n.status === 'open' && <span className="pill pill-danger">Service disruption</span>}
                        </span>
                      </button>
                    </li>
                  );
                })}
              </ul>
            </div>
          ))}

          <button className="secondary show-more" onClick={() => setWeeksAhead((w) => w + UPCOMING_WEEKS_STEP)}>
            Show {UPCOMING_WEEKS_STEP} more weeks
          </button>
        </section>
      )}

      {selectedDate && (
        <Sheet
          title={selectedDate.toLocaleDateString('en-AU', { weekday: 'long', day: 'numeric', month: 'long' })}
          onClose={() => setSelectedDate(null)}
        >
          <DayPanel
            date={selectedDate}
            notices={relevant.filter((n) => n.shift_date === toLocalDateStr(selectedDate))}
            applications={applications}
            availability={availability}
            unavailable={unavailable.has(toLocalDateStr(selectedDate))}
            dayInfo={dayStatusInfo.get(toLocalDateStr(selectedDate))}
            view={view}
            sites={sites}
            doctors={doctors}
            me={me}
            onChanged={changed}
            onPost={view === 'officer' ? () => { setPosting(toLocalDateStr(selectedDate)); setSelectedDate(null); } : null}
          />
        </Sheet>
      )}

      {posting !== null && (
        <Sheet title="Post shifts" subtitle="One at a time, or several from a message or spreadsheet." onClose={() => setPosting(null)} wide>
          <div className="stack">
            <PostShift
              sites={sites.filter((s) => officerSiteIds.has(s.site_id))}
              shiftTypes={shiftTypes}
              defaultDate={posting}
              onPosted={changed}
            />
            <BulkShifts sites={sites.filter((s) => officerSiteIds.has(s.site_id))} shiftTypes={shiftTypes} onPosted={changed} />
          </div>
        </Sheet>
      )}
    </div>
  );
}

// One day's shifts, in the panel that opens from the Calendar.
function DayPanel({ date, notices, applications, availability, unavailable, dayInfo, view, sites, doctors, me, onChanged, onPost }) {
  // Still open less than 3 weeks out: a locum might be needed (step 4).
  const locumBy = (() => {
    const d = new Date();
    d.setDate(d.getDate() + 21);
    return toLocalDateStr(d);
  })();
  const [error, setError] = useState('');
  // The shift whose Cancel was tapped: asks why first (for Insights).
  const [cancelling, setCancelling] = useState(null);
  const hues = siteHues(sites);
  const siteName = (id) => sites.find((s) => s.site_id === id)?.name ?? '';
  const doctorName = (id) => doctors.find((d) => d.doctor_id === id)?.name ?? (id === me?.doctor_id ? 'You' : 'A district doctor');

  async function update(notice, changes) {
    setError('');
    const { error } = await supabase.from('district_notices').update(changes).eq('notice_id', notice.notice_id);
    if (error) setError(error.message);
    onChanged();
  }

  async function setAvailable(available) {
    setError('');
    const dateStr = toLocalDateStr(date);
    const { error } = available
      ? await supabase.from('district_unavailable_days').delete().eq('doctor_id', me.doctor_id).eq('date', dateStr)
      : await supabase.from('district_unavailable_days').insert({ doctor_id: me.doctor_id, date: dateStr });
    if (error) setError(error.message);
    onChanged();
  }

  // Runs an application RPC, then refreshes.
  async function rpc(name, args) {
    setError('');
    const { error } = await supabase.rpc(name, args);
    if (error) setError(error.message);
    onChanged();
  }

  return (
    <div className="stack day-panel">
      {notices.length === 0 && <p className="muted">{view === 'officer' ? 'No district shifts at your sites.' : 'No shifts for you.'}</p>}
      <ul className="rows">
        {notices.map((n) => (
          <li key={n.notice_id} className="row site-stripe" style={siteStyle(hues, n.site_id)}>
            <div>
              <strong className="site-name">{siteName(n.site_id)}</strong> {n.title && `${n.title} `}{formatShiftTime(n.start_time, n.end_time)}
              <span className={n.status === 'open' ? 'badge open' : 'badge'}>
                {n.status === 'open' ? 'Open' : `Filled: ${doctorName(n.filled_by_doctor_id)}`}
              </span>
              {n.service_disruption && n.status === 'open' && (
                <span className="badge danger-badge">Service disruption</span>
              )}
              {view === 'officer' && n.status === 'open' && n.shift_date <= locumBy && (
                <span className="badge danger-badge">Locum might be required</span>
              )}
              <div className="muted small">
                {POSITION_LABEL[n.position] ?? 'Consultant'} · {n.required_skill === 'Emergency' ? 'Any doctor' : `Needs ${n.required_skill}`}
                {n.notes && ` · ${n.notes}`}
              </div>
              {view === 'doctor' && (
                <MyApplication notice={n} me={me} applications={applications} problem={availability.get(n.notice_id)?.problem} rpc={rpc} />
              )}
              {view === 'officer' && n.status === 'open' && (
                <Applicants notice={n} applications={applications} doctors={doctors} rpc={rpc} />
              )}
            </div>
            {view === 'officer' && (
              <div className="inline">
                {n.status === 'open' ? (
                  <select
                    value=""
                    onChange={(e) => e.target.value && update(n, { status: 'filled', filled_by_doctor_id: e.target.value })}
                  >
                    <option value="">Mark filled by…</option>
                    {doctors.map((d) => (
                      <option key={d.doctor_id} value={d.doctor_id}>{d.name}</option>
                    ))}
                  </select>
                ) : (
                  <button className="secondary" onClick={() => update(n, { status: 'open', filled_by_doctor_id: null })}>Reopen</button>
                )}
                <button className="link danger" onClick={() => setCancelling(n)}>
                  Cancel
                </button>
              </div>
            )}
          </li>
        ))}
      </ul>
      {cancelling && (
        <CancelShift
          notice={cancelling}
          siteName={siteName(cancelling.site_id)}
          onCancel={(reason) => {
            update(cancelling, { status: 'cancelled', cancel_reason: reason });
            setCancelling(null);
          }}
          onClose={() => setCancelling(null)}
        />
      )}
      {view === 'doctor' && dayInfo?.working && <p className="small">Working: {dayInfo.working}</p>}
      {view === 'doctor' && dayInfo?.on_leave && (
        <p className="small">{dayInfo.on_leave}: district shifts are still open to you.</p>
      )}
      {view === 'doctor' && me && (
        <div className="inline small">
          {unavailable ? (
            <>
              <span className="badge">You've marked this day unavailable</span>
              <button className="link" onClick={() => setAvailable(true)}>I'm available after all</button>
            </>
          ) : (
            <button className="secondary" onClick={() => setAvailable(false)}>I'm not available this day</button>
          )}
          <span className="muted">You won't be told about new shifts on days you're not available.</span>
        </div>
      )}
      {onPost && (
        <button className="secondary" onClick={onPost}>
          <Plus size={16} aria-hidden="true" /> Post a shift on this day
        </button>
      )}
      {error && <p className="error">{error}</p>}
    </div>
  );
}

// Doctor: apply (with an optional note), see where it's up to, withdraw.
const CANCEL_REASONS = [
  ['rostered_locally', 'A local doctor has been rostered on Rstar'],
  ['agency', 'An agency or locum is doing it'],
  ['outside_app', 'Filled some other way'],
  ['not_needed', 'No longer needed'],
  ['service_closed', 'The service is closing for it'],
];

// Why a shift is being cancelled: Insights counts each reason, so an LHD can
// see what went to agency or closed a service.
function CancelShift({ notice, siteName, onCancel, onClose }) {
  const [reason, setReason] = useState('');
  return (
    <div className="dialog-backdrop" onClick={onClose}>
      <div className="dialog card stack" role="dialog" aria-modal="true" aria-labelledby="cancel-shift-title" onClick={(e) => e.stopPropagation()}>
        <h2 id="cancel-shift-title">Cancel this shift?</h2>
        <p className="small muted">
          {siteName} · {notice.title ? `${notice.title} ` : ''}{formatShiftTime(notice.start_time, notice.end_time)}
        </p>
        <fieldset>
          <legend>Why?</legend>
          <div className="stack">
            {CANCEL_REASONS.map(([key, label]) => (
              <label key={key} className="check">
                <input type="radio" name="cancel-reason" value={key} checked={reason === key} onChange={() => setReason(key)} />
                {label}
              </label>
            ))}
          </div>
        </fieldset>
        <p className="small muted">A doctor on DR App doing it? Use Mark filled by instead, so it counts as filled.</p>
        <div className="inline">
          <button className="danger-fill" disabled={!reason} onClick={() => onCancel(reason)}>Cancel shift</button>
          <button className="secondary" onClick={onClose}>Keep it</button>
        </div>
      </div>
    </div>
  );
}

function MyApplication({ notice, me, applications, problem, rpc }) {
  const [applying, setApplying] = useState(false);
  const [note, setNote] = useState('');
  const mine = applications.filter((a) => a.notice_id === notice.notice_id && a.doctor_id === me?.doctor_id).at(-1);

  if (notice.filled_by_doctor_id === me?.doctor_id) return <span className="badge booked">You're booked</span>;
  if (mine?.status === 'pending') {
    return (
      <div className="inline small">
        <span className="badge applied">Applied</span>
        <button className="link" onClick={() => window.confirm('Withdraw your application?') && rpc('withdraw_application', { p_application_id: mine.application_id })}>
          Withdraw
        </button>
      </div>
    );
  }
  const before = mine && {
    declined: `Not this time${mine.decline_reason ? `: ${mine.decline_reason}` : ''}`,
    cancelled: 'Your booking was cancelled',
    withdrawn: 'You withdrew',
  }[mine.status];
  if (notice.status !== 'open') return before ? <div className="small muted">{before}</div> : null;
  if (problem) return <div className="small muted">Not for you: {problem}</div>;

  return (
    <div className="stack small">
      {before && <span className="muted">{before}</span>}
      {applying ? (
        <form
          className="inline"
          onSubmit={(e) => {
            e.preventDefault();
            rpc('apply_for_notice', { p_notice_id: notice.notice_id, p_note: note });
            setApplying(false);
            setNote('');
          }}
        >
          <input value={note} onChange={(e) => setNote(e.target.value)} placeholder="Note for the officer (optional)" />
          <button type="submit">Send application</button>
          <button type="button" className="link" onClick={() => setApplying(false)}>Cancel</button>
        </form>
      ) : (
        <div>
          <button onClick={() => setApplying(true)}>{before ? 'Apply again' : 'Apply'}</button>
        </div>
      )}
    </div>
  );
}

// Officer: who's applied for an open shift, to approve or decline.
function Applicants({ notice, applications, doctors, rpc }) {
  const waiting = applications.filter((a) => a.notice_id === notice.notice_id && a.status === 'pending');
  // From a roster-app card: the skills it needs for the role, and who's
  // known to hold one (staff there). Approving someone else asks first.
  const [cardSkills, setCardSkills] = useState({ skills: [], holders: [] });
  // Posted shifts can be linked to a roster-app offer too, so always ask.
  const fromCard = waiting.length > 0;
  useEffect(() => {
    if (!fromCard) return;
    supabase.rpc('district_card_skills', { p_notice_id: notice.notice_id }).then(({ data }) => {
      if (data) setCardSkills(data);
    });
  }, [fromCard, notice.notice_id]);

  if (!waiting.length) return <div className="small muted">No applications yet</div>;
  const doctorName = (id) => doctors.find((d) => d.doctor_id === id)?.name ?? 'A doctor';
  const needs = cardSkills.skills.join(' or ');
  const holds = (id) => cardSkills.holders.includes(id);
  function approve(a) {
    if (needs && !holds(a.doctor_id) &&
        !window.confirm(`This card needs ${needs}. Check ${doctorName(a.doctor_id)} has it. Approve them?`)) return;
    rpc('approve_application', { p_application_id: a.application_id });
  }
  return (
    <ul className="applicants small">
      {needs && <li className="muted">The Rstar card needs {needs}.</li>}
      {waiting.map((a) => (
        <li key={a.application_id}>
          <span className="badge applied">Applied</span>
          <strong>{doctorName(a.doctor_id)}</strong>
          <span className="muted">{LEVEL_LABEL[doctors.find((d) => d.doctor_id === a.doctor_id)?.level] ?? ''}</span>
          {needs && (holds(a.doctor_id)
            ? <span className="ok">Has {needs} on Rstar</span>
            : <span className="warn">Check they have {needs}</span>)}
          {a.note && <span className="muted">"{a.note}"</span>}
          <button onClick={() => approve(a)}>Approve</button>
          <button
            className="secondary"
            onClick={() => {
              const reason = window.prompt(`Decline ${doctorName(a.doctor_id)}? Add a reason for them if you like.`, '');
              if (reason !== null) rpc('decline_application', { p_application_id: a.application_id, p_reason: reason });
            }}
          >
            Decline
          </button>
        </li>
      ))}
    </ul>
  );
}

function PostShift({ sites, shiftTypes, defaultDate, onPosted }) {
  const blank = { site_id: '', shift_date: '', title: '', start_time: '08:00', end_time: '17:00', required_skill: 'Emergency', position: 'consultant', notes: '', service_disruption: false };
  const [form, setForm] = useState(blank);
  const [error, setError] = useState('');
  const [message, setMessage] = useState('');
  const [busy, setBusy] = useState(false);
  const set = (field) => (e) => setForm((f) => ({ ...f, [field]: e.target.value }));
  const siteId = form.site_id || (sites.length === 1 ? sites[0].site_id : '');
  const shiftDate = form.shift_date || defaultDate;
  const siteTypes = shiftTypes.filter((t) => t.site_id === siteId);
  // Picking a shift type fills in its times and skill.
  function pickType(e) {
    const type = siteTypes.find((t) => t.shift_type_id === e.target.value);
    setForm((f) =>
      type
        ? { ...f, title: type.name, start_time: type.start_time.slice(0, 5), end_time: type.end_time.slice(0, 5), required_skill: type.required_skill }
        : { ...f, title: '' },
    );
  }

  async function post(e) {
    e.preventDefault();
    setBusy(true);
    setError('');
    setMessage('');
    const { error } = await supabase.from('district_notices').insert({
      ...form,
      site_id: siteId,
      shift_date: shiftDate,
      title: form.title || null,
      notes: form.notes.trim() || null,
    });
    setBusy(false);
    if (error) {
      setError(error.message);
      return;
    }
    setMessage('Shift posted.');
    setForm(blank);
    onPosted();
  }

  return (
    <form className="card stack" onSubmit={post}>
      <h3>One shift</h3>
      <div className="form-grid">
        <label>
          Site
          <select value={siteId} onChange={set('site_id')} required>
            <option value="">Choose…</option>
            {sites.map((s) => (
              <option key={s.site_id} value={s.site_id}>{s.name}</option>
            ))}
          </select>
        </label>
        <label>
          Date
          <input type="date" value={shiftDate} onChange={set('shift_date')} required />
        </label>
        {siteTypes.length > 0 && (
          <label>
            Shift
            <select value={siteTypes.find((t) => t.name === form.title)?.shift_type_id ?? ''} onChange={pickType}>
              <option value="">Other times…</option>
              {siteTypes.map((t) => (
                <option key={t.shift_type_id} value={t.shift_type_id}>{t.name}</option>
              ))}
            </select>
          </label>
        )}
        <label>
          Start
          <input type="time" value={form.start_time} onChange={set('start_time')} required />
        </label>
        <label>
          Finish
          <input type="time" value={form.end_time} onChange={set('end_time')} required />
        </label>
        <label>
          Position
          <select value={form.position} onChange={set('position')}>
            {POSITIONS.map((k) => (
              <option key={k} value={k}>{POSITION_LABEL[k]}</option>
            ))}
          </select>
        </label>
        <label>
          Needs
          <select value={form.required_skill} onChange={set('required_skill')}>
            {SKILLS.map((s) => (
              <option key={s} value={s}>{s === 'Emergency' ? 'Any doctor' : s}</option>
            ))}
          </select>
        </label>
        <label>
          Notes
          <input value={form.notes} onChange={set('notes')} placeholder="Optional" />
        </label>
      </div>
      <label className="check">
        <input
          type="checkbox"
          checked={form.service_disruption}
          onChange={(e) => setForm((f) => ({ ...f, service_disruption: e.target.checked }))}
        />
        Service disruption: if nobody takes this shift, the service closes (for example, obstetrics goes on bypass)
      </label>
      <p className="muted small">A finish earlier than the start means it ends the next day; the same as the start, 24 hours.</p>
      {error && <p className="error">{error}</p>}
      {message && <p className="ok">{message}</p>}
      <button type="submit" disabled={busy}>Post shift</button>
    </form>
  );
}
