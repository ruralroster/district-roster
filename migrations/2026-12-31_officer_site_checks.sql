-- Officers can only add or remove officers at their own sites.
--
-- Until now add_pending_site_officer, add_officer_site and
-- remove_site_officer checked only is_district_officer, which is true for
-- an officer of any one site in the district. So an officer of one site
-- could make themselves, or anyone, an officer of every other site, or
-- remove other sites' officers. Now each needs is_site_officer for the
-- site concerned (a super admin, and Rstar officers of a site's linked
-- department, still pass). "Every site in this district" in Remove now
-- means every site the caller is an officer of. The app already shows
-- officers only their own sites, so nothing changes on screen.
--
-- Run in the Supabase SQL Editor, after 2026-11-18c_officer_names_remove.sql.
-- Safe to re-run. Grants are unchanged (CREATE OR REPLACE keeps them).

BEGIN;

CREATE OR REPLACE FUNCTION add_pending_site_officer(p_site_id uuid, p_email text, p_name text)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_email text := lower(trim(p_email));
  v_district uuid := (SELECT district_id FROM sites WHERE site_id = p_site_id);
BEGIN
  IF v_district IS NULL THEN
    RAISE EXCEPTION 'No such site';
  END IF;
  IF NOT is_site_officer(p_site_id) THEN
    RAISE EXCEPTION 'Only an officer of that site can invite its officers';
  END IF;
  IF v_email !~ '^[^@\s]+@[^@\s]+\.[^@\s]+$' THEN
    RAISE EXCEPTION 'That email doesn''t look right: %', p_email;
  END IF;

  INSERT INTO site_officer_pending (site_id, email, name)
  VALUES (p_site_id, v_email, nullif(trim(p_name), ''))
  ON CONFLICT (site_id, email) DO UPDATE SET name = coalesce(EXCLUDED.name, site_officer_pending.name);
END;
$$;

CREATE OR REPLACE FUNCTION add_officer_site(p_site_id uuid, p_email text)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_email text := lower(trim(p_email));
  v_district uuid := (SELECT district_id FROM sites WHERE site_id = p_site_id);
  v_user uuid;
BEGIN
  IF v_district IS NULL THEN
    RAISE EXCEPTION 'No such site';
  END IF;
  IF NOT is_site_officer(p_site_id) THEN
    RAISE EXCEPTION 'Only an officer of that site can add its officers';
  END IF;
  -- Only someone already an officer in this district.
  IF NOT EXISTS (
    SELECT 1 FROM site_officers o JOIN sites s ON s.site_id = o.site_id
    WHERE s.district_id = v_district AND o.email = v_email
  ) THEN
    RAISE EXCEPTION '% isn''t an officer in this district yet. Use Invite an officer.', v_email;
  END IF;
  SELECT user_id INTO v_user FROM profiles WHERE lower(email) = v_email;
  IF v_user IS NULL THEN
    RAISE EXCEPTION 'No login found for %', v_email;
  END IF;

  INSERT INTO site_officers (site_id, user_id, email)
  VALUES (p_site_id, v_user, v_email)
  ON CONFLICT (site_id, user_id) DO NOTHING;
END;
$$;

CREATE OR REPLACE FUNCTION remove_site_officer(p_district_id uuid, p_email text, p_site_id uuid)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_email text := lower(trim(p_email));
BEGIN
  IF NOT is_district_officer(p_district_id) THEN
    RAISE EXCEPTION 'Only an officer in this district can remove officers';
  END IF;
  IF p_site_id IS NOT NULL AND NOT EXISTS (SELECT 1 FROM sites WHERE site_id = p_site_id AND district_id = p_district_id) THEN
    RAISE EXCEPTION 'That site isn''t in this district';
  END IF;
  IF p_site_id IS NOT NULL AND NOT is_site_officer(p_site_id) THEN
    RAISE EXCEPTION 'Only an officer of that site can remove its officers';
  END IF;
  IF v_email = (SELECT lower(email) FROM profiles WHERE user_id = auth.uid()) THEN
    RAISE EXCEPTION 'You can''t remove yourself. Ask another officer.';
  END IF;

  DELETE FROM site_officers o USING sites s
  WHERE s.site_id = o.site_id AND s.district_id = p_district_id AND o.email = v_email
    AND (p_site_id IS NULL OR o.site_id = p_site_id)
    AND is_site_officer(o.site_id);
  DELETE FROM site_officer_pending p USING sites s
  WHERE s.site_id = p.site_id AND s.district_id = p_district_id AND p.email = v_email
    AND (p_site_id IS NULL OR p.site_id = p_site_id)
    AND is_site_officer(p.site_id);
END;
$$;

COMMIT;
