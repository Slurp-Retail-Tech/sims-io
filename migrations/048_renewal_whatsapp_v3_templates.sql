-- 048: switch to the term-neutral WhatsApp reminder templates.
--
-- The Meta-approved renewal_reminder_first_v2 offers "a 1-year or 6-month
-- term" and renewal_reminder_second_v2 quotes "the 1-year term". Neither is
-- true for an outlet whose agreed price covers one term only. Term-neutral
-- renewal_reminder_first_v3 and renewal_reminder_second_v3 are submitted to
-- Meta; renewal_settings.whatsapp_v3_templates_enabled switches the reminders
-- to them once Meta has approved them. Default 0, so _v2 stays in use. While
-- it is 0, an invoice whose agreed price limits it to one term gets those two
-- reminders by email only.
--
-- Forward-only and idempotent: the ALTER is guarded through
-- information_schema so a re-run is a no-op.

DROP PROCEDURE IF EXISTS _renewal_whatsapp_v3_templates;

DELIMITER $$

CREATE PROCEDURE _renewal_whatsapp_v3_templates()
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM information_schema.COLUMNS
    WHERE TABLE_SCHEMA = DATABASE()
      AND TABLE_NAME = 'renewal_settings'
      AND COLUMN_NAME = 'whatsapp_v3_templates_enabled'
  ) THEN
    ALTER TABLE renewal_settings
      ADD COLUMN whatsapp_v3_templates_enabled TINYINT(1) NOT NULL DEFAULT 0 AFTER respondio_whatsapp_channel_id;
  END IF;
END$$

DELIMITER ;

CALL _renewal_whatsapp_v3_templates();
DROP PROCEDURE IF EXISTS _renewal_whatsapp_v3_templates;
