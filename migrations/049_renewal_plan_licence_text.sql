-- 049: a plan's licence is free text, not one of four tiers.
--
-- subscription_plans.license_plan was ENUM('essential','meal','premium',
-- 'feast') (migration 030). The renewal book also sells PLUS, SNACK and
-- 2ND CENTRAL licences, and new ones must be addable in the Plan Catalog
-- without a code change. The column becomes the plan's Licence: the name the
-- renewal book uses for it and the word printed on documents ("SLURP!
-- <LICENCE> LICENSE RENEWAL", upper-cased when printed). Several plans may
-- share one licence (two PLUS plans at different prices); plan_code stays
-- the unique key.
--
-- MODIFY from ENUM to VARCHAR keeps every existing value as its text
-- ('essential' stays 'essential'). Invoice item snapshots
-- (renewal_invoice_items.license_plan, migration 032) are already
-- VARCHAR(40), so nothing else changes.
--
-- Forward-only and idempotent: the ALTER runs only while the column is still
-- an enum, checked through information_schema, so a re-run is a no-op.

DROP PROCEDURE IF EXISTS _renewal_plan_licence_text;

DELIMITER $$

CREATE PROCEDURE _renewal_plan_licence_text()
BEGIN
  IF EXISTS (
    SELECT 1 FROM information_schema.COLUMNS
    WHERE TABLE_SCHEMA = DATABASE()
      AND TABLE_NAME = 'subscription_plans'
      AND COLUMN_NAME = 'license_plan'
      AND DATA_TYPE = 'enum'
  ) THEN
    ALTER TABLE subscription_plans
      MODIFY COLUMN license_plan VARCHAR(40) NOT NULL;
  END IF;
END$$

DELIMITER ;

CALL _renewal_plan_licence_text();
DROP PROCEDURE IF EXISTS _renewal_plan_licence_text;
