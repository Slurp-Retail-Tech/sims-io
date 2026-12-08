-- 046: controls for a pilot on real merchant data.
--
-- 1. Pilot scope. renewal_settings.cycle_scope_expiry_from and
--    cycle_scope_franchise_ids narrow what the nightly cycle, the readiness
--    sweep and reminder queueing look at: only outlets expiring on or after
--    the date, and (when the list is non-empty) only those franchises. Both
--    NULL means every outlet, which is how the module ran before. Existing
--    invoices, payments and post-payment work are never scoped.
--
-- 2. Number prefixes. The proforma, quotation and tax invoice prefixes are
--    settings (PI, QT and INV by default, so nothing changes until someone
--    sets them), so SIMS can stay clear of the finance tool's PI- series.
--    renewal_invoice_sequences.series becomes the prefix itself rather than a
--    fixed enum: each prefix has its own monthly counter, so a new prefix
--    starts at 001 and going back to an old one continues its counter. A
--    number can never be issued twice. Existing rows keep their PI, QT and
--    INV values, which are exactly the prefixes in use today.
--
-- 3. Who switched an outlet off. outlet_subscriptions.inactive_by records
--    whether the POS sync ('pos') or a person ('staff') set is_active = 0.
--    The sync only ever re-activates an outlet it deactivated itself, so a
--    person's decision, or a row written by an import, is never undone by the
--    next sync. NULL while the outlet is active (and on rows deactivated
--    before this migration, which the sync therefore leaves alone).
--
-- 4. An audit trail for the staff switches (grouped invoice, billed by,
--    billing hold, active), in the shape renewal_invoice_events already uses:
--    one row per change, who made it, and the before and after values.
--
-- Forward-only and idempotent: each ALTER is guarded through
-- information_schema so a re-run is a no-op.

DROP PROCEDURE IF EXISTS _renewal_pilot_controls;

DELIMITER $$

CREATE PROCEDURE _renewal_pilot_controls()
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM information_schema.COLUMNS
    WHERE TABLE_SCHEMA = DATABASE()
      AND TABLE_NAME = 'renewal_settings'
      AND COLUMN_NAME = 'cycle_scope_expiry_from'
  ) THEN
    ALTER TABLE renewal_settings
      ADD COLUMN cycle_scope_expiry_from DATE DEFAULT NULL,
      ADD COLUMN cycle_scope_franchise_ids JSON DEFAULT NULL;
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM information_schema.COLUMNS
    WHERE TABLE_SCHEMA = DATABASE()
      AND TABLE_NAME = 'renewal_settings'
      AND COLUMN_NAME = 'proforma_number_prefix'
  ) THEN
    ALTER TABLE renewal_settings
      ADD COLUMN proforma_number_prefix VARCHAR(6) NOT NULL DEFAULT 'PI',
      ADD COLUMN quotation_number_prefix VARCHAR(6) NOT NULL DEFAULT 'QT',
      ADD COLUMN tax_invoice_number_prefix VARCHAR(6) NOT NULL DEFAULT 'INV';
  END IF;

  IF EXISTS (
    SELECT 1 FROM information_schema.COLUMNS
    WHERE TABLE_SCHEMA = DATABASE()
      AND TABLE_NAME = 'renewal_invoice_sequences'
      AND COLUMN_NAME = 'series'
      AND DATA_TYPE = 'enum'
  ) THEN
    ALTER TABLE renewal_invoice_sequences
      MODIFY COLUMN series VARCHAR(6) NOT NULL;
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM information_schema.COLUMNS
    WHERE TABLE_SCHEMA = DATABASE()
      AND TABLE_NAME = 'outlet_subscriptions'
      AND COLUMN_NAME = 'inactive_by'
  ) THEN
    ALTER TABLE outlet_subscriptions
      ADD COLUMN inactive_by ENUM('pos','staff') DEFAULT NULL AFTER is_active;
  END IF;
END$$

DELIMITER ;

CALL _renewal_pilot_controls();
DROP PROCEDURE IF EXISTS _renewal_pilot_controls;

-- Every change to a staff switch, for the franchise (outlet_id NULL) or one
-- outlet. Append-only.
CREATE TABLE IF NOT EXISTS renewal_subscription_events (
  id             BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
  franchise_id   VARCHAR(120) NOT NULL,
  outlet_id      VARCHAR(120) DEFAULT NULL,
  event_type     VARCHAR(64) NOT NULL,
  actor_user_id  BIGINT DEFAULT NULL,
  payload_json   JSON DEFAULT NULL,
  created_at     DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),

  INDEX renewal_subscription_events_scope_idx (franchise_id, outlet_id, id)
);
