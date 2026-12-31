// Changes a doctor's or an officer's email from DR App's Staff tab, and
// keeps it the same everywhere it's stored: their login (auth.users, so
// they sign in with the new one, in DR App and Rstar alike), profiles,
// district_doctors, site_officers / site_officer_pending, and their Rstar
// staff rows. Changing only one of them would leave the login and the
// address on screen different, and their next sign-in would fail.
//
// Only a district officer (is_district_officer) can call it, and only for
// people in that district. Someone with a login elsewhere too (an Rstar
// department, another site's officers, another district) can only be
// changed by an officer of every one of those, and a super admin only by a
// super admin (loginGuard). The old address is told about the change.
//
// Deploy: `supabase functions deploy district-update-email` (or paste into
// a function named exactly district-update-email in the dashboard).
// Uses the same SUPABASE_SERVICE_ROLE_KEY secret as the other functions.
//
// Request:  { districtId, doctorId, email } or { districtId, officerEmail, email }
// Response: { data: { email, loginChanged } } | { error }

import { createClient } from 'jsr:@supabase/supabase-js@2';
import nodemailer from 'npm:nodemailer@6.9.16';

const SUPABASE_URL = Deno.env.get('SUPABASE_URL');
const SUPABASE_ANON_KEY = Deno.env.get('SUPABASE_ANON_KEY');
const SERVICE_ROLE_KEY = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY');
const GMAIL_USER = Deno.env.get('GMAIL_USER');
const GMAIL_APP_PASSWORD = Deno.env.get('GMAIL_APP_PASSWORD');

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

// Whether the caller may reset the password of, or change the login email
// of, `targetUserId`. A login can be staff in several Rstar departments, a
// DR Roster officer of several sites and a DR doctor in several districts,
// and an officer could otherwise link someone else's login to a record of
// their own (by entering that person's email) and then take it over. So
// the caller must be an officer of every department, site and district
// that login belongs to, and only a super admin can do this for a super
// admin. Returns an error message, or null when the caller may go ahead.
// (Same check in rural-rosters-supabase and district-roster.)
async function loginGuard(
  // deno-lint-ignore no-explicit-any
  adminClient: any,
  // deno-lint-ignore no-explicit-any
  userClient: any,
  callerId: string,
  targetUserId: string,
): Promise<string | null> {
  if (targetUserId === callerId) return null;

  const { data: profiles, error: profileError } = await adminClient
    .from('profiles')
    .select('user_id, is_super_admin')
    .in('user_id', [callerId, targetUserId]);
  if (profileError) return `Login check failed: ${profileError.message}`;
  const isSuper = (id: string) => (profiles || []).some((p: { user_id: string; is_super_admin: boolean }) => p.user_id === id && p.is_super_admin);
  if (isSuper(callerId)) return null;
  if (isSuper(targetUserId)) return 'Only a super admin can do this for that login';

  // [table, column, officer check, its argument, refusal]. A missing table
  // (Rstar without DR Roster) just means nobody is in it.
  const checks: [string, string, string, string, string][] = [
    ['staff', 'department_id', 'is_department_officer', 'dept_id', "That login is also in an Rstar department you aren't an officer of, so only that department's officers or a super admin can do this"],
    ['site_officers', 'site_id', 'is_site_officer', 'p_site_id', "That login is also an officer of a DR Roster site you aren't an officer of, so only that site's officers or a super admin can do this"],
    ['district_doctors', 'district_id', 'is_district_officer', 'p_district_id', "That login is also a doctor in a district you aren't an officer in, so only that district's officers or a super admin can do this"],
  ];
  for (const [table, column, rpc, arg, refusal] of checks) {
    const { data: rows, error } = await adminClient.from(table).select(column).eq('user_id', targetUserId);
    if (error) {
      if (error.code === 'PGRST205' || error.code === '42P01') continue;
      return `Login check failed: ${error.message}`;
    }
    const ids = [...new Set((rows || []).map((r: Record<string, string>) => r[column]))];
    for (const id of ids) {
      const { data: ok, error: rpcError } = await userClient.rpc(rpc, { [arg]: id });
      if (rpcError) return `Officer check failed: ${rpcError.message}`;
      if (!ok) return refusal;
    }
  }
  return null;
}

// Best effort: tells the owner of a login that an officer changed it, so a
// change they didn't ask for doesn't go unnoticed. Never blocks the change.
async function noticeToOwner(to: string | null | undefined, subject: string, text: string) {
  if (!to || !GMAIL_USER || !GMAIL_APP_PASSWORD) return;
  try {
    const mailer = nodemailer.createTransport({
      host: 'smtp.gmail.com',
      port: 465,
      secure: true,
      auth: { user: GMAIL_USER, pass: GMAIL_APP_PASSWORD },
    });
    await mailer.sendMail({ from: `"DR App" <${GMAIL_USER}>`, to, subject, text });
  } catch (e) {
    console.error('Owner notice failed', e);
  }
}

// An email for .ilike(): matches that address in any case, and nothing
// else (% and _ would otherwise match any characters).
const likeExact = (s: string) => s.replace(/[\\%_]/g, (c) => `\\${c}`);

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

  const { data: isOfficer, error: officerError } = await userClient.rpc('is_district_officer', { p_district_id: districtId });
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
      .eq('sites.district_id', districtId).ilike('email', likeExact(officerEmail!)).limit(1);
    const { data: pending } = await admin.from('site_officer_pending').select('site_id, sites!inner(district_id)')
      .eq('sites.district_id', districtId).eq('email', officerEmail!).limit(1);
    if (!officer?.length && !pending?.length) return json({ error: 'No officer with that email in this district' }, 404);
    userId = officer?.[0]?.user_id ?? null;
    oldEmail = officerEmail!;
  }
  if (email === oldEmail) return json({ data: { email, loginChanged: false } });

  // The new email mustn't already be someone else's login.
  const { data: clash } = await admin.from('profiles').select('user_id').ilike('email', likeExact(email)).maybeSingle();
  if (clash && clash.user_id !== userId) return json({ error: `${email} is already someone else's login` }, 409);

  if (userId) {
    const refused = await loginGuard(admin, userClient, user.id, userId);
    if (refused) return json({ error: refused }, 403);
    const { data: before } = await admin.auth.admin.getUserById(userId);
    const loginEmail = before?.user?.email;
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
    if (userId !== user.id && loginEmail && loginEmail.toLowerCase() !== email) {
      await noticeToOwner(
        loginEmail,
        'Your DR App sign-in email was changed',
        [
          `The email you sign in to DR App and Rstar with was changed from ${loginEmail} to ${email} by ${user.email}.`,
          '',
          "If you asked for this, there's nothing to do. If you didn't, please reply to this email or contact ruralroster@gmail.com straight away.",
        ].join('\n'),
      );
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
