-- 047: the rest of the finance team's manual proforma.
--
-- SIMS already prints the letterhead, the number, Bill To, Ship To, the
-- renewal line, the totals and the terms. The manual document the finance
-- team issues by hand also carries a payment term (NET30), a named sales
-- agent, the PIC's name and phone under Bill To, the outlet's street address
-- under Ship To, and bank transfer details for merchants who pay by transfer
-- rather than through the online link.
--
-- renewal_settings.payment_term / bank_transfer_remarks / default_sales_agent
-- are the module-wide wording. An empty payment term or sales agent prints no
-- row; empty bank remarks hide the block. A franchise can name its own sales
-- agent on renewal_franchise_settings.sales_agent, falling back to the
-- default.
--
-- renewal_invoice_items.ship_to_address is the outlet address snapshotted on
-- the line when the document is issued, read from
-- outlet_subscriptions.ship_to_address (045). A later change to the outlet
-- address therefore does not rewrite a document that has already gone out.
-- The item table rather than the invoice table because a grouped invoice
-- carries one line per outlet, each with its own address.
--
-- renewal_invoices.document_meta_json snapshots the heading facts at issue:
-- the franchise name, the payment term, the sales agent and the bank transfer
-- remarks. Without it a later settings or merchant change rewrote the
-- merchant's page for a document that had already gone out. Rows from before
-- this migration hold NULL and render from the live values as they did then.
--
-- Forward-only and idempotent: every ALTER is guarded through
-- information_schema so a re-run is a no-op.

DROP PROCEDURE IF EXISTS _renewal_proforma_parity;

DELIMITER $$

CREATE PROCEDURE _renewal_proforma_parity()
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM information_schema.COLUMNS
    WHERE TABLE_SCHEMA = DATABASE()
      AND TABLE_NAME = 'renewal_settings'
      AND COLUMN_NAME = 'payment_term'
  ) THEN
    ALTER TABLE renewal_settings
      ADD COLUMN payment_term VARCHAR(40) DEFAULT NULL AFTER seller_contact;
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM information_schema.COLUMNS
    WHERE TABLE_SCHEMA = DATABASE()
      AND TABLE_NAME = 'renewal_settings'
      AND COLUMN_NAME = 'bank_transfer_remarks'
  ) THEN
    ALTER TABLE renewal_settings
      ADD COLUMN bank_transfer_remarks TEXT DEFAULT NULL AFTER payment_term;
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM information_schema.COLUMNS
    WHERE TABLE_SCHEMA = DATABASE()
      AND TABLE_NAME = 'renewal_settings'
      AND COLUMN_NAME = 'default_sales_agent'
  ) THEN
    ALTER TABLE renewal_settings
      ADD COLUMN default_sales_agent VARCHAR(120) DEFAULT NULL AFTER bank_transfer_remarks;
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM information_schema.COLUMNS
    WHERE TABLE_SCHEMA = DATABASE()
      AND TABLE_NAME = 'renewal_franchise_settings'
      AND COLUMN_NAME = 'sales_agent'
  ) THEN
    ALTER TABLE renewal_franchise_settings
      ADD COLUMN sales_agent VARCHAR(120) DEFAULT NULL AFTER default_document;
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM information_schema.COLUMNS
    WHERE TABLE_SCHEMA = DATABASE()
      AND TABLE_NAME = 'renewal_invoice_items'
      AND COLUMN_NAME = 'ship_to_address'
  ) THEN
    ALTER TABLE renewal_invoice_items
      ADD COLUMN ship_to_address TEXT DEFAULT NULL AFTER outlet_name;
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM information_schema.COLUMNS
    WHERE TABLE_SCHEMA = DATABASE()
      AND TABLE_NAME = 'renewal_invoices'
      AND COLUMN_NAME = 'document_meta_json'
  ) THEN
    ALTER TABLE renewal_invoices
      ADD COLUMN document_meta_json JSON DEFAULT NULL AFTER bill_to_json;
  END IF;
END$$

DELIMITER ;

CALL _renewal_proforma_parity();
DROP PROCEDURE IF EXISTS _renewal_proforma_parity;
