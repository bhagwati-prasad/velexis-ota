-- velexis:phase expand
-- Staff actions: the actor platform_staff of the support interface, with the platform account's id by value.

-- OBE-196 (PADR-0021 items 2, 4 and 5): a holder of the reconciliation role of Velexis staff acts on a booking through
-- the support interface of the OTA backend; each action writes a staff_actions row that the OTA sees in its audit
-- list. Its actor is `platform_staff`: actor_id is the platform account (acc_), the same value as account_id, and
-- there is no staff id, role or e-mail, because the role holder is no member of the OTA. Both CHECKs are replaced as
-- conventions §9 says: the new constraint is added NOT VALID, the old one dropped, the new one validated, in this one
-- transaction of the schema, so the existing rows are checked and nothing is rewritten. staff_actions_actor_ck keeps
-- its name, so its old version is dropped just before the new one is added, in the same transaction. No row of the previous release
-- has the new value; a release that does not know it never writes it (expand). The platform_staff branch names
-- actor_id and account_id as NOT NULL itself: a CHECK passes on NULL, so `account_id = actor_id` alone would let a row
-- without an account through.
ALTER TABLE staff_actions ADD CONSTRAINT staff_actions_actor_type_ck
  CHECK (actor_type IN ('staff','api_key','system','platform_staff')) NOT VALID;
ALTER TABLE staff_actions DROP CONSTRAINT staff_actions_actor_type_check;
ALTER TABLE staff_actions VALIDATE CONSTRAINT staff_actions_actor_type_ck;

ALTER TABLE staff_actions DROP CONSTRAINT staff_actions_actor_ck;
ALTER TABLE staff_actions ADD CONSTRAINT staff_actions_actor_ck CHECK (
    (actor_type = 'staff' AND staff_id IS NOT NULL AND actor_id = staff_id)
    OR (actor_type = 'staff' AND staff_id IS NULL AND actor_id IS NULL AND staff_email IS NOT NULL AND outcome IN ('failed','denied'))
    OR (actor_type = 'api_key' AND actor_id LIKE 'key\_%' AND staff_id IS NULL)
    OR (actor_type = 'system' AND actor_id IS NULL AND staff_id IS NULL)
    OR (actor_type = 'platform_staff' AND actor_id IS NOT NULL AND actor_id LIKE 'acc\_%' AND account_id IS NOT NULL
        AND account_id = actor_id AND staff_id IS NULL AND staff_role IS NULL)) NOT VALID;
ALTER TABLE staff_actions VALIDATE CONSTRAINT staff_actions_actor_ck;

COMMENT ON COLUMN staff_actions.actor_type IS 'Who acted (ConsoleActor.type): staff, api_key, system, or platform_staff (a holder of the reconciliation role of Velexis staff, through the support interface; OBE-196).';
COMMENT ON COLUMN staff_actions.actor_id IS 'stf_ (= staff_id), key_ (platform.api_keys) or, for platform_staff, acc_ (= account_id, platform.accounts) id by value; NULL for system and unidentified sign-in attempts.';
COMMENT ON CONSTRAINT staff_actions_actor_ck ON staff_actions IS 'The actor columns of each actor type; platform_staff names the platform account by value (actor_id = account_id) and no staff member.';
