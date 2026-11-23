// Changes a doctor's or an officer's email from DR App's Staff tab, and
// keeps it the same everywhere it's stored: their login (auth.users, so
// they sign in with the new one, in DR App and Rstar alike), profiles,
// district_doctors, site_officers / site_officer_pending, and their Rstar
// staff rows. Changing only one of them would leave the login and the
// address on screen different, and their next sign-in would fail.
//
// Only a district officer (is_district_officer) can call it, and only for
// people in that district. An administrator's login can only be changed
// by an administrator.
//
// Deploy: `supabase functions deploy district-update-email` (or paste into
// a function named exactly district-update-email in the dashboard).
// Uses the same SUPABASE_SERVICE_ROLE_KEY secret as the other functions.
//
// Request:  { districtId, doctorId, email } or { districtId, officerEmail, email }
// Response: { data: { email, loginChanged } } | { error }

import { createClient } from 'jsr:@supabase/supabase-js@2';

const SUPABASE_URL = Deno.env.get('SUPABASE_URL');
const SUPABASE_ANON_KEY = Deno.env.get('SUPABASE_ANON_KEY');
const SERVICE_ROLE_KEY = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY');

const corsHeaders = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
};

function json(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json', ...corsHeaders },
  });
}

const EMAIL_RE = /^[^@\s]+@[^@\s]+\.[^@\s]+$/;

Deno.serve(async (req) => {
  if (req.method === 'OPTIONS') return new Response('ok', { headers: corsHeaders });
  if (req.method !== 'POST') return json({ error: 'Method not allowed' }, 405);

  const authHeader = req.headers.get('Authorization');
  if (!authHeader) return json({ error: 'Missing Authorization header' }, 401);

  let body: { districtId?: string; doctorId?: string; officerEmail?: string; email?: string };
  try {
    body = await req.json();
  } catch {
    return json({ error: 'Invalid JSON body' }, 400);
  }
  const { districtId, doctorId } = body;
  const officerEmail = body.officerEmail?.trim().toLowerCase();
  const email = body.email?.trim().toLowerCase();
  if (!districtId || (!doctorId && !officerEmail) || !email) {
    return json({ error: 'districtId, doctorId or officerEmail, and email are required' }, 400);
  }
  if (!EMAIL_RE.test(email)) return json({ error: "That email doesn't look right" }, 400);

  const userClient = createClient(SUPABASE_URL!, SUPABASE_ANON_KEY!, { global: { headers: { Authorization: authHeader } } });
  const { data: { user }, error: userError } = await userClient.auth.getUser();
  if (userError || !user) return json({ error: 'Not authenticated' }, 401);

  const [{ data: isOfficer, error: officerError }, { data: callerIsSuperAdmin }] = await Promise.all([
    userClient.rpc('is_district_officer', { p_district_id: districtId }),
    userClient.rpc('is_super_admin'),
  ]);
  if (officerError) return json({ error: `Officer check failed: ${officerError.message}` }, 500);
  if (!isOfficer) return json({ error: 'Only district officers can change emails' }, 403);

  const admin = createClient(SUPABASE_URL!, SERVICE_ROLE_KEY!);

  // Who it is: their login (if they have one) and their old email.
  let userId: string | null = null;
  let oldEmail: string;
  if (doctorId) {
    const { data: doctor } = await admin.from('district_doctors').select('doctor_id, user_id, email')
      .eq('doctor_id', doctorId).eq('district_id', districtId).maybeSingle();
    if (!doctor) return json({ error: 'No such doctor in this district' }, 404);
    userId = doctor.user_id;
    oldEmail = (doctor.email || '').toLowerCase();
  } else {
    const { data: officer } = await admin.from('site_officers').select('user_id, sites!inner(district_id)')
      .eq('sites.district_id', districtId).ilike('email', officerEmail!).limit(1);
    const { data: pending } = await admin.from('site_officer_pending').select('site_id, sites!inner(district_id)')
      .eq('sites.district_id', districtId).eq('email', officerEmail!).limit(1);
    if (!officer?.length && !pending?.length) return json({ error: 'No officer with that email in this district' }, 404);
    userId = officer?.[0]?.user_id ?? null;
    oldEmail = officerEmail!;
  }
  if (email === oldEmail) return json({ data: { email, loginChanged: false } });

  // The new email mustn't already be someone else's login.
  const { data: clash } = await admin.from('profiles').select('user_id').ilike('email', email).maybeSingle();
  if (clash && clash.user_id !== userId) return json({ error: `${email} is already someone else's login` }, 409);

  if (userId) {
    const { data: target } = await admin.from('profiles').select('is_super_admin').eq('user_id', userId).maybeSingle();
    if (target?.is_super_admin && !callerIsSuperAdmin) {
      return json({ error: "That's an administrator's login; only an administrator can change it" }, 403);
    }
    const { error: authErr } = await admin.auth.admin.updateUserById(userId, { email, email_confirm: true });
    if (authErr) return json({ error: `Couldn't change their login: ${authErr.message}` }, 500);
    const steps = [
      admin.from('profiles').update({ email }).eq('user_id', userId),
      admin.from('district_doctors').update({ email }).eq('user_id', userId),
      admin.from('site_officers').update({ email }).eq('user_id', userId),
      admin.from('staff').update({ email }).eq('user_id', userId),
    ];
    for (const r of await Promise.all(steps)) {
      if (r.error) return json({ error: `Login changed, but updating their records failed: ${r.error.message}` }, 500);
    }
  } else if (doctorId) {
    const { error } = await admin.from('district_doctors').update({ email }).eq('doctor_id', doctorId);
    if (error) return json({ error: error.message }, 500);
  }
  // Officers still waiting for a login: their pending rows in this district.
  if (!doctorId || !userId) {
    const { data: rows } = await admin.from('site_officer_pending').select('site_id, sites!inner(district_id)')
      .eq('sites.district_id', districtId).eq('email', oldEmail);
    for (const r of rows ?? []) {
      const { error } = await admin.from('site_officer_pending').update({ email }).eq('site_id', r.site_id).eq('email', oldEmail);
      if (error) return json({ error: error.message }, 500);
    }
  }

  return json({ data: { email, loginChanged: !!userId } });
});
