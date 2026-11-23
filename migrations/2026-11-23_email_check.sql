-- Staff tab > Compare with Rstar: DR App doctors whose email differs from
-- the same person's in Rstar (matched by name, among the staff of the Rstar
-- departments linked to this district's sites), so a guessed email (e.g.
-- the v3 import's firstname.lastname@health.qld.gov.au) can be put right
-- with one tap (district-update-email). Doctors already linked to a login
-- are left out: their login and Rstar email are already the same one.
-- Only a district officer can see it, and only names and emails come back.
--
-- Run in the Supabase SQL Editor. Safe to re-run.

CREATE OR REPLACE FUNCTION district_email_differences(p_district_id uuid)
RETURNS TABLE (doctor_id uuid, doctor_name text, dr_app_email text, rstar_email text, rstar_department text)
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = public
AS $$
BEGIN
  IF NOT is_district_officer(p_district_id) THEN
    RAISE EXCEPTION 'Only an officer in this district can compare emails';
  END IF;
  RETURN QUERY
  SELECT DISTINCT ON (dd.doctor_id)
    dd.doctor_id, dd.name, dd.email, lower(st.email), dep.name
  FROM district_doctors dd
  JOIN sites si ON si.district_id = dd.district_id AND si.department_id IS NOT NULL
  JOIN staff st ON st.department_id = si.department_id AND coalesce(st.active, true)
    AND st.email IS NOT NULL AND st.email <> ''
    AND lower(regexp_replace(trim(st.name), '\s+', ' ', 'g')) = lower(regexp_replace(trim(dd.name), '\s+', ' ', 'g'))
  JOIN departments dep ON dep.department_id = st.department_id
  WHERE dd.district_id = p_district_id AND dd.active AND dd.user_id IS NULL
    AND lower(coalesce(dd.email, '')) <> lower(st.email)
  ORDER BY dd.doctor_id, (st.user_id IS NOT NULL) DESC;
END;
$$;
REVOKE EXECUTE ON FUNCTION district_email_differences(uuid) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION district_email_differences(uuid) TO authenticated;
