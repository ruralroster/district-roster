import { useCallback, useEffect, useState } from 'react';
import { CircleCheckBig } from 'lucide-react';
import { supabase } from './supabase';
import { toLocalDateStr, formatShiftTime } from './dateUtils';
import { siteHues, siteStyle } from './siteColours';

// Jobs to review: shifts at an officer's sites that started while still
// open. Saying who did each one, or why nobody did (record_shift_outcome),
// is what lets Insights count every vacancy, which is the business case.
// It used to sit at the top of Calendar; it has its own tab now so it
// doesn't stand between an officer and their upcoming shifts. Nobody is
// emailed.
export const OUTCOMES = [
  ['rostered_locally', 'A local doctor was rostered on Rstar'],
  ['agency', 'An agency or locum did it'],
  ['outside_app', 'Filled some other way'],
  ['went_unfilled', 'Nobody covered it: we ran short'],
  ['service_closed', 'The service closed'],
  ['not_needed', "It wasn't needed after all"],
];

// Shifts up to this many days back are asked about.
const OUTCOME_LOOKBACK_DAYS = 60;

// The shifts still waiting for an answer, for the tab's count and the
// list. Reloads when reloadKey changes.
export function useJobsToReview(districtId, officerSiteIds, reloadKey = 0) {
  const [shifts, setShifts] = useState([]);
  const [error, setError] = useState('');

  const load = useCallback(async () => {
    if (!districtId || !officerSiteIds.size) {
      setShifts([]);
      return;
    }
    const from = new Date();
    from.setDate(from.getDate() - OUTCOME_LOOKBACK_DAYS);
    const { data, error } = await supabase
      .from('district_notices')
      .select('notice_id, site_id, shift_date, start_time, end_time, title')
      .eq('district_id', districtId)
      .eq('status', 'open')
      .neq('source', 'roster_shift')
      .in('site_id', [...officerSiteIds])
      .gte('shift_date', toLocalDateStr(from))
      .lte('shift_date', toLocalDateStr(new Date()))
      .order('shift_date')
      .order('start_time');
    setError(error ? error.message : '');
    const now = new Date();
    setShifts((data ?? []).filter((n) => new Date(`${n.shift_date}T${n.start_time}`) <= now));
  }, [districtId, officerSiteIds]);

  useEffect(() => {
    load();
  }, [load, reloadKey]);

  return { shifts, error, reload: load };
}

export default function Review({ districtId, officerSiteIds, sites, review }) {
  const { shifts, error: loadError, reload } = review;
  const [doctors, setDoctors] = useState([]);
  const [choice, setChoice] = useState({});
  const [error, setError] = useState('');
  const [savedCount, setSavedCount] = useState(0);
  const hues = siteHues(sites);

  useEffect(() => {
    supabase
      .from('district_doctors')
      .select('doctor_id, name')
      .eq('district_id', districtId)
      .eq('active', true)
      .order('name')
      .then(({ data }) => setDoctors(data ?? []));
  }, [districtId, officerSiteIds]);

  async function record(n) {
    const value = choice[n.notice_id];
    setError('');
    const [outcome, doctorId] = value.startsWith('doctor:') ? ['filled', value.slice(7)] : [value, null];
    const { error } = await supabase.rpc('record_shift_outcome', { p_notice_id: n.notice_id, p_outcome: outcome, p_doctor_id: doctorId });
    if (error) return setError(error.message);
    setSavedCount((c) => c + 1);
    reload();
  }

  const siteName = (id) => sites.find((s) => s.site_id === id)?.name ?? '';

  return (
    <div className="stack">
      <div className="page-head">
        <h2>Jobs to review</h2>
        <p className="muted">
          Shifts at your sites that started while still open on DR App. Say who did each one, or why nobody did. Insights
          counts every vacancy, so this is what shows the district what DR App filled and what went to agency. Nobody is
          emailed.
        </p>
      </div>

      {shifts.length === 0 ? (
        <div className="card empty-state">
          <CircleCheckBig size={36} aria-hidden="true" />
          <h3>All caught up</h3>
          <p className="muted small">
            {savedCount > 0 ? 'Thanks, every shift has an answer now.' : 'Nothing to review. Shifts land here once they start while still open.'}
          </p>
        </div>
      ) : (
        <ul className="review-list">
          {shifts.map((n) => (
            <li key={n.notice_id} className="card review-item site-stripe" style={siteStyle(hues, n.site_id)}>
              <div className="review-when">
                <strong className="site-name">{siteName(n.site_id)}</strong>
                <span>
                  {new Date(`${n.shift_date}T00:00`).toLocaleDateString('en-AU', { weekday: 'short', day: 'numeric', month: 'short' })}
                  {' · '}
                  {n.title && `${n.title} `}{formatShiftTime(n.start_time, n.end_time)}
                </span>
              </div>
              <div className="review-answer">
                <select
                  value={choice[n.notice_id] ?? ''}
                  onChange={(e) => setChoice((c) => ({ ...c, [n.notice_id]: e.target.value }))}
                  aria-label="What happened"
                >
                  <option value="">What happened…</option>
                  <optgroup label="Done by a doctor on DR App">
                    {doctors.map((d) => (
                      <option key={d.doctor_id} value={`doctor:${d.doctor_id}`}>{d.name}</option>
                    ))}
                  </optgroup>
                  <optgroup label="Otherwise">
                    {OUTCOMES.map(([k, label]) => (
                      <option key={k} value={k}>{label}</option>
                    ))}
                  </optgroup>
                </select>
                <button disabled={!choice[n.notice_id]} onClick={() => record(n)}>Save</button>
              </div>
            </li>
          ))}
        </ul>
      )}
      {(error || loadError) && <p className="error">{error || loadError}</p>}
    </div>
  );
}
