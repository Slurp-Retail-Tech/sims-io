-- 045: import the renewal book.
--
-- Staff keep the renewal book as a spreadsheet: one row per outlet with its
-- price, licence plan, term, PICs, billing details and status. Renewal ->
-- Import reads it, shows a dry run, and on commit writes plan assignments,
-- contacts and their renewal designations, billing profiles and the outlet
-- flags. Re-importing the same file changes nothing.
--
-- renewal_book_imports records each commit: who ran it, when, which file
-- (with its SHA-256), the options chosen, the counts and the outcome of every
-- row, so staff can see past runs and what each one did.
--
-- outlet_subscriptions.ship_to_address is the outlet's delivery address from
-- the book's Shipping Address column, printed under Ship To. Only the import
-- writes it; the POS subscription sync names its columns and never touches it.
--
-- renewal_billing_profiles.source gains 'renewal_book': a profile the import
-- created. A later import may refresh it; a Bukku import with exactly one
-- matching contact replaces it; a profile entered by hand is never touched.
--
-- Forward-only and idempotent: CREATE TABLE IF NOT EXISTS, and each ALTER is
-- guarded through information_schema so a re-run is a no-op.

CREATE TABLE IF NOT EXISTS renewal_book_imports (
  id                   BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
  file_name            VARCHAR(255) NOT NULL,
  file_sha256          CHAR(64) NOT NULL,
  -- 'running' until the last franchise is written. A run whose process died
  -- stays 'running'; the page shows it as interrupted after an hour.
  status               ENUM('running','completed','failed') NOT NULL DEFAULT 'running',
  -- Overrides were approved on commit by the person who ran it.
  approve_prices       TINYINT(1) NOT NULL DEFAULT 0,
  options_json         JSON DEFAULT NULL,
  counts_json          JSON DEFAULT NULL,
  -- One entry per sheet row: outcome, what changed, warnings and errors.
  rows_json            JSON DEFAULT NULL,
  error_message        TEXT DEFAULT NULL,
  created_by_user_id   BIGINT DEFAULT NULL,
  started_at           DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  finished_at          DATETIME(3) DEFAULT NULL,

  INDEX renewal_book_imports_started_idx (started_at)
);

DROP PROCEDURE IF EXISTS _renewal_book_import;

DELIMITER $$

CREATE PROCEDURE _renewal_book_import()
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM information_schema.COLUMNS
    WHERE TABLE_SCHEMA = DATABASE()
      AND TABLE_NAME = 'outlet_subscriptions'
      AND COLUMN_NAME = 'ship_to_address'
  ) THEN
    ALTER TABLE outlet_subscriptions
      ADD COLUMN ship_to_address TEXT DEFAULT NULL AFTER outlet_name;
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM information_schema.COLUMNS
    WHERE TABLE_SCHEMA = DATABASE()
      AND TABLE_NAME = 'renewal_billing_profiles'
      AND COLUMN_NAME = 'source'
      AND COLUMN_TYPE LIKE '%renewal_book%'
  ) THEN
    ALTER TABLE renewal_billing_profiles
      MODIFY COLUMN source ENUM('bukku','manual','renewal_book') NOT NULL DEFAULT 'bukku';
  END IF;
END$$

DELIMITER ;

CALL _renewal_book_import();
DROP PROCEDURE IF EXISTS _renewal_book_import;
