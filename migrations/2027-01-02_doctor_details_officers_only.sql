-- Doctors' contact details (email, phone, home site, notice settings) are
-- readable only by the doctor themselves and by the district's officers.
--
-- Until now any doctor in the district could read every other doctor's
-- row, phone and email included, straight from the browser. The app only
-- needed other doctors' names, for the Swaps page ("who listed this"), so
-- those now come from district_doctor_names(), which returns name and id
-- only.
--
-- Doctors still set their own level and skills in Profile (Ben, 2 Jan 2027).
--
-- Run in two parts, because the live app still reads names from the table:
--   Part 1 now: adds district_doctor_names(). Nothing changes for anyone.
--   Then merge the district-roster PR that uses it (deploys to Pages).
--   Part 2 once the new app is live (ideally a day later, so phones have
--   refreshed): the table becomes own row + officers only. A phone still on
--   the old app then shows "A doctor" in place of names on Swaps until it
--   refreshes; nothing else breaks.

-- ===========================================================================
-- PART 1
-- ===========================================================================

CREATE OR REPLACE FUNCTION district_doctor_names(p_district_id uuid)
RETURNS TABLE (doctor_id uuid, name text)
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public
AS $$
  SELECT d.doctor_id, d.name
  FROM district_doctors d
  WHERE d.district_id = p_district_id
    AND is_district_member(p_district_id)
  ORDER BY d.name;
$$;

REVOKE EXECUTE ON FUNCTION district_doctor_names(uuid) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION district_doctor_names(uuid) TO authenticated;

-- ===========================================================================
-- PART 2: run after the new DR App is live. Remove the /* and */ to run.
-- ===========================================================================

/*
DROP POLICY IF EXISTS "district_doctors_select_member" ON district_doctors;
DROP POLICY IF EXISTS "district_doctors_select_self_or_officer" ON district_doctors;
CREATE POLICY "district_doctors_select_self_or_officer" ON district_doctors
  FOR SELECT TO authenticated
  USING (user_id = auth.uid() OR is_district_officer(district_id));
*/

-- Check after Part 2 (should list only the new policy for SELECT):
--   SELECT policyname, cmd, qual FROM pg_policies WHERE tablename = 'district_doctors';
--
-- Undo Part 2:
--   DROP POLICY IF EXISTS "district_doctors_select_self_or_officer" ON district_doctors;
--   CREATE POLICY "district_doctors_select_member" ON district_doctors
--     FOR SELECT TO authenticated USING (is_district_member(district_id));
