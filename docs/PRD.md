# 📄 Product Requirements Document (PRD)

## Unified Engagement Platform for Support, Sales & Renewal Teams

---

## 🧾 1. TL;DR

We're building a centralized **Support, Sales, and Renewal Engagement Platform** to unify multi-channel messaging (starting with Messaging), automate ticketing and renewals, enable scheduling, link every message to the correct POS outlet, and provide full CSAT and analytics dashboards — all within a scalable, role-based, PDPA-compliant system.

**Implementation note:** External messaging channel APIs are not integrated in the current app.

**Ticket creation (current):** Tickets are created and managed inside the app workflow.

**Current app scope:** The live repository implements an internal Next.js workspace with support tickets, merchant operations, ClickUp sync, sales leads, onboarding appointments, user management, public forms, and selected analytics pages. The sales lead module supports the full lead lifecycle — assignment, manual creation, editing, an Unworked/Worked status, per-lead deal tracking, and activity logging — plus a dedicated Deals page with List and Kanban (drag-and-drop stage) views.

**Current analytics note:** Not every dashboard in the app is backed by live metrics yet. The Renewal & Retention overview page is currently a preview-only screen with sample KPI values and placeholder chart content.

---

## 🛠 2. Problem Statement

Current workflows are fragmented: separate tools for messaging, ticketing, sales leads, onboarding scheduling, renewal management, and customer history. This causes:

* Slow first-response times and repeated manual tasks
* Lead leakage and inconsistent handoffs
* Poor visibility into account-level history
* Missed renewals and high churn risk
* No insight into support quality or ticket trends

We need a single, scalable platform for all merchant-facing teams.

---

## 🎯 3. Goals

### 🟢 Business Goals

* 40% reduction in manual workload
* First response time (FRT) under 5 minutes
* CSAT +20% within 2 months of launch
* 60% failed-renewal recovery rate
* 10% winback conversion for churned outlets
* Full analytics visibility (top ticket types, top merchants, agent performance)

### 👤 User Goals

* Agents: respond faster with full merchant context, canned replies, and auto-FID/OID mapping
* Sales: qualify leads, assign quickly, book onboarding
* Renewal: automate reminders, track payment recovery
* Ops: monitor CSAT, SLA breaches, ticket trends, and merchant-level activity

### ❌ Non-Goals

* Full CRM
* LLM auto-agent replies (MVP is human-in-the-loop only)

---

## 📦 4. Core Features (MoSCoW Prioritized)

### Current Release Snapshot

Implemented in the current app:

* Internal ticket creation and management in the app
* Merchant import and POS-backed merchant browsing
* ClickUp task creation/linking/status sync for tickets
* Sales lead capture and appointment scheduling
* Onboarding appointment workflows with MS PIC assignment before approval and email notifications for submission, approval, and completion
* User management, activation, password reset, and Google auth
* Public support and demo intake forms. Demo requests are accepted only from Malaysian and Singaporean IP addresses, since that is where Slurp sells; the demo page itself stays open to everyone so ad platforms can review it, and visitors elsewhere see a message (in BM or English) saying demos are only available in Malaysia and Singapore
* In-app knowledge base scaffolding
* Project Tracker — multi-project progress tracking for Product & Engineering, broken into phases and activities, with per-project Owner/Editor/Viewer access, finish-to-start dependencies and a dependency diagram, commenting with @mentions, email notifications, and ownership transfer
* Contacts directory (General) — a standalone merchant-side person with multiple phone numbers, mapped to either a specific outlet or an **entire franchise**, across any number of franchises. Phone/email duplicate detection blocks manual creation and offers the existing record; contacts are soft-deleted. An outlet's record on the merchant page lists contacts mapped directly to it plus contacts mapped to its whole franchise. A shared contact picker (`/api/contacts/search`) lets Sales, Renewal & Retention, and Merchant Success query the same directory; wiring a chosen contact into a Lead/Deal/Ticket/Invoice is scoped per consuming module and not yet built.
* Respond.io → SIMS ticket automation via n8n — an inbound endpoint (`POST /api/integrations/respond-io`, shared-secret authenticated, idempotent) that creates a ticket when a contact is tagged for Merchant Success, keeps `ms_pic_user_id` in sync with the Respond.io assignee, moves the ticket from Open to In Progress when an agent sends the first outgoing message, and resolves the ticket when the conversation closes. Contact-to-outlet resolution runs against the Contacts directory: one unambiguous outlet mapping auto-links the ticket, a franchise-wide mapping pre-fills the franchise and still asks the agent for the outlet, and anything else flags the ticket for manual linking. Managed from **General → Integrations** (routing tag, secret rotation, event log). The purpose-built `respondio_contact_outlets` table this originally specified was never built and has been dropped from the design.
* SIMS → Respond.io CSAT survey on close — closing a Respond.io-sourced ticket sends the merchant their CSAT link automatically, back into the conversation they already used, so an agent no longer has to remember the share button. Skipped when the link was already shared by hand, when the ticket has no Respond.io contact (support-form and manually created tickets keep the manual button), and where no webhook is configured. A failed send never blocks the close: the agent is told to share manually and the attempt is recorded in the ticket's audit trail. Runs through n8n (`n8n/sims-csat-link-send.json`) like the inbound events.

* Renewal billing profiles — every franchise's renewal documents are billed to its registered company, with the SSM (or NRIC) number, TIN, SST number and billing address where known. Profiles come from importing the Bukku Contacts export on **Renewal → Billing Profiles**: a franchise is linked automatically only when exactly one Bukku contact fits its name or email, and everything else waits for staff to pick a candidate, link any imported contact or type the details in. Hand-entered profiles are never overwritten by a later import. Open proformas follow profile edits; paid documents keep what they were paid against.
* Renewal proforma parity — a renewal document now reads like the finance team's manual proforma: the heading names the franchise and the outlet (`(RN) <franchise> @ <outlet> - SLURP! <PLAN> LICENSE RENEWAL (YEARLY)`), dates are `dd/mm/yyyy`, an optional payment term (e.g. NET30) and sales agent (default in Renewal Settings, overridable per franchise on **Billing Profiles**) print in the document's details, Bill To adds the renewal PIC's name and phone, and Ship To adds the outlet's street address (on a grouped document, each item line names its outlet and address). The line's unit price is the agreed price actually charged and the amount matches it: one figure, no discount column. Bank transfer details (bank, account, where to send proof) print as Remarks beside the online How to pay block and under the pay button on the merchant's link. Everything the document says is fixed when it is issued, so a later settings or contact change never rewrites a document the merchant already holds. Online payment is unchanged; a receipt or tax invoice carries no bank remarks.
* Renewal quotations and PO numbers — a franchise whose finance team only pays against a quotation is set to receive quotations (QT- numbered, titled QUOTATION, "Valid until" instead of "Due date") rather than proforma invoices, on **Billing Profiles**; staff can also re-issue any open document as a quotation or back from its invoice page, and the merchant's renewal link keeps working. Staff can add the merchant's purchase order number to an open document; it prints on the proforma or quotation, the tax invoice and the receipt, and becomes the Bukku export's Reference No.
* Manual renewals — **New renewal** on Invoices (and **Create document now** on a Renewal List outlet) raises a proforma or quotation immediately, outside the nightly check: pick the franchise, tick outlets sharing an expiry, choose the term, document type and PO number. It is priced from the outlet's plan exactly as the nightly check would, refused for the same reasons (no plan price, pending override, reseller-billed, on hold, already on an open document), and the nightly reminders pick it up like any other. A lapsed outlet brought back is due from today.
* Proof of payment — recording an offline payment takes up to five images or PDFs (bank slip, transfer screenshot, remittance advice), and more can be attached on the invoice's **Payment proof** card later. Paid-offline invoices without proof are flagged "No proof" on the Invoices list.
* Non-renewal reasons — when a merchant is not renewing, staff pick why from a fixed list (change of ownership, closed business, switched system, freeze account, temporarily closed, or Other with a note), from the invoice page, the Renewal List or Actions Required. Recording it marks the outlet non-renewed and voids an open document so no reminder chases them. Every lapsed proforma raises an informational "Record why the merchant did not renew" entry until it is answered. **Analytics** breaks the period's non-renewed outlets down by reason, separates the temporary ones (who may come back), and links to the outlets still missing a reason.
* Renewal messages open with a general greeting — every reminder, receipt and payer email starts "Dear Valued Merchant," instead of the PIC's name, and names the document as a proforma or a quotation. The WhatsApp templates are re-submitted to Meta as `_v2` (`renewal_reminder_first_v2`, `_second_v2`, `_final_v2`, `renewal_payment_receipt_v2`) and must be approved before outbound dispatch is switched on.
* Term-neutral WhatsApp reminders — the approved `_v2` first and second reminders offer a 1-year or 6-month choice, which is wrong for an outlet whose agreed price covers one term. Term-neutral `renewal_reminder_first_v3` and `renewal_reminder_second_v3` are submitted to Meta, and a Renewal Settings switch moves those two reminders to `_v3` once Meta approves them (off by default). Until then, an invoice where any outlet's agreed price limits the term gets those two reminders by email only, and its timeline says WhatsApp was skipped and why. The final reminder and the receipt offer no term choice and are unchanged, and so are invoices priced from the catalog.
* Renewal tooltips — invoice and renewal states, billing-profile statuses, headline figures on Overview and Analytics, Actions Required reasons, and every manual action on an invoice (including why a disabled one is disabled) explain themselves on hover.
* Bukku export in Bukku's own import layout — the monthly file is the "Invoices (Credit Sales) – Extended Mode – MY" template column for column, matched to the customer by Bukku Contact Code (falling back to Legal Name, with the export screen listing invoices that have no code), with the income account, tax code and MyInvois classification code set in Renewal Settings. Title and item description use the document heading the PDF prints, and Payment Term and sales agent are the ones the document carried.
* Plans for every licence — a plan's **Licence** is free text (e.g. ESSENTIAL, MEAL, PREMIUM, FEAST, PLUS, SNACK, 2ND CENTRAL), the name the renewal book uses and the word printed on documents ("SLURP! <LICENCE> LICENSE RENEWAL"). A new licence is added in the Plan Catalog with no code change, and several plans may share one (two PLUS plans at different prices). A 2nd Central is its own outlet on a 2ND CENTRAL plan; it shares its franchise's document when grouped invoicing is on for that franchise (or when staff raise both together by hand), and the document then lists each line with its own licence under the heading "SLURP! LICENSE RENEWAL". The renewal book import switches grouped invoicing on for a franchise with a billed 2nd Central, unless staff switched it off.
* Renewal book import: **Renewal → Import** loads Finance's renewal book in one pass.
  - What it loads: plan and agreed price per outlet or franchise, renewal PIC and CCs, billing profile, ship-to address, reseller billing, and outlet status (Closed, Switched System, Discontinued, MIA and Terminated outlets are switched off; Freeze outlets go on a billing hold; Expired and Inactive are reported only). It never switches an outlet on.
  - Plans: each row's Licence Plan finds the plan with that licence, ignoring case, spaces and punctuation; where plans share a licence, the one at the book's price, else the closest. A licence with no plan in SIMS imports the row's contacts, billing details and flags without a plan and is listed under "Fix before commit". There are no plan choices on the form.
  - How it runs: staff run a dry run first, then commit. The report opens with a summary (Fix before commit, Will change, For information), each heading listing its rows by row number and FID:OID. Rows that cannot be matched to a SIMS outlet are reported, never guessed. Expiry dates are only compared, never written.
  - The book's price is final: catalog when it equals the plan's price, otherwise an agreed price. Committing approves every imported price in the committer's name, so nothing is left pending; a book with any price over the approval threshold needs the approve key to commit. The dry run lists every off-catalog price with plan, catalog price, book price and variance. Prices the import set earlier that the catalog or threshold has since moved over the threshold are approved again on commit (with the key); a price staff set, or rejected, is kept and reported. Staff edits made while a commit runs win.
  - What staff set in SIMS wins: prices, renewal PICs, an outlet switched on by hand, and hand-entered, Bukku-linked or confirmed billing profiles (only their empty fields are filled). Each disagreement is reported on its row.
  - Re-running the same book changes nothing, and every commit is recorded row by row.

Partially implemented or still preview-only:

* Renewal analytics dashboards
* Some operational dashboards and KPI surfaces
* Knowledge base publishing workflow

Planned but not implemented in the current app:

* Messaging webhook ingestion and outbound messaging orchestration
* Automated renewal reminder delivery
* Full CSAT messaging flow defined in the target-state product
* Queue/worker-based background processing from the target architecture

### ✅ Must-Have

* MessagingProvider Messaging integration (webhooks, templates, media, rate limits)
* Unified Inbox with role-based access, threaded view, collision control
* Ticketing system linked to FID/OID (with fallback disambiguation)
* SLA timers (FRT ≤ 5 min), ticket categories, statuses, internal notes, outcomes
* Auto-send CSAT on resolution (1–5 rating + optional comment)
* Renewal system based on outlet.expiry_date with message cadence (D-14, D-7, D-1, D+3)
* POS sync (daily) to fetch franchise/outlet metadata + expiry
* RBAC for roles (agent, sales, renewal, admin)
* Analytics dashboard: CSAT, ticket volume, FRT, ART, top issues, top merchants
* Data export, retention policy, PDPA compliance (right to erasure, audit log)

### 🟡 Should-Have

* Auto-classify inbound messages as lead vs support
* Lead capture (Messaging prompt, manual entry)
* Onboarding scheduling (real-time calendar, ICS, reminders)
* Internal KB lookup + canned replies
* BM language support
* Secondary channels: Email and web forms

### 🟠 Could-Have

* SSO (Google/Microsoft/Okta)
* QA tools (scorecards, conversation review)
* Customer portal for merchants

### ❌ Won’t-Have

* CRM replacement
* AI-only agents

---

## 🔄 5. Functional Workflows

### Inbound Ticket Flow

1. Merchant sends Messaging message
2. Ingestor verifies + emits event → creates/updates ticket
3. FID/OID resolved via phone → POS lookup
4. SLA timer starts; agent assigned
5. Agent triages with canned replies, internal notes
6. On resolve → CSAT sent; ticket archived

### Sales Lead Flow

1. New contact → prompt for name, biz, interest
2. If lead → auto-create lead ticket, route to sales manager
3. Sales rep follows up; books onboarding
4. Onboarding calendar shared with Merchant Success team

### Renewal Flow

1. Daily sync pulls outlet.expiry_date
2. Scheduler computes due renewals (within 60d)
3. Messaging template reminders sent (D-14, D-7, D-1, D+3)
4. Status updated based on reply or POS API push
5. Recovery attempt logged (with cap on attempts)

### CSAT Flow

1. On ticket `Resolved` → send CSAT template
2. User taps 1–5; optional comment
3. Aggregated by ticket, agent, FID/OID; used in dashboards

**Google Review trigger.** After a CSAT submission, if the **Support Service** rating is
Satisfied or Very Satisfied (3–4), the survey surfaces a public Google Review link for Slurp
Retail Tech Sdn Bhd, encouraging happy customers to leave a public review. Neutral/Dissatisfied
(1–2) responses are routed away from public channels — no link is shown. The decision uses the
Support Service rating only; the Product rating is captured for analytics. Link "shown" and
"clicked" are tracked and reported as a shown → clicked → conversion-rate funnel in CSAT Insights.

---

## 📊 6. Analytics & Insights

* Ticket volume: total, by category, by agent, by merchant
* SLA performance: FRT, ART, backlog aging
* CSAT: score distribution, response rate, agent-specific
* High-touch merchants: outlets with 5+ tickets/month
* Export: CSV, scheduled email summary
* Reopen rate tracking (recurring issues)

---

## ⚙️ 7. Technical Architecture

**Components:**

* Messaging Ingestor (webhook handler, signature verify)
* Conversation Orchestrator (template/session logic, retries)
* Ticket Service (CRUD, SLA timers, FID/OID linking, audit log)
* Renewal Scheduler (from outlet.expiry_date)
* CSAT Engine (on resolve trigger)
* POS Adapter (contact → outlet mapping, daily sync)
* Admin Portal (React UI, Inbox, ticket views, dashboards)
* AuthZ: Email/pass login + scoped RBAC (FID/OID scope)

**Infra:**

* MySQL 8.4 (tickets, renewals, users, POS metadata)
* Redis (session, rate limits)
* RabbitMQ (ingestion queue, retries, DLQ)
* MinIO (media files)
* Dockerized apps deployed via Coolify to VPS (Kuala Lumpur)
* TLS via Let’s Encrypt

**Security:**

* PDPA compliant (opt-in, erasure, least-privilege)
* Webhook signature verify
* Role + outlet scope enforcement
* IP allow-listing for admin UI access

---

## 🧠 8. Data Model (Key Tables)

* `ticket(fid, oid, contact_id, status, category, assigned_user, timestamps)`
* `contacts(name, email, role, source, respondio_contact_id, created_by_user_id, deleted_at)` ← the shared merchant-side person; soft-deleted, never hard-deleted
* `contact_phone_numbers(contact_id, phone, phone_normalized, is_primary)` ← one contact, many numbers; `phone_normalized` powers duplicate detection and Respond.io phone matching
* `contact_outlets(contact_id, franchise_id, outlet_id)` ← resolution table. `outlet_id IS NULL` means the contact represents **every** outlet under `franchise_id`
* `respondio_settings(routing_tag)` / `respondio_integration_secrets(key_id, secret_hash, …)` / `respondio_webhook_events(idempotency_key, processing_status, …)` ← the Respond.io bridge's config, keys, and idempotency ledger
* `csat_response(ticket_id, rating, comment, responded_at)`
* `renewal(fid, oid, due_date, status)` ← computed from `outlet.expiry_date`
* `renewal_attempt(renewal_id, channel, template, result)`
* `message(ticket_id, wa_message_id, content, media_sha256)`
* `user_scope(user_id, fid, oid)` ← RBAC scope
* `project(name, description, start_date, created_by_user_id)`
* `project_member(project_id, user_id, role)` ← Owner/Editor/Viewer, per-project access
* `project_item(project_id, parent_item_id, item_type, name, status, assigned_user_id, deleted_at)` ← phases and activities in one table
* `project_item_dependency(project_id, item_id, depends_on_item_id)` ← finish-to-start edges
* `project_item_comment(project_id, item_id, body, created_by_user_id)` ← mentions stored inline in `body`

---

## 📅 9. Milestones

**M1 – Ingestion & Ticketing (2 weeks)**

* Messaging webhook, ticket creation, FID/OID linking, inbox UI

**M2 – POS Sync + Metadata (1 week)**

* Daily sync of franchises/outlets; contact → outlet resolution

**M3 – Renewal & Scheduler (1 week)**

* Compute renewal reminders; frequency-capped Messaging sends

**M4 – CSAT Engine (0.5 week)**

* Trigger 1–5 rating on resolved; dashboards

**M5 – Sales Flow (1 week)**

* Lead capture, manual entry, assignment, onboarding scheduler

**M6 – Analytics Dashboard (1 week)**

* Ticket trends, CSAT, merchant insights

**M7 – Security & Compliance (1 week)**

* PDPA tools, audit log, rate limits, TLS

**M8 – Go-Live (0.5 week)**

* UAT, monitoring, backup validation, launch support

---

## ✅ 10. Success Metrics

| Metric                         | Target               |
| ------------------------------ | -------------------- |
| FRT (Median)                   | < 5 mins             |
| CSAT Response Rate             | > 60%                |
| Failed Renewal Recovery        | > 60%                |
| Winback Success                | > 10%                |
| Manual Workload Reduction      | > 40%                |
| CSAT + Score Delta             | +20% within 2 months |
| Top Merchants by Ticket Volume | Auto-flagged         |

---

## 📌 11. Final Notes

* System will launch with Messaging as the only messaging channel, followed by email/web forms.
* All messages and actions logged with audit trail.
* Future extensions: LLM agent replies, customer portal, multilingual auto-replies.
* Codebase will be containerized and deployed via Coolify with CI/CD.
* Initial templates (CSAT + Renewal Reminders) will be defined and localized (EN/BM).

> Updated per technical specification in TDD document【36†TDD.md】.
