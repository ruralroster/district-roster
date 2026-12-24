import { useCallback, useEffect, useState } from 'react';
import { supabase, appUrl, LEVELS, LEVEL_LABEL } from './supabase';
import SkillPicker from './SkillPicker';

// "Yarrabah", "Yarrabah and Atherton", "Atherton, Mareeba and Yarrabah".
const listOf = (names) => (names.length <= 1 ? names.join('') : `${names.slice(0, -1).join(', ')} and ${names[names.length - 1]}`);

const emptyInvite = { name: '', email: '', homeSiteId: '', skills: ['Emergency'] };

// limitToSites (a Set of site ids, for an officer who isn't a super admin):
// only the doctors who work at those sites (home site or a site they've
// ticked) and those sites' officers. sites: the sites they can pick from;
// allSites: every site, for names.
export default function Doctors({ districtId, sites, allSites = sites, limitToSites = null }) {
  const [doctors, setDoctors] = useState([]);
  const [invite, setInvite] = useState(emptyInvite);
  const [officerInvite, setOfficerInvite] = useState({ name: '', email: '', siteIds: [] });
  const [officerError, setOfficerError] = useState('');
  const [officerMessage, setOfficerMessage] = useState('');
  // Add site beside an officer: { email, pending, siteId } while it's open.
  const [addingSite, setAddingSite] = useState(null);
  // Remove beside an officer with more than one site: { email, siteId }.
  const [removing, setRemoving] = useState(null);
  const [message, setMessage] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  // Officers named (e.g. by the v3 import) who have no login yet.
  const [pendingOfficers, setPendingOfficers] = useState([]);
  // Officers with a login: site_officers rows ({ site_id, email }).
  const [officers, setOfficers] = useState([]);
  const [bulkMessage, setBulkMessage] = useState('');
  const [bulkError, setBulkError] = useState('');
  // The one-time password just made: { name, email, tempPassword, mfaWasReset }.
  const [temp, setTemp] = useState(null);
  const siteName = (id) => allSites.find((s) => s.site_id === id)?.name ?? '';

  const load = useCallback(async () => {
    const { data, error } = await supabase
      .from('district_doctors')
      .select('*')
      .eq('district_id', districtId)
      .order('name');
    if (error) setError(error.message);
    setDoctors(data ?? []);
    const siteIds = sites.map((s) => s.site_id);
    const [{ data: pending }, { data: current }] = siteIds.length
      ? await Promise.all([
        supabase.from('site_officer_pending').select('site_id, email, name').in('site_id', siteIds).order('email'),
        supabase.from('site_officers').select('*').in('site_id', siteIds).order('email'),
      ])
      : [{ data: [] }, { data: [] }];
    setPendingOfficers(pending ?? []);
    setOfficers(current ?? []);
  }, [districtId, sites]);

  // An officer's own sites only (limitToSites); everyone for a super admin.
  const worksHere = (d) => !limitToSites || limitToSites.has(d.home_site_id) || (d.interested_site_ids || []).some((id) => limitToSites.has(id));
  const visibleDoctors = doctors.filter(worksHere);
  const uninvited = visibleDoctors.filter((d) => d.active && !d.user_id);
  const officerEmails = [...new Set(pendingOfficers.map((o) => o.email))];
  const currentOfficerEmails = [...new Set(officers.map((o) => o.email))];
  const officerName = (email) => officers.find((o) => o.email === email && o.name)?.name;
  const rstarSites = sites.filter((s) => s.department_id);

  // Invites doctors (by id) and officers (by email) already on the list.
  async function inviteExisting(doctorIds, emails, what) {
    if (!window.confirm(`Send ${what} an invite email to set a password? Anyone who already has a login (e.g. Rstar) is linked, and emailed to sign in with their Rstar password instead.`)) return;
    setBusy(true);
    setBulkError('');
    setBulkMessage('');
    const { data, error } = await supabase.functions.invoke('invite-district-doctor', {
      body: { districtId, doctorIds, officerEmails: emails, redirectTo: appUrl },
    });
    setBusy(false);
    const failure = error ? await functionError(error) : data?.error;
    if (failure) {
      setBulkError(failure);
      load();
      return;
    }
    const results = data.data.results;
    const invited = results.filter((r) => r.invited).length;
    const linked = results.filter((r) => r.linked).length;
    const failed = results.filter((r) => r.error);
    setBulkMessage(
      [
        invited && `${invited} invite${invited === 1 ? '' : 's'} sent.`,
        linked && `${linked} already had a login (e.g. Rstar) and ${linked === 1 ? 'was' : 'were'} linked, and emailed to sign in with their Rstar password.`,
      ].filter(Boolean).join(' ') || 'Nobody needed an invite.',
    );
    const notEmailed = results.filter((r) => r.linked && !r.emailed);
    if (notEmailed.length) failed.push(...notEmailed.map((r) => ({ email: r.email, error: "linked, but the email didn't send; tell them to use their Rstar password" })));
    if (failed.length) setBulkError(`Couldn't invite: ${failed.map((r) => `${r.email} (${r.error})`).join('; ')}`);
    load();
  }

  // Someone already on Rstar: tell them they have DR App now, and that
  // their Rstar email and password work here.
  async function sendRstarEmail(d) {
    if (!window.confirm(`Email ${d.name} that they now have DR App, and can sign in with their Rstar email and password?`)) return;
    setBusy(true);
    setBulkError('');
    setBulkMessage('');
    const { data, error } = await supabase.functions.invoke('invite-district-doctor', { body: { districtId, rstarDoctorIds: [d.doctor_id] } });
    setBusy(false);
    const failure = error ? await functionError(error) : data?.error ?? data?.data?.results?.find((r) => r.error)?.error;
    if (failure) setBulkError(`Couldn't email ${d.name}: ${failure}`);
    else setBulkMessage(`Emailed ${d.email}.`);
  }

  // For someone whose invite never came, or who's forgotten their password.
  // Compare with Rstar: doctors whose DR App email differs from the same
  // person's in a linked Rstar department (district_email_differences).
  const [emailDiffs, setEmailDiffs] = useState(null);
  async function compareWithRstar() {
    setBusy(true);
    const { data, error } = await supabase.rpc('district_email_differences', { p_district_id: districtId });
    setBusy(false);
    if (error) { setBulkError(error.message); return; }
    setEmailDiffs((data ?? []).filter((d) => !limitToSites || doctors.some((x) => x.doctor_id === d.doctor_id && worksHere(x))));
  }
  async function useRstarEmail(diff) {
    setBusy(true);
    const { data, error } = await supabase.functions.invoke('district-update-email', { body: { districtId, doctorId: diff.doctor_id, email: diff.rstar_email } });
    setBusy(false);
    const failure = error ? await functionError(error) : data?.error;
    if (failure) { setBulkError(`${diff.doctor_name}: ${failure}`); return; }
    setEmailDiffs((list) => list.filter((d) => d.doctor_id !== diff.doctor_id));
    load();
  }

  // Edit email: the new one everywhere, including their login (DR App and
  // Rstar), through district-update-email.
  async function editEmail(target, currentEmail, label, hasLogin) {
    const next = window.prompt(`New email for ${label}:`, currentEmail || '');
    if (next === null) return;
    const email = next.trim().toLowerCase();
    if (!email || email === (currentEmail || '').toLowerCase()) return;
    if (hasLogin && !window.confirm(`Change ${label}'s email to ${email}? It's their login too: from now on they sign in to DR App and Rstar with ${email}, and their password stays the same.`)) return;
    setBusy(true);
    setBulkError('');
    setBulkMessage('');
    const { data, error } = await supabase.functions.invoke('district-update-email', { body: { districtId, ...target, email } });
    setBusy(false);
    const failure = error ? await functionError(error) : data?.error;
    if (failure) {
      setBulkError(failure);
      window.alert(`Couldn't change the email: ${failure}`);
    } else {
      setBulkMessage(`${label}'s email is now ${email}${data?.data?.loginChanged ? ', and they sign in with it' : ''}.`);
    }
    load();
  }

  async function giveTempPassword(target, label, hasLogin) {
    const rstar = hasLogin ? `${label} already has a login. If they use Rstar, they can sign in here with their Rstar email and password, and don't need a new one.\n\n` : '';
    if (!window.confirm(`${rstar}Make a one-time password for ${label}? Their current password (if any) stops working straight away, and two-factor is turned off. They choose their own password when they sign in with it.`)) return;
    setBusy(true);
    setBulkError('');
    setBulkMessage('');
    const { data, error } = await supabase.functions.invoke('district-temp-password', { body: { districtId, ...target } });
    setBusy(false);
    const failure = error ? await functionError(error) : data?.error;
    // An alert, not just the banner at the top: the button may be far
    // down the page.
    if (failure) {
      setBulkError(failure);
      window.alert(`Couldn't make a one-time password for ${label}: ${failure}`);
    } else setTemp({ ...data.data, target });
    load();
  }

  useEffect(() => {
    load();
  }, [load]);

  // A new officer for a site: on the pending list, then invited as an
  // officer (not a doctor), so they only see the officer side.
  async function sendOfficerInvite(e) {
    e.preventDefault();
    const { name, siteIds } = officerInvite;
    const email = officerInvite.email.trim().toLowerCase();
    if (!siteIds.length) {
      setOfficerError('Tick at least one site.');
      return;
    }
    const where = listOf(siteIds.map(siteName));
    setBusy(true);
    setOfficerError('');
    setOfficerMessage('');
    let addError = null;
    for (const siteId of siteIds) {
      ({ error: addError } = await supabase.rpc('add_pending_site_officer', { p_site_id: siteId, p_email: email, p_name: name }));
      if (addError) break;
    }
    if (addError) {
      setBusy(false);
      setOfficerError(addError.message);
      return;
    }
    const { data, error } = await supabase.functions.invoke('invite-district-doctor', {
      body: { districtId, officerEmails: [email], redirectTo: appUrl },
    });
    setBusy(false);
    const failure = error ? await functionError(error) : data?.error ?? data?.data?.results?.find((r) => r.error)?.error;
    if (failure) {
      setOfficerError(`${failure}. They're under Officers not invited yet: try Invite there, or give them a one-time password.`);
      load();
      return;
    }
    const r = data?.data?.results?.[0];
    setOfficerMessage(r?.invited
      ? `Invite sent to ${email}. They become an officer of ${where} once they've set their password.`
      : `${email} already had a login (e.g. Rstar), so they're now an officer of ${where}${r?.emailed ? ' and have been emailed to sign in with it' : ", but the email didn't send: tell them to sign in with their Rstar email and password"}.`);
    setOfficerInvite({ name: '', email: '', siteIds: [] });
    load();
  }

  // Another site for an officer: straight away for one with a login (no
  // email), or added to the invite of one not invited yet.
  async function addSite() {
    const { email, pending, siteId } = addingSite;
    if (!siteId) return;
    setBusy(true);
    setBulkError('');
    setBulkMessage('');
    const { error } = pending
      ? await supabase.rpc('add_pending_site_officer', { p_site_id: siteId, p_email: email, p_name: null })
      : await supabase.rpc('add_officer_site', { p_site_id: siteId, p_email: email });
    setBusy(false);
    if (error) {
      setBulkError(error.message);
      return;
    }
    setBulkMessage(pending
      ? `${siteName(siteId)} added: ${email} becomes its officer when they've been invited and signed up.`
      : `${email} is now an officer of ${siteName(siteId)} too. Nobody was emailed.`);
    setAddingSite(null);
    load();
  }

  async function editOfficerName(email) {
    const name = window.prompt(`Name for ${email}:`, officerName(email) ?? '');
    if (name === null) return;
    setBusy(true);
    setBulkError('');
    setBulkMessage('');
    const { error } = await supabase.rpc('set_site_officer_name', { p_district_id: districtId, p_email: email, p_name: name });
    setBusy(false);
    if (error) setBulkError(error.message);
    load();
  }

  // Remove: from one site, or (siteId null) every site here. Their login
  // stays.
  async function removeOfficer(email, siteId, label) {
    const where = siteId ? siteName(siteId) : 'every site in this district';
    if (!window.confirm(`Remove ${label} as an officer of ${where}? They keep their login, but stop seeing the officer side for ${siteId ? 'that site' : 'these sites'}. If they're also an Rstar officer at a linked site, that's managed in Rstar.`)) return;
    setBusy(true);
    setBulkError('');
    setBulkMessage('');
    const { error } = await supabase.rpc('remove_site_officer', { p_district_id: districtId, p_email: email, p_site_id: siteId });
    setBusy(false);
    if (error) setBulkError(error.message);
    else setBulkMessage(`${label} is no longer an officer of ${where}.`);
    setRemoving(null);
    load();
  }

  // The Remove button: straight to the check for one site, or a choice of
  // site (or all of them) for more.
  const removeControl = (email, label, haveSites) => {
    if (removing?.email !== email) {
      return (
        <button
          className="secondary"
          disabled={busy}
          onClick={() => (haveSites.length === 1 ? removeOfficer(email, haveSites[0], label) : setRemoving({ email, siteId: '' }))}
        >
          Remove
        </button>
      );
    }
    return (
      <span className="inline">
        <select value={removing.siteId} onChange={(e) => setRemoving({ ...removing, siteId: e.target.value })} aria-label={`Site to remove ${label} from`}>
          <option value="">Pick</option>
          <option value="all">All their sites</option>
          {haveSites.map((id) => <option key={id} value={id}>{siteName(id)}</option>)}
        </select>
        <button disabled={busy || !removing.siteId} onClick={() => removeOfficer(email, removing.siteId === 'all' ? null : removing.siteId, label)}>Remove</button>
        <button className="secondary" onClick={() => setRemoving(null)}>Cancel</button>
      </span>
    );
  };

  // The Add site button, or the site picker once it's tapped. haveSites:
  // the sites they're already officer of.
  const addSiteControl = (email, pending, haveSites) => {
    const others = sites.filter((st) => !haveSites.includes(st.site_id));
    if (!others.length) return null;
    if (addingSite?.email !== email) {
      return (
        <button className="secondary" disabled={busy} onClick={() => setAddingSite({ email, pending, siteId: '' })}>
          Add site
        </button>
      );
    }
    return (
      <span className="inline">
        <select value={addingSite.siteId} onChange={(e) => setAddingSite({ ...addingSite, siteId: e.target.value })} aria-label={`Site to add for ${email}`}>
          <option value="">Pick a site</option>
          {others.map((st) => <option key={st.site_id} value={st.site_id}>{st.name}</option>)}
        </select>
        <button disabled={busy || !addingSite.siteId} onClick={addSite}>Add</button>
        <button className="secondary" onClick={() => setAddingSite(null)}>Cancel</button>
      </span>
    );
  };

  async function sendInvite(e) {
    e.preventDefault();
    setBusy(true);
    setError('');
    setMessage('');
    const { data, error } = await supabase.functions.invoke('invite-district-doctor', {
      body: { districtId, ...invite, redirectTo: appUrl },
    });
    setBusy(false);
    const failure = error ? await functionError(error) : data?.error;
    if (failure) {
      setError(failure);
      return;
    }
    setMessage(
      data.data.invited
        ? `Invite sent to ${invite.email}.`
        : data.data.emailed
          ? `${invite.email} already has a login (e.g. Rstar), so they've been emailed to sign in with their Rstar email and password.`
          : `${invite.email} already has a login (e.g. Rstar), but the email didn't send. Let them know they can sign in with their Rstar email and password.`,
    );
    setInvite(emptyInvite);
    load();
  }

  async function setActive(doctor, active) {
    update(doctor, { active });
  }

  async function update(doctor, changes) {
    setBulkError('');
    const { error } = await supabase.from('district_doctors').update(changes).eq('doctor_id', doctor.doctor_id);
    if (error) setBulkError(error.message);
    load();
  }

  return (
    <div className="stack">
      <div className="card">
        <h2>Doctors</h2>
        <div className="inline small">
          <button className="secondary" disabled={busy} onClick={compareWithRstar}>Compare emails with Rstar</button>
          <span className="muted">Finds doctors whose email here differs from Rstar's for the same person.</span>
        </div>
        {emailDiffs && (
          <div className="stack small">
            {emailDiffs.length === 0
              ? <p className="ok">Every doctor's email matches Rstar's (or they aren't on Rstar).</p>
              : emailDiffs.map((d) => (
                <div key={d.doctor_id} className="row">
                  <div>
                    <strong>{d.doctor_name}</strong>
                    <div className="muted">Here: {d.dr_app_email || 'none'} · Rstar ({d.rstar_department}): {d.rstar_email}</div>
                  </div>
                  <button disabled={busy} onClick={() => useRstarEmail(d)}>Use Rstar's</button>
                </div>
              ))}
            <button className="link" onClick={() => setEmailDiffs(null)}>Close</button>
          </div>
        )}
        {(uninvited.length > 0 || officerEmails.length > 0) && (
          <div className="inline small">
            <span>
              {uninvited.length > 0 && `${uninvited.length} doctor${uninvited.length === 1 ? '' : 's'}`}
              {uninvited.length > 0 && officerEmails.length > 0 && ' and '}
              {officerEmails.length > 0 && `${officerEmails.length} officer${officerEmails.length === 1 ? '' : 's'}`}
              {' '}not invited yet.
            </span>
            <button
              disabled={busy}
              onClick={() => inviteExisting(uninvited.map((d) => d.doctor_id), officerEmails, `${uninvited.length + officerEmails.length} people`)}
            >
              Invite everyone not invited yet
            </button>
          </div>
        )}
        {bulkError && <p className="error">{bulkError}</p>}
        {bulkMessage && <p className="ok">{bulkMessage}</p>}
        {temp && <TempPassword {...temp} districtId={districtId} onClose={() => setTemp(null)} />}
        {visibleDoctors.length === 0 && <p className="muted">{limitToSites ? 'No doctors work at your sites yet.' : 'No doctors yet.'}</p>}
        <ul className="rows">
          {visibleDoctors.map((d) => (
            <li key={d.doctor_id} className={d.active ? 'row' : 'row inactive'}>
              <div>
                <strong>{d.name}</strong>
                {!d.active && <span className="badge">Inactive</span>}
                {d.active && !d.user_id && <span className="badge">Not invited yet</span>}
                <div className="muted small">
                  {d.email}
                  {d.phone && ` · ${d.phone}`}
                  {d.home_site_id && ` · Home: ${siteName(d.home_site_id)}`}
                </div>
                <div className="small">{d.skills.join(', ')}</div>
              </div>
              <select value={d.level ?? 'consultant'} onChange={(e) => update(d, { level: e.target.value })} aria-label={`${d.name}'s level`}>
                {LEVELS.map((k) => (
                  <option key={k} value={k}>{LEVEL_LABEL[k]}</option>
                ))}
              </select>
              {d.active && !d.user_id && (
                <button className="secondary" disabled={busy} onClick={() => inviteExisting([d.doctor_id], [], d.name)}>
                  Invite
                </button>
              )}
              {d.active && d.user_id && (
                <button className="secondary" disabled={busy} onClick={() => sendRstarEmail(d)}>
                  Send Rstar login email
                </button>
              )}
              {d.active && (
                <button className="secondary" disabled={busy} onClick={() => giveTempPassword({ doctorId: d.doctor_id }, d.name, !!d.user_id)}>
                  One-time password
                </button>
              )}
              <button className="secondary" disabled={busy} onClick={() => editEmail({ doctorId: d.doctor_id }, d.email, d.name, !!d.user_id)}>
                Edit email
              </button>
              <button className="secondary" onClick={() => setActive(d, !d.active)}>
                {d.active ? 'Deactivate' : 'Reactivate'}
              </button>
            </li>
          ))}
        </ul>
      </div>

      <div className="card">
        <h2>Officers</h2>
        <p className="small muted">
          Rostering officers see only the officer side of DR App, not a doctor's.
          {rstarSites.length > 0 && ` ${rstarSites.map((s) => s.name).join(', ')} ${rstarSites.length === 1 ? 'is' : 'are'} linked to Rstar, so Rstar's officers there are officers here too and aren't listed.`}
        </p>
        {currentOfficerEmails.length === 0 && officerEmails.length === 0 && <p className="muted">No other officers yet.</p>}
        {currentOfficerEmails.length > 0 && (
          <ul className="rows">
            {currentOfficerEmails.map((email) => (
              <li key={email} className="row">
                <div>
                  <strong>{officerName(email) ?? email}</strong>
                  <div className="muted small">
                    {officerName(email) && `${email} · `}
                    {officers.filter((o) => o.email === email).map((o) => siteName(o.site_id)).join(', ')}
                  </div>
                </div>
                <button className="secondary" disabled={busy} onClick={() => editOfficerName(email)}>
                  {officerName(email) ? 'Edit name' : 'Add name'}
                </button>
                <button className="secondary" disabled={busy} onClick={() => editEmail({ officerEmail: email }, email, officerName(email) ?? email, true)}>
                  Edit email
                </button>
                <button className="secondary" disabled={busy} onClick={() => giveTempPassword({ officerEmail: email }, officerName(email) ?? email, true)}>
                  One-time password
                </button>
                {addSiteControl(email, false, officers.filter((o) => o.email === email).map((o) => o.site_id))}
                {removeControl(email, officerName(email) ?? email, officers.filter((o) => o.email === email).map((o) => o.site_id))}
              </li>
            ))}
          </ul>
        )}
        {officerEmails.length > 0 && (
          <>
            <h3>Not invited yet</h3>
            <p className="small muted">Named as officers (e.g. from v3) but with no login. Inviting them makes them officers of these sites when they sign up.</p>
            <ul className="rows">
              {officerEmails.map((email) => {
                const rows = pendingOfficers.filter((o) => o.email === email);
                return (
                  <li key={email} className="row">
                    <div>
                      <strong>{rows.find((o) => o.name)?.name ?? email}</strong>
                      <div className="muted small">{email} · {rows.map((o) => siteName(o.site_id)).join(', ')}</div>
                    </div>
                    <button className="secondary" disabled={busy} onClick={() => inviteExisting([], [email], rows.find((o) => o.name)?.name ?? email)}>
                      Invite
                    </button>
                    <button className="secondary" disabled={busy} onClick={() => giveTempPassword({ officerEmail: email }, rows.find((o) => o.name)?.name ?? email)}>
                      One-time password
                    </button>
                    <button className="secondary" disabled={busy} onClick={() => editEmail({ officerEmail: email }, email, rows.find((o) => o.name)?.name ?? email, false)}>
                      Edit email
                    </button>
                    {addSiteControl(email, true, rows.map((o) => o.site_id))}
                    {removeControl(email, rows.find((o) => o.name)?.name ?? email, rows.map((o) => o.site_id))}
                  </li>
                );
              })}
            </ul>
          </>
        )}
      </div>

      <form className="card stack" onSubmit={sendInvite}>
        <h2>Invite a doctor</h2>
        <label>
          Name
          <input value={invite.name} onChange={(e) => setInvite({ ...invite, name: e.target.value })} required />
        </label>
        <label>
          Email
          <input type="email" value={invite.email} onChange={(e) => setInvite({ ...invite, email: e.target.value })} required />
        </label>
        <label>
          Home site
          <select value={invite.homeSiteId} onChange={(e) => setInvite({ ...invite, homeSiteId: e.target.value })}>
            <option value="">None</option>
            {sites.map((s) => (
              <option key={s.site_id} value={s.site_id}>{s.name}</option>
            ))}
          </select>
        </label>
        <fieldset>
          <legend>Skills</legend>
          <SkillPicker value={invite.skills} onChange={(skills) => setInvite({ ...invite, skills })} />
        </fieldset>
        {error && <p className="error">{error}</p>}
        {message && <p className="ok">{message}</p>}
        <button type="submit" disabled={busy}>Send invite</button>
      </form>
      <form className="card stack" onSubmit={sendOfficerInvite}>
        <h2>Invite an officer</h2>
        <p className="small muted">A rostering officer for one or more sites. They get the officer side only (Calendar, To review, Swaps, Staff, Insights, Sites), not a doctor's, and aren't on the doctors list.</p>
        <label>
          Name
          <input value={officerInvite.name} onChange={(e) => setOfficerInvite({ ...officerInvite, name: e.target.value })} required />
        </label>
        <label>
          Email
          <input type="email" value={officerInvite.email} onChange={(e) => setOfficerInvite({ ...officerInvite, email: e.target.value })} required />
        </label>
        <fieldset>
          <legend>Officer for</legend>
          <div className="checks">
            {sites.map((st) => (
              <label key={st.site_id} className="check">
                <input
                  type="checkbox"
                  checked={officerInvite.siteIds.includes(st.site_id)}
                  onChange={(e) => setOfficerInvite({
                    ...officerInvite,
                    siteIds: e.target.checked
                      ? [...officerInvite.siteIds, st.site_id]
                      : officerInvite.siteIds.filter((id) => id !== st.site_id),
                  })}
                />
                {st.name}
              </label>
            ))}
          </div>
        </fieldset>
        {officerError && <p className="error">{officerError}</p>}
        {officerMessage && <p className="ok">{officerMessage}</p>}
        <button type="submit" disabled={busy}>Send officer invite</button>
      </form>
    </div>
  );
}

// Shown once: the officer passes it on, by email from ruralroster@gmail.com
// (district-temp-password's emailPassword), or by text or in person.
function TempPassword({ name, email, tempPassword, mfaWasReset, target, districtId, onClose }) {
  const [copied, setCopied] = useState(false);
  const [messageCopied, setMessageCopied] = useState(false);
  // The whole message, ready to paste into WhatsApp, SMS or anything else.
  const firstName = (name || '').split(/\s+/).filter((w) => w && !/^(Dr|Mr|Mrs|Ms|Prof)\.?$/i.test(w))[0] || '';
  const message = [
    `Hi${firstName ? ` ${firstName}` : ''}, here's your login for DR App:`,
    '',
    appUrl,
    `Email: ${email}`,
    `One-time password: ${tempPassword}`,
    '',
    "When you sign in with it, you'll be asked to choose your own password. It works in Rstar too.",
  ].join('\n');
  const canShare = typeof navigator !== 'undefined' && !!navigator.share;

  async function share() {
    try {
      await navigator.share({ text: message });
    } catch {
      // Cancelled, or not allowed: Copy message still works.
    }
  }

  async function copyMessage() {
    try {
      await navigator.clipboard.writeText(message);
      setMessageCopied(true);
    } catch {
      setMessageCopied(false);
    }
  }
  // null, 'sending', 'sent' or an error message.
  const [emailStatus, setEmailStatus] = useState(null);

  async function copy() {
    try {
      await navigator.clipboard.writeText(tempPassword);
      setCopied(true);
    } catch {
      setCopied(false);
    }
  }

  async function sendEmail() {
    setEmailStatus('sending');
    const { data, error } = await supabase.functions.invoke('district-temp-password', {
      body: { districtId, ...target, emailPassword: tempPassword },
    });
    const failure = error ? await functionError(error) : data?.error;
    setEmailStatus(failure || 'sent');
  }

  // A pop-up, so it shows wherever the button was pressed. Only Done
  // closes it: the password isn't shown again.
  return (
    <div className="dialog-backdrop">
      <div className="dialog card stack" role="dialog" aria-modal="true" aria-labelledby="temp-password-title">
      <h2 id="temp-password-title">One-time password</h2>
      <p>
        For <strong>{name ?? email}</strong> ({email}):
      </p>
      <p style={{ fontFamily: 'monospace', fontSize: '1.4rem', letterSpacing: '0.08em', margin: 0 }}>{tempPassword}</p>
      <pre className="small" style={{ whiteSpace: 'pre-wrap', margin: 0 }}>{message}</pre>
      <p className="small muted">
        It's shown only now. Email it to them (it's sent from ruralroster@gmail.com), or text or tell them.
        {mfaWasReset && ' Their two-factor was turned off; they can turn it back on in My profile.'}
      </p>
      {emailStatus === 'sent' && <p className="ok">Emailed to {email}.</p>}
      {emailStatus && emailStatus !== 'sent' && emailStatus !== 'sending' && (
        <p className="error">Couldn't send: {emailStatus}. Copy it and send it another way.</p>
      )}
      <div className="inline">
        {emailStatus !== 'sent' && (
          <button onClick={sendEmail} disabled={emailStatus === 'sending'}>
            {emailStatus === 'sending' ? 'Sending…' : 'Email it to them'}
          </button>
        )}
        {canShare && <button className="secondary" onClick={share}>Send by WhatsApp or text</button>}
        <button className="secondary" onClick={copyMessage}>{messageCopied ? 'Message copied' : 'Copy message'}</button>
        <button className="secondary" onClick={copy}>{copied ? 'Copied' : 'Copy password'}</button>
        <button className="secondary" onClick={onClose}>Done</button>
      </div>
      </div>
    </div>
  );
}

// supabase-js hides the function's own { error } body behind a generic
// message on non-2xx responses; dig it out so the officer sees the reason.
async function functionError(error) {
  try {
    const body = await error.context.json();
    return body.error ?? error.message;
  } catch {
    return error.message;
  }
}
