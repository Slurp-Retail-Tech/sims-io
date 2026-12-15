-- 049: a plan's licence is free text, not one of four tiers; imported
-- assignments carry their import run.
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
-- Import provenance. subscription_plan_assignments.import_run_id names the
-- renewal_book_imports run that created the assignment; NULL for one a
-- person made. The import decides which assignments are its own (to
-- supersede, approve or end) from this column only, never from the
-- free-text override_reason, which a person can type. No import has been
-- committed in staging or production before this migration, so nothing is
-- backfilled.
--
-- renewal_book_imports.status gains 'refused': a commit stopped because a
-- price over the variance threshold appeared and the committer lacks the
-- approve-override key. Franchises written before the stop stay written and
-- their rows are recorded.
--
-- Forward-only and idempotent: every ALTER is guarded through
-- information_schema, so a re-run is a no-op.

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

  IF NOT EXISTS (
    SELECT 1 FROM information_schema.COLUMNS
    WHERE TABLE_SCHEMA = DATABASE()
      AND TABLE_NAME = 'subscription_plan_assignments'
      AND COLUMN_NAME = 'import_run_id'
  ) THEN
    ALTER TABLE subscription_plan_assignments
      ADD COLUMN import_run_id BIGINT UNSIGNED DEFAULT NULL AFTER override_reason,
      ADD INDEX subscription_plan_assignments_import_run_idx (import_run_id);
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM information_schema.TABLE_CONSTRAINTS
    WHERE TABLE_SCHEMA = DATABASE()
      AND TABLE_NAME = 'subscription_plan_assignments'
      AND CONSTRAINT_NAME = 'subscription_plan_assignments_import_run_fk'
  ) THEN
    ALTER TABLE subscription_plan_assignments
      ADD CONSTRAINT subscription_plan_assignments_import_run_fk
        FOREIGN KEY (import_run_id) REFERENCES renewal_book_imports(id);
  END IF;

  IF EXISTS (
    SELECT 1 FROM information_schema.COLUMNS
    WHERE TABLE_SCHEMA = DATABASE()
      AND TABLE_NAME = 'renewal_book_imports'
      AND COLUMN_NAME = 'status'
      AND COLUMN_TYPE NOT LIKE '%''refused''%'
  ) THEN
    ALTER TABLE renewal_book_imports
      MODIFY COLUMN status ENUM('running','completed','failed','refused') NOT NULL DEFAULT 'running';
  END IF;
END$$

DELIMITER ;

CALL _renewal_plan_licence_text();
DROP PROCEDURE IF EXISTS _renewal_plan_licence_text;
