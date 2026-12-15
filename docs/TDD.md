# SPEC-001 – Unified Engagement Platform for Support, Sales & Renewal Teams

## Background

**Context.** Support, Sales, and Renewal teams currently juggle fragmented tools (separate Messaging inboxes, email, forms, spreadsheets, ad‑hoc calendars). This creates repetitive work, slow first responses, inconsistent lead qualification, reactive renewal handling, and no unified customer history. The result is merchant friction, higher churn risk, and operational inefficiency.

**Vision.** A single Engagement Platform that centralizes multi‑channel conversations (Messaging first; email & forms), turns inbound messages into structured tickets/leads, links every contact to the correct POS account, schedules onboarding, and automates renewals/failed‑payment recovery—while logging CSAT and surfacing actionable insights.

**Primary users.**

* **Support Agents** – triage/resolve tickets, use canned replies/KB, collect CSAT.
* **Sales** – capture/qualify inbound leads, view history, book onboarding with Merchant Success.
* **Renewal/Retention** – proactive reminders, failed‑payment recovery, winback flows, outcome logging.
* **Ops/Analytics** – dashboard on CSAT, top issues, high‑risk merchants.

**Business goals (from PRD).** Reduce manual workload ~40%, achieve <5‑minute first response, +20% CSAT, 60% failed‑renewal recovery, 10% winback, and clear visibility of top ticket categories and high‑ticket merchants.

**Non‑goals (MVP).** Replace human agents; support every channel globally from day one (sequence Messaging → email → forms); build a full CRM.

**Constraints.** External messaging channel APIs are not integrated in the current app implementation; integrate securely with back‑office POS to fetch account context; role‑based access; real‑time scheduling; PDPA compliance (Malaysia); scalable ticket/lead infrastructure and analytics by agent/merchant/category.

**Implementation note.** Channel integration in this spec is design-only and not part of the current app release.

**Ticket creation rule (current).** Tickets are created and managed inside the app workflow.

## Current Implementation Snapshot

The current repository does not yet implement the full service split described below. Today, the live codebase is a single Next.js App Router application with:

* UI routes in `src/app/`
* API handlers in `src/app/api/`
* Shared server and integration logic in `src/lib/`
* MySQL access through `mysql2`
* MinIO-backed uploads
* POS and ClickUp integrations invoked from route handlers and shared library code

The current app already supports internal ticket workflows, merchant import/browsing, sales leads, onboarding appointments, user management, public forms, and selected analytics surfaces.

The Sales lead module now covers the full lead lifecycle: lead assignment (`leads.assigned_user_id`), manual lead creation, post-submission editing, per-lead **deals** (`deals` table — stage, amount, closed date, close lost reason, and an optional free-text `close_lost_remarks` kept only while the deal is Closed Lost) and **activity logging** (`lead_activities` table — Note/Email/Call/Task/Meeting/WhatsApp Message with type-specific fields; activities are editable and deletable via `PATCH`/`DELETE /api/leads/[leadId]/activities/[activityId]`, with `lead_activities.updated_at` set on edit). An activity may optionally be linked to one of the lead's deals via `lead_activities.deal_id` (FK to `deals.id`, `ON DELETE SET NULL`). There is a dedicated `/sales/deals` page with List and drag-and-drop Kanban views and a per-deal detail page at `/sales/deals/[dealId]`. Each deal keeps an append-only stage-movement audit log (`deal_activities` table — `created` and `stage_changed` events with `from_stage`/`to_stage`), written automatically on deal creation and stage change and surfaced on the deal detail page. The deals list (`GET /api/deals`) exposes a computed `last_activity_at` per deal — the newest of any linked lead activity and the deal's stage-movement log — and supports combinable from–to date-range filters by create date, last activity date, and close date (`createdFrom/createdTo`, `activityFrom/activityTo`, `closedFrom/closedTo`). Lead `source` is standardised to `web | mobile | manual`. Public demoform submissions also capture **marketing origin**: the form reads `utm_source`, `utm_medium`, `utm_campaign`, `gclid`, and `fbclid` from the landing URL (ads link directly to `/demoform`), submits them as hidden fields, and the `POST /api/leads` handler stores the raw params (`leads.utm_source/utm_campaign/gclid/fbclid`) plus a derived display label `leads.origin` via `deriveLeadOrigin` in `src/lib/leads.ts` (a Facebook click id or Facebook-family `utm_source` → `Facebook Ads`; a Google click id or Google `utm_source` → `Google Ads`; any other explicit `utm_source` → that source title-cased; otherwise `Organic / Direct`). The origin label is surfaced in the leads table, the new-lead notification email, and the lead-assigned email. The lead-assigned email also carries an **Open in WhatsApp** quick-action button linking to `https://wa.me/<number>`, where the lead's digits-only telephone is normalised by `src/lib/whatsapp.ts` (a leading `0` is replaced with `LEAD_WHATSAPP_COUNTRY_CODE`, default `60`). Facebook Ads conversions are tracked with a native Meta Pixel gated on `NEXT_PUBLIC_META_PIXEL_ID`: the base pixel (`PageView`) loads site-wide from the root layout and a `Lead` conversion fires from the demoform success handler with `source`/`business_type`/`language` params (single source of the Lead event — not duplicated in GTM). When `META_CAPI_ACCESS_TOKEN` is also set, the same `Lead` is additionally sent server-side via the Meta Conversions API from `POST /api/leads` (`src/lib/meta-capi.ts`) so conversions survive browser ad blockers; the browser and server events carry a shared client-generated `event_id` so Meta deduplicates them. Server-side user data (phone, name) is SHA-256 hashed per Meta's rules; IP, user-agent, and the `_fbc`/`_fbp` cookies (or an `fbc` synthesised from `fbclid`) are attached for match quality. See `docs/meta-pixel-tracking.md`. Each lead also carries a work `status` (`leads.status` — ENUM `Unworked | Worked`, defaulting to `Unworked`), editable from the lead edit dialog and filterable from the leads table (`GET /api/leads?status=`); logging any activity on a lead auto-advances an `Unworked` lead to `Worked`. Leads can be assigned to **any** active Sales & Marketing user regardless of role (`GET /api/users/sales-agents`); admins can reassign inline from both the leads table and the lead detail page. Assigning a lead to a new user sends that user a best-effort email notification (`src/lib/lead-assignment-notification.ts`) with the lead details and a link; a mail failure never blocks the assignment. The deal detail page (`/sales/deals/[dealId]`) also surfaces the linked lead's contact details (name, telephone, email, business info) via extra columns on `GET /api/deals/[dealId]`. Visibility is role-scoped: a Sales & Marketing `User` sees only leads/deals assigned to them, while `Admin`/`Super Admin` see all and can filter the deals page by assignee. See `src/lib/leads.ts`, `src/lib/deals.ts`, `src/lib/lead-activities.ts`, and `src/lib/deal-activities.ts` for the shared logic (stage/field reconciliation, activity validation, and deal audit logging live there).

Sales appointments (`sales_appointments` table, `/sales/appointments` page) sync to Google Calendar via the shared `src/lib/google-calendar.ts` helpers: the table carries the same `google_calendar_id`/`google_event_id`/`google_event_etag`/`google_synced_at`/`google_sync_status`/`google_sync_error` columns as `onboarding_appointments`, and create/edit/cancel/complete each re-sync a one-hour event (fail-open — sync failures are recorded on the row, never block the API). Sales events target `GOOGLE_CALENDAR_SALES_ID`, falling back to `GOOGLE_CALENDAR_ID`; they invite the appointment creator as an attendee (`sendUpdates=all`, sales events only), and Online appointments carry comma-separated `participant_emails` plus an auto-created Google Meet conference whose link persists to `sales_appointments.google_meet_link`. Meeting locations use the shared Google Places picker (`src/components/google-place-picker.tsx`, extracted from the onboarding schedule page) with structured storage (`google_place_id`/`google_maps_uri`/`location_lat`/`location_lng`) on both `sales_appointments` and `lead_activities`. A lead **Meeting** activity can optionally create a pending sales appointment (`createAppointment` flag on `POST /api/leads/[leadId]/activities`), prefilled from the lead's details via `createSalesAppointment` in `src/lib/sales-appointments.ts`; the created appointment id persists on `lead_activities.sales_appointment_id`, so editing the activity cascades to a still-Pending appointment (reschedule/location updates via `updateSalesAppointmentFromActivity`; outcome→Canceled, type change, or activity deletion auto-cancel via `cancelSalesAppointment`) — Completed/Canceled appointments are never touched.

The **Project Tracker** module (`/projects`, `src/app/api/projects/**`) gives Product & Engineering multi-project progress tracking. Data model:

* `projects` — name, description, `start_date`, `created_by_user_id`.
* `project_members` — the per-project access boundary, `role ENUM('Owner','Editor','Viewer')`, unique on `(project_id, user_id)`. Exactly one Owner per project, enforced in the transfer transaction rather than by a constraint (MySQL has no partial unique index).
* `project_items` — phases **and** activities in one table with a self-referential `parent_item_id`; `chk_project_items_shape` asserts a Phase has no parent and an Activity must have one. One table was chosen because dependencies *and* comments must target either kind — two tables would force pairs of nullable FKs with CHECKs on both, and every read into a UNION. `UNIQUE KEY (id, project_id)` exists so the dependency and comment tables can use composite FKs, making "same project only" a database guarantee.
* `project_item_dependencies` — finish-to-start edges (`item_id` waits for `depends_on_item_id`), composite FKs onto `(id, project_id)`, plus a no-self CHECK and a uniqueness key.
* `project_item_comments` — mentions are **not** a join table; they live inline in `body` as canonical `@[Display Name](userId)` markers.

Authorisation has two independent layers: the `/projects` page-access key gates entry to the module, while `project_members` decides which projects a user sees. `requireProjectAccess` in `src/app/api/projects/helpers.ts` is the single entry point for every project-scoped route; it returns **404** (not 403) for a project the caller cannot see, so existence is never leaked. `resolveEffectiveRole` in `src/lib/projects.ts` holds the one documented exception to "non-members cannot view": a Super Admin gets `SuperAdminReadOnly`, able to read any project for support but never an implicit Owner and unable to edit or comment.

Soft delete is a `project_items.deleted_at` flag that is deliberately **never cascaded** to children: an item is effectively deleted when its own or its parent's flag is set (one `LEFT JOIN` on the parent). Restoring a phase therefore restores exactly the activities that were not deleted individually, with no bookkeeping column; restoring an activity under a deleted phase 409s. Comments and history survive intact because soft delete never touches those rows.

Cycle rejection lives in `src/lib/project-dependencies.ts` (`findDependencyConflict` → `self | duplicate | ancestor | cycle`) and runs in memory over the project's whole edge set — one query plus an O(V+E) walk, which at these sizes beats a `WITH RECURSIVE` query and, unlike SQL, is unit-testable. The `ancestor` case catches a phase depending on its own activity, which the edge set alone would miss. Both this and the ownership transfer run inside `withProjectLock`, which takes `SELECT id FROM projects WHERE id = ? FOR UPDATE` as a per-project mutex — two concurrent dependency inserts can each be acyclic in isolation yet close a loop together. Unmet-prerequisite flags need no traversal (finish-to-start only cares about direct predecessors) and treat deleted prerequisites as satisfied, otherwise a dependent item could never clear its flag.

Notifications (`src/lib/project-notifications.ts`) follow the `onboarding-appointment-notification.ts` shape — pure builder, pure recipient resolver, injectable `sendMail` — but use **one** template shell for all four event types rather than the repo's usual one-notifier-per-event duplication. Recipients are the item assignee, @mentioned users, and every project member, delivered as a **single** SMTP message to a deduped address list (there is no queue, so N synchronous sends per event would be both slow and spammy). The actor is always excluded, and a status save that does not move the status sends nothing. Ownership transfer is the one event that intentionally includes the actor, since both the previous and the new Owner are parties to it. Deep links reuse `resolveAppBaseUrl`, so the module adds no env vars.

The dependency diagram uses `@xyflow/react` with layout computed by our own pure `computeGraphLayout` (`src/lib/project-graph.ts`) — topological rank via Kahn's algorithm for the x axis, phase-grouped item order for y — rather than adding dagre or elk for a two-level hierarchy. Items left unranked by a cycle are parked in a final column rather than dropped, so the graph never silently loses work.

The diagram is the **authoring** surface for project structure: phases and activities are created there (`New phase` on the canvas, `Add activity` on each phase node) and dependencies are created by dragging between node handles, which POSTs to the dependencies route and inherits the same server-side conflict checks. The Overview list stays the place to change status, edit, delete, and restore. Two encodings are kept orthogonal so both read at once: **line style** carries what an edge joins (`GraphEdge.kind` — solid for phase-to-phase, dotted whenever an activity is at either end), while **colour** carries dependency state (amber unmet, emerald satisfied). `computeGraphLayout` also returns `unlinkedPhaseIds` — live phases with no dependency edge to another *live phase* — which the UI surfaces as a per-node warning plus a header count. Activity links deliberately do not satisfy that rule, and a single-phase project is exempt since it has nothing to link to. Node positions are derived from the ranking, so dragging nodes is disabled; the zoom slider drives the viewport through `useReactFlow`, which is why the canvas is wrapped in a `ReactFlowProvider`.

Each node renders an icon-plus-title header with a `DropdownMenu` of node actions (edit, add activity, set status, comments, delete — or restore when the item is soft-deleted) and a quick delete button, then a divider and the item's status, dates, and assignee. Interactive controls inside a node carry the `nodrag` class so xyflow does not read a click as the start of a canvas gesture. The status/delete/restore writes and their 409 confirmation round-trips live in the shared `useProjectItemActions` hook (`src/app/(app)/projects/[projectId]/use-project-item-actions.ts`), consumed by both the diagram and the Overview list so the two surfaces cannot drift — in particular, both replay the same request with `confirmIncompleteChildren` / `confirmDependents` once the user agrees.

All date fields in the module use the shared `DateTimePicker` (`mode="date"`) rather than a raw `<input type="date">`, matching the sales dialogs.

### Current Architecture Notes

* The app is currently deployed as one web application rather than separate `api/`, `worker/`, and `packages/shared/` services.
* The schema in `schema.sql` is the current operational schema and should be treated as the source of truth for implemented tables.
* Redis-, RabbitMQ-, and webhook-driven messaging components in this document are target-state design, not current runtime dependencies (with the exception of Redis, which is now used in production for rate limiting — see Rate Limiting below).
* The Renewal & Retention module is live end to end: plan catalog, subscription projection, renewal contacts, nightly detection, proformas with PDFs, the merchant renewal link, CommercePay checkout, the signed callback, licence extension, tax invoices and receipts, POS push-back, analytics and the Bukku export. See "Renewal post-payment pipeline" below.

#### Session / Authentication Architecture

Sessions use **opaque tokens** rather than storing user IDs directly in cookies.

* **Token generation:** `randomBytes(32).toString("hex")` produces a 64-character hex token stored only in the `sims-auth` httpOnly cookie.
* **Server-side sessions table:** the raw token is SHA-256 hashed before DB storage; the `sessions` table only ever holds `token_hash CHAR(64)`. The plaintext token never touches the database.
* **`requireAuthenticatedUser(request)`** (exported from `src/lib/auth.ts`): hashes the cookie value, JOINs `sessions` with `users`, validates `expires_at`. All 45 protected API routes use this exclusively — there is no path that accepts a raw user ID from a cookie.
* **`createSession(userId, remember)`**: inserts the hashed token into the `sessions` table and returns the raw token for the cookie. TTL is 7 days (30 days when "remember me" is set).
* **`deleteSession(rawToken)`**: deletes the session row by hash (used on logout).
* Cookie flags: `httpOnly: true`, `sameSite: "strict"`, `secure: true` in production.
* **Password reset** deletes all sessions for the affected user (`DELETE FROM sessions WHERE user_id = ?`) to invalidate concurrent sessions on credential change.

### Current Gaps to Track

* Renewal reminders are generated but not yet dispatched: Respond.io messaging waits on Meta template approval and the `dispatch_enabled` setting.
* Messaging-provider webhook ingestion is not implemented.
* Automated renewal messaging (outbound) and full CSAT flow are not implemented.
* Automated test coverage is minimal and currently focused on shared timezone helpers.
* RabbitMQ is not a current runtime dependency; Redis is required in production for rate limiting (in-memory fallback for local dev).

## Requirements

**MoSCoW Prioritization**

**Must Have**

* **MessagingProvider Messaging integration:** Receive webhooks for inbound messages, send Messaging messages, handle media, message status, and rate‑limit/backoff compliance.
* **Ticketing with POS linking:** Every thread auto‑or manually assigned a **FID** (Franchise) and **OID** (Outlet). Link via phone → FID/OID lookup; allow manual disambiguation when multiple outlets match; audit trail for changes.
* **Unified inbox & triage:** Threaded conversation view, assignment, collision control, internal notes, mentions, canned replies, categories, priority, SLA timers (FRT ≤ 5 min, ART tracked), and escalation.
* **Lifecycle & outcomes:** Statuses: New, Open, Pending Merchant, Pending Internal, Resolved, Closed; outcomes logged (Resolved, Info Provided, Escalated L2, Bug Filed, Lead Qualified, Renewal Recovered, Winback).
* **CSAT capture via Messaging:** 1–5 rating + optional comment auto‑sent on resolution with opt‑out. Store per ticket and aggregate by FID/OID/agent.
* **Renewal & failed‑payment recovery:** Ingest billing/renewal events from POS; send reminder/recovery templates; log attempts/outcomes; prevent spam via frequency caps.
* **RBAC:** Roles (Agent, Sales, Renewal, Supervisor, Admin) with scoped access by FID and outlet; PII field‑level controls.
* **Observability & analytics:** Dashboards for volume by category, FRT/ART, CSAT, reopen rate, backlog age, top merchants by tickets, recovery rate; export (CSV) and scheduled email.
* **Security & compliance (PDPA):** Consent/opt‑in state, right‑to‑erasure tools, audit logging, encryption in transit/at rest, data retention policy, least‑privilege access, incident logging.
* **Scalability & reliability:** Multi‑tenant by FID/OID, idempotent webhooks, retries with DLQ, 99.9% uptime target, structured logs/metrics/traces.

**Should Have**

* **Lead capture & qualification:** Auto‑classify inbound as Support vs Sales using entry points/keywords; capture lead fields; handoff to Sales with SLA.
* **Onboarding scheduling:** Share booking links, two‑way calendar sync, reminders (Messaging + email), ICS files, MS PIC assignment before approval, and SMTP email notifications to Merchant Success admins, assigned MS PICs, and submitters as appointments move through submission, approval, and completion.
* **Knowledge base integration:** Internal KB search and suggested replies.
* **Multilingual support:** EN + BM (Bahasa Malaysia) for templates and UI labels.
* **Email + Web form channels:** Secondary intake mapping to tickets with same FID/OID model.

**Could Have**

* **SSO (Google/Microsoft/Okta).**
* **Quality tooling:** QA scorecards, conversation review, coaching.
* **Customer portal:** Track ticket status and history for merchants.

**Won’t Have (MVP)**

* Full CRM replacement.
* Social channels beyond Messaging (e.g., FB/IG DM) in MVP.
* Automated LLM agent handling without human‑in‑the‑loop.

## Method

The sections below describe the intended target-state architecture. Use them for direction-setting and future design, but verify current implementation details against the live codebase before making assumptions about what already exists.

### Architecture Overview (MVP)

**High‑level components**

* **Messaging Ingestor (Webhook API):** Validates `X-Hub-Signature-256`, parses inbound messages/statuses, 200‑OK fast, emits domain events to a queue.
* **Conversation Orchestrator:** Tracks 24‑hour session state, selects/send templates, enforces rate‑limit/backoff, deduplicates events by Messaging `message_id`.
* **Ticket Service:** Creates/updates tickets, auto‑assigns **FID/OID** from POS Adapter, supports statuses/SLAs, categories, assignments, internal notes, outcomes, and audit.
* **POS Adapter & Sync:** Resolves contact → **FID/OID** via POS backend; provides franchise/outlet metadata; runs a **daily full sync** of franchises/outlets (no inbound billing webhooks).
* **Renewal/Recovery Service:** Computes renewals from `outlet.expiry_date`, schedules Messaging template reminders, applies frequency caps, logs recovery outcomes.
* **CSAT Service:** On `Resolved` status, triggers Messaging rating flow (1–5 + comment), aggregates by FID/OID/agent.
* **User/Admin Portal:** Unified inbox (threads, filters, search), ticket view, canned replies, SLA indicators, dashboards.
* **AuthN/Z:** Email/password + RBAC (Agent, Sales, Renewal, Supervisor, Admin); scope by FID/OID.
* **Observability:** Structured logs, metrics, traces; alerts on webhook failure rates, send failures, SLA breaches.

**Data & infrastructure (on VPS / dedicated DC in Kuala Lumpur)**

* **Relational DB:** MySQL 8.4 LTS (tickets, contacts, franchises/outlets, messages, renewals, CSAT, users, roles).
* **Cache/coordination:** Redis (sessions, rate‑limits, short‑lived lookups).
* **Queue:** RabbitMQ (idempotent event processing, DLQ for poison messages).
* **Object storage:** MinIO (media from Messaging: images, voice notes, docs) with lifecycle rules.
* **Reverse proxy/TLS:** NGINX + Let’s Encrypt (ACME HTTP‑01) for public webhook endpoints.
* **Containerization:** Docker Compose for MVP (one host), with network segregation (frontend, backend, data planes).

**Security & compliance**

* Verify webhook signatures; store only necessary PII; encryption in transit/at rest; audit logs; admin export & erasure tools; IP allow‑listing to admin portal; secret rotation.

**SLA & resilience**

* FRT timer starts at first inbound; ART tracked per status change; retries with exponential backoff; DLQ with operator UI; health checks and circuit breakers on external calls (MessagingProvider API, POS).

```plantuml
@startuml
skinparam componentStyle rectangle
skinparam wrapWidth 200

actor Merchant
actor Agent

package "Public Internet" {
  [NGINX] -down-> (Messaging Ingestor)
}

cloud "MessagingProvider Messaging API" as WA
WA -left-> (Messaging Ingestor)

queue "RabbitMQ" as MQ

(Messaging Ingestor) -right-> MQ : events

component "Conversation Orchestrator" as Orchestrator
component "Ticket Service" as Ticket
component "POS Adapter & Sync" as POS
component "Renewal/Recovery" as Renewal
component "Scheduler (Cron)" as Cron
component "CSAT Service" as CSAT
component "AuthN/Z" as Auth
component "User/Admin Portal (Web)" as Web

MQ -down-> Orchestrator
MQ -down-> Ticket
MQ -down-> Renewal
Ticket -down-> CSAT : on Resolved

Orchestrator -left-> WA : send messages/templates
Cron -down-> POS : daily sync franchises/outlets
POS -down-> Ticket : FID/OID resolution
Cron -right-> Renewal : compute from outlet.expiry_date

database "MySQL 8.4 LTS" as PG
rectangle "Redis" as Redis
folder "MinIO (media)" as S3

Ticket -down-> PG
Orchestrator -down-> Redis
Ingestor -down-> Redis
Ticket -down-> S3

Agent --> Web
Web --> Ticket
Web --> Auth

Merchant --> WA : chats
@enduml
```

### Data Model (MySQL) — FID/OID–centric

**MySQL Settings (MVP)**

* Engine: **InnoDB**; Charset/Collation: **utf8mb4 / utf8mb4_0900_ai_ci** (emoji-safe).
* Strict mode ON; SQL_SAFE_UPDATES OFF; `sql_require_primary_key=ON`.
* Timezone stored as UTC. The application uses `Asia/Kuala_Lumpur` for all user-facing display, date filters, exports, dashboard "today/yesterday" metrics, and analytics date/hour/month buckets.
* SQL calendar grouping uses a fixed `+08:00` conversion from UTC instead of named timezone tables, so environments do not need MySQL timezone data loaded.

**Core tables** (abridged DDL; implement all FKs + indices):

```sql
-- Franchise & Outlet
CREATE TABLE franchise (
  fid BIGINT PRIMARY KEY,
  name VARCHAR(255) NOT NULL,
  status ENUM('active','suspended') NOT NULL DEFAULT 'active',
  renewal_date DATE NULL,
  created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
  updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE outlet (
  oid BIGINT PRIMARY KEY,
  fid BIGINT NOT NULL,
  name VARCHAR(255) NOT NULL,
  timezone VARCHAR(64) NOT NULL DEFAULT 'Asia/Kuala_Lumpur',
  address JSON NULL,
  created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
  updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  CONSTRAINT fk_outlet_franchise FOREIGN KEY (fid) REFERENCES franchise(fid)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

-- Users & RBAC
CREATE TABLE user (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  email VARCHAR(255) NOT NULL UNIQUE,
  name VARCHAR(255) NOT NULL,
  password_hash VARCHAR(255) NOT NULL,
  role ENUM('agent','sales','renewal','supervisor','admin') NOT NULL,
  created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE user_scope (
  user_id BIGINT NOT NULL,
  fid BIGINT NULL,
  oid BIGINT NULL,
  PRIMARY KEY(user_id, fid, oid),
  CONSTRAINT fk_scope_user FOREIGN KEY(user_id) REFERENCES user(id),
  CONSTRAINT fk_scope_franchise FOREIGN KEY(fid) REFERENCES franchise(fid),
  CONSTRAINT fk_scope_outlet FOREIGN KEY(oid) REFERENCES outlet(oid)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

-- Contacts (Messaging-first)
CREATE TABLE contact (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  wa_phone_e164 VARCHAR(32) NOT NULL,
  display_name VARCHAR(255) NULL,
  email VARCHAR(255) NULL,
  UNIQUE KEY uq_contact_phone (wa_phone_e164)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE contact_outlet (
  contact_id BIGINT NOT NULL,
  oid BIGINT NOT NULL,
  is_primary TINYINT(1) NOT NULL DEFAULT 0,
  PRIMARY KEY (contact_id, oid),
  CONSTRAINT fk_co_contact FOREIGN KEY(contact_id) REFERENCES contact(id),
  CONSTRAINT fk_co_outlet FOREIGN KEY(oid) REFERENCES outlet(oid)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

-- Tickets
CREATE TABLE ticket (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  fid BIGINT NOT NULL,
  oid BIGINT NOT NULL,
  contact_id BIGINT NOT NULL,
  status ENUM('new','open','pending_merchant','pending_internal','resolved','closed') NOT NULL DEFAULT 'new',
  priority ENUM('low','normal','high','urgent') NOT NULL DEFAULT 'normal',
  category_id BIGINT NULL,
  assigned_user_id BIGINT NULL,
  first_response_at DATETIME NULL,
  resolved_at DATETIME NULL,
  closed_at DATETIME NULL,
  created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  CONSTRAINT fk_ticket_franchise FOREIGN KEY(fid) REFERENCES franchise(fid),
  CONSTRAINT fk_ticket_outlet FOREIGN KEY(oid) REFERENCES outlet(oid),
  CONSTRAINT fk_ticket_contact FOREIGN KEY(contact_id) REFERENCES contact(id),
  CONSTRAINT fk_ticket_assignee FOREIGN KEY(assigned_user_id) REFERENCES user(id),
  KEY idx_ticket_status_created (status, created_at),
  KEY idx_ticket_fid_oid (fid, oid)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE category (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  name VARCHAR(100) NOT NULL,
  UNIQUE KEY uq_category_name (name)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

-- Messages (Messaging)
CREATE TABLE message (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  ticket_id BIGINT NOT NULL,
  direction ENUM('in','out') NOT NULL,
  wa_message_id VARCHAR(128) NULL,
  type ENUM('text','image','audio','video','document','location','interactive') NOT NULL,
  content_text TEXT NULL,
  media_key VARCHAR(512) NULL,
  media_mime VARCHAR(128) NULL,
  media_sha256 VARCHAR(128) NULL,
  sent_at DATETIME NULL,
  received_at DATETIME NULL,
  created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT fk_msg_ticket FOREIGN KEY(ticket_id) REFERENCES ticket(id),
  UNIQUE KEY uq_wa_message_id (wa_message_id),
  FULLTEXT KEY ftx_message_text (content_text)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

-- CSAT
CREATE TABLE csat_response (
  ticket_id BIGINT PRIMARY KEY,
  rating TINYINT NOT NULL CHECK (rating BETWEEN 1 AND 5),
  comment TEXT NULL,
  responded_at DATETIME NOT NULL,
  CONSTRAINT fk_csat_ticket FOREIGN KEY(ticket_id) REFERENCES ticket(id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

-- Renewals & Recovery
CREATE TABLE renewal (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  fid BIGINT NOT NULL,
  oid BIGINT NOT NULL,
  cycle_start DATE NOT NULL,
  due_date DATE NOT NULL,
  amount_cents BIGINT NOT NULL,
  currency CHAR(3) NOT NULL,
  status ENUM('due','paid','failed','cancelled') NOT NULL DEFAULT 'due',
  last_attempt_at DATETIME NULL,
  CONSTRAINT fk_renewal_franchise FOREIGN KEY(fid) REFERENCES franchise(fid),
  CONSTRAINT fk_renewal_outlet FOREIGN KEY(oid) REFERENCES outlet(oid)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE renewal_attempt (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  renewal_id BIGINT NOT NULL,
  channel ENUM('messaging','email','call') NOT NULL,
  template_name VARCHAR(128) NULL,
  result ENUM('sent','bounced','delivered','failed','replied','paid') NOT NULL,
  error_code VARCHAR(64) NULL,
  created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT fk_attempt_renewal FOREIGN KEY(renewal_id) REFERENCES renewal(id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

-- Audit & Webhooks
CREATE TABLE audit_log (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  actor_user_id BIGINT NULL,
  entity_type VARCHAR(64) NOT NULL,
  entity_id BIGINT NOT NULL,
  action VARCHAR(64) NOT NULL,
  before_json JSON NULL,
  after_json JSON NULL,
  created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE webhook_event (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  provider VARCHAR(32) NOT NULL,
  event_type VARCHAR(64) NOT NULL,
  delivery_id VARCHAR(128) NULL,
  payload_hash CHAR(64) NOT NULL,
  received_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  processed_at DATETIME NULL,
  status ENUM('received','processed','failed','dlq') NOT NULL DEFAULT 'received',
  UNIQUE KEY uq_payload_hash (payload_hash)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

-- Sessions (current implementation — opaque token auth)
CREATE TABLE sessions (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
  user_id BIGINT NOT NULL,
  token_hash CHAR(64) NOT NULL,   -- SHA-256 of the raw cookie token; plaintext never stored
  remember BOOLEAN NOT NULL DEFAULT FALSE,
  expires_at DATETIME(3) NOT NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  last_seen_at DATETIME(3) DEFAULT NULL,
  UNIQUE KEY uniq_session_token_hash (token_hash),
  INDEX sessions_user_idx (user_id, expires_at),
  CONSTRAINT fk_sessions_user_id FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;
```

> **`csat_tokens` note:** the `token` column has been renamed to `token_hash CHAR(64)`. The SHA-256 of the raw UUID token is stored; the plaintext token is only ever present in the survey URL and is never persisted. Application code hashes the URL token before querying the table.

> **CSAT Google Review trigger.** `csat_responses` carries two funnel columns —
> `google_review_shown_at` and `google_review_clicked_at` (both `DATETIME(3)`, nullable). On
> submission, if the Support Service score normalizes to ≥3 (Satisfied/Very Satisfied) **and**
> `CSAT_GOOGLE_REVIEW_URL` is configured, the survey shows a Google Review link for Slurp Retail
> Tech Sdn Bhd and stamps `google_review_shown_at`. A fire-and-forget `POST
> /api/csat/[token]/review-click` stamps `google_review_clicked_at` (idempotent). The eligibility
> decision lives in `src/lib/csat-google-review.ts`, whose score mapping mirrors the analytics
> `SCORE_CASE_SQL`. The URL is returned by `GET /api/csat/[token]` only for qualifying responses —
> never leaked for low scores. CSAT Insights reports the shown → clicked → conversion-rate funnel.

**Message search strategy.** Use FULLTEXT on `message.content_text` for quick phrase search; add `ticket_id` filter and date ranges to keep result sets small.

**Contact → FID/OID resolution.** *(Implemented — see the Contacts delta below; this supersedes the `contact_outlet` sketch above.)*

* Primary: match the inbound contact to a `contacts` row by stored `respondio_contact_id`, then by any `contact_phone_numbers.phone_normalized`, then by `contacts.email`. A hit on phone or email backfills `respondio_contact_id`.
* Then read that contact's `contact_outlets` rows: exactly one outlet-specific row auto-links the ticket; rows all under one franchise (franchise-wide, or several outlets) pre-fill `tickets.fid` and leave `needs_outlet_match = 1`; zero rows or rows spanning more than one franchise flag the ticket with no pre-fill.
* Fallback: the agent resolves the ambiguity on the ticket. Because every flagged ticket has a finite candidate set — the contact's outlet-specific rows, plus every outlet under any franchise-wide row (loaded from `/api/merchants/{fid}/outlets`) — the outlet is picked from a dropdown that fills both `fid` and `oid` at once; `src/lib/ticket-outlet-choices.ts` builds and de-duplicates that set. When `tickets.fid` was pre-filled, the list is narrowed to that franchise. Manual `fid`/`oid` entry remains available for a contact with no usable mappings, or an outlet not mapped yet.
* Either way SIMS resolves the names back for confirmation, and the confirmed pair is persisted into `contact_outlets` — unless a franchise-wide row already covers that franchise, in which case nothing is written.

### Data Model Delta — Contacts & Respond.io Automation (Implemented, migrations 024–025)

```sql
-- 024: the shared merchant-side person
contacts(id, name, email, role, source ENUM('staff','respond_io'),
         respondio_contact_id UNIQUE NULL, created_by_user_id NULL,
         deleted_at NULL, deleted_by_user_id NULL, created_at, updated_at)
contact_phone_numbers(id, contact_id, phone, phone_normalized, is_primary,
         UNIQUE(contact_id, phone_normalized))
contact_outlets(id, contact_id, franchise_id VARCHAR(120), outlet_id VARCHAR(120) NULL,
         created_by_user_id NULL, UNIQUE(contact_id, franchise_id, outlet_id))

-- 025: the Respond.io bridge
ALTER TABLE tickets
  MODIFY fid VARCHAR(120) NULL, MODIFY oid VARCHAR(120) NULL,
  ADD source ENUM('support_form','manual','respond_io') NOT NULL DEFAULT 'support_form',
  ADD respondio_contact_id VARCHAR(64) NULL,
  ADD contact_id BIGINT NULL REFERENCES contacts(id) ON DELETE SET NULL,
  ADD needs_outlet_match TINYINT(1) NOT NULL DEFAULT 0;
ALTER TABLE clickup_task_requests MODIFY fid VARCHAR(120) NULL, MODIFY oid VARCHAR(120) NULL;
respondio_settings(id, routing_tag, updated_at, updated_by)
respondio_webhook_events(id, event_type, respondio_contact_id, idempotency_key UNIQUE,
         payload_raw, secret_valid, processing_status, error_message, result_summary,
         ticket_id, received_at, processed_at)
respondio_integration_secrets(id, key_id UNIQUE, secret_hash, secret_prefix, secret_last4,
         created_by_user_id, created_at, revoked_at, revoked_by_user_id, last_used_at)
```

Design decisions worth knowing before changing any of this:

* **`contact_outlets.outlet_id IS NULL` means franchise-wide** — the contact represents every
  outlet under `franchise_id`, including ones opened later. One nullable column replaces a row per
  outlet that would otherwise go stale.
* **`franchise_id` / `outlet_id` are VARCHAR business keys with no FK.** `merchant_outlets` already
  relates to `merchants` by `merchant_external_id` rather than an FK, and `merchant_outlets.external_id`
  is not unique on its own (the unique key is composite), so it is not a valid FK target. Both are
  `VARCHAR(120)` to match `merchants.external_id`.
* **The overlap rules are enforced in the application, not the schema.** The UNIQUE key misses two
  franchise-wide rows (MySQL treats NULLs as distinct) and cannot express "a franchise-wide mapping
  and an outlet-specific mapping under the same franchise must not coexist". Both live in
  `src/lib/contact-mappings.ts` and are re-checked inside a transaction holding a row lock on the
  contact — see `withContactLock` in `src/app/api/contacts/helpers.ts`.
* **`tickets.fid`/`oid` became nullable and wider as a correction**, not a new feature: a Respond.io
  ticket may resolve to no outlet, or only to a franchise, and `VARCHAR(2)` could never hold a real
  5-digit outlet id. `clickup_task_requests` carried the same two undersized columns.
* **Status transitions are guarded by the current status, not a message counter.** Respond.io's
  outgoing-message event (`message.sent`) advances a ticket from `Open` to `In Progress` — "first agent message" is
  expressed as "only a ticket still at `Open`", so later replies are no-ops and a ticket an agent
  moved to `Pending Customer` is never dragged back. `handleMessageSent` re-asserts the status in
  the `UPDATE`'s `WHERE`, so two deliveries racing past the ledger still write once.
* **Idempotency is insert-first.** `respondio_webhook_events.idempotency_key` is UNIQUE and the
  endpoint inserts before processing; a redelivery loses the insert and returns having done nothing.
  A check-then-insert would let two concurrent deliveries both pass.
* **Secrets are sha256, deliberately not scrypt.** These are 128-bit random tokens verified on every
  inbound call, not low-entropy human passwords; scrypt would add ~100 ms per event for no gain.
  The raw value is returned once, at issue, and is not recoverable. Up to two keys stay active so
  rotation has a grace window while n8n is updated.
* **Soft delete hides children without touching them.** Everything reads `contacts.deleted_at IS NULL`,
  so a deleted contact's `contact_outlets` and `contact_phone_numbers` rows stay for audit. Respond.io
  still *matches* a soft-deleted contact (otherwise every event would duplicate it) but never
  auto-links or revives it — the ticket is flagged for manual review instead.

### CSAT Link on Ticket Close — Respond.io Outbound (Implemented)

Closing a Respond.io-sourced ticket sends the merchant their CSAT survey link automatically,
in the conversation they already used. This is the integration's **only outbound direction**;
everything else in the Respond.io bridge is inbound.

**Transport.** SIMS POSTs to an n8n webhook (`n8n/sims-csat-link-send.json`), which sends the
message through the Respond.io node's *Send a Message* action with **Channel Type =
Last Interacted Channel**. SIMS does not call `api.respond.io` directly: Respond.io's own
Webhooks and HTTP Request steps are Advanced-plan features, so the whole bridge — both
directions — rides the n8n integration. Config is two env vars,
`RESPONDIO_CSAT_WEBHOOK_URL` and `RESPONDIO_CSAT_WEBHOOK_SECRET` (sent as
`x-sims-webhook-secret`, separate from the inbound `RESPONDIO_WEBHOOK_SECRET`). An unset URL
means "not configured" and the send is skipped silently.

**No schema change.** `ticket_history` already carries the CSAT audit fields the manual share
button writes, and they are exactly the state this feature needs. The automatic send writes the
same `csat_link_shared` row, which makes the ticket page's CSAT status flip to `Send` on the
next read *and* is itself the guard against sending twice. A failure writes
`csat_auto_send_failed` with the reason.

**Modules.**

| File | Role |
|---|---|
| `src/lib/csat-message.ts` | The message copy, and the only place it lives. Import-free and server-API-free, so the client-side tickets page can use it for the manual share button too. |
| `src/lib/respondio-csat.ts` | The skip decision and the `fetch` to n8n. Unit-tested under `node --test`, which cannot resolve the `@/` alias, so it uses no aliased imports. |
| `src/lib/csat-link.ts` | The database half: `issueCsatLink` (extracted from the manual share route so both paths mint identical tokens) and `sendCsatLinkForClosedTicket`, the orchestrator. |
| `src/app/api/tickets/[ticketId]/route.ts` | Calls the orchestrator on the transition into a closed status. |

**Design decisions.**

* **Only the transition into a closed status fires it.** The PATCH route already computes
  `transitionedToClosed` to stamp `closed_at`; reusing it means re-saving an already-closed
  ticket sends nothing, with no extra state to track.
* **The send is after the commit and non-fatal.** The close is what the agent asked for and has
  already succeeded. Failing the PATCH over a messaging hiccup would report a close that did
  happen as failed, and invite a retry that re-applies nothing. The outcome comes back in the
  response body so the tickets page can toast the truth: sent, or "share it manually".
* **An already-shared link suppresses the automatic send.** An agent who used the share button
  before closing must not cause a second survey seconds later. The check reads the same history
  fields the ticket page reads, legacy names included, so a link shared before this feature
  existed still counts.
* **Tickets with no `respondio_contact_id` are skipped, not phone-matched.** A support-form
  ticket has no Respond.io conversation; identifying the contact by phone instead would create
  Respond.io contacts out of support-form numbers. Those tickets keep the manual share button.
* **Token issuing was extracted rather than duplicated.** `issueCsatLink` is shared by the
  manual and automatic paths, so link shape, 3-day TTL, and the supersede-then-mint behaviour
  cannot drift between them. It stays schema-tolerant via `csat-schema.ts` (`token_hash` vs the
  legacy plaintext `token`, `ticket_id` vs `request_id`).
* **The link is built from `APP_BASE_URL`.** The manual path reads `window.location.origin`;
  a server-side send has no window, so a wrong `APP_BASE_URL` sends merchants a dead link.
  That makes it a hard requirement of the feature, not just of email. It is also what the
  survey page's absolute OG image URL is built from.
* **The message copy is shared, not duplicated.** It shipped duplicated between the send
  path and the tickets page, which meant a wording change applied to only one. Both now
  import `buildCsatMessage`, so they cannot drift.
* **The link sits alone on the last line.** `/csat/[token]` serves Open Graph tags so the
  link renders as a card, and WhatsApp is least likely to render one when text follows the
  URL — hence a test asserting the URL is the whole final line. Crawling is safe: `GET
  /api/csat/[token]` only reads, `used_at` is stamped on submit, so a preview fetch cannot
  burn a single-use token. Whether WhatsApp is *asked* for a preview is not ours to set:
  the Cloud API needs `preview_url: true` and the Respond.io n8n node exposes no such flag,
  so it falls to Respond.io's default. See `n8n/README.md` → "Link previews".

### Data Model Delta — Renewals by `expiry_date` (Final)

```sql
ALTER TABLE outlet ADD COLUMN expiry_date DATE NULL AFTER timezone;
ALTER TABLE renewal ADD COLUMN source ENUM('pos','computed') NOT NULL DEFAULT 'computed' AFTER currency;
```

* **Semantics:** `outlet.expiry_date` is the outlet's subscription/payment due date. `renewal.source='computed'` indicates records created by the scheduler.
* **Scheduler logic:** Generate/refresh `renewal` rows for outlets whose `expiry_date` is within the next 60 days; set `due_date = expiry_date`.

### MessagingProvider Messaging Contract (MVP)

* **Inbound (Webhook)**

  * **Webhook method:** Accept `POST` callbacks from MessagingProvider and return `2xx` quickly after enqueueing.
  * **Signature:** Verify `X-MessagingProvider-Signature` against the raw payload and request URL. Reject if invalid.
  * **Events handled:** messages (`text`, `image`, `audio`, `video`, `document`, `interactive`), message status, reactions. Deduplicate by `wa_message_id` (unique index).

* **Outbound (Send)**

  * Endpoint: MessagingProvider Messages API (`POST /2010-04-01/Accounts/{AccountSid}/Messages.json`) with Account SID + Auth Token.
  * **Within 24‑hour session:** free‑form service messages allowed.
  * **Outside session:** use approved **template** messages (localized EN/BM variants). Track template name & language in `renewal_attempt` and message metadata.
  * Handle 4xx/5xx with exponential backoff; on 429 apply retry with jitter. Persist send attempts and responses (including returned `message_id`).

* **Media**

  * Download media from MessagingProvider media URLs using authenticated requests. Store in MinIO with `media_sha256` for integrity and `media_mime`.

**Agent workflows**

* **Triage:** New inbound → create ticket (auto FID/OID if resolvable), SLA timer starts; collision control when two agents view same ticket.
* **CSAT:** On `Resolved` → send rating request (1–5 + optional comment). Persist to `csat_response`.
* **Renewal recovery:** Compute from `outlet.expiry_date` → schedule Messaging template reminders (D-14, D-7, D-1, D+3) with caps; update `renewal.status` upon merchant action.

```plantuml
@startuml
skinparam classAttributeIconSize 0

class franchise { fid PK; name; status; renewal_date }
class outlet { oid PK; fid FK; name; timezone; expiry_date }
class contact { id PK; wa_phone_e164; display_name; email }
class contact_outlet { contact_id FK; oid FK; is_primary }
class ticket { id PK; fid FK; oid FK; contact_id FK; status; priority; category_id; assigned_user_id; created_at }
class message { id PK; ticket_id FK; direction; wa_message_id; type; content_text; media_key; created_at }
class csat_response { ticket_id PK/FK; rating; comment; responded_at }
class renewal { id PK; fid FK; oid FK; cycle_start; due_date; amount_cents; status; source }
class renewal_attempt { id PK; renewal_id FK; channel; template_name; result; created_at }
class user { id PK; email; role }
class user_scope { user_id FK; fid FK; oid FK }

franchise "1" -- "*" outlet
outlet "1" -- "*" ticket
contact "1" -- "*" ticket
contact "*" -- "*" outlet : contact_outlet

ticket "1" -- "*" message

ticket ||--|| csat_response
renewal "1" -- "*" renewal_attempt
outlet "1" -- "*" renewal
user "1" -- "*" ticket : assigned_user_id
user "1" -- "*" user_scope
franchise "1" -- "*" user_scope
outlet "1" -- "*" user_scope
@enduml
```

## Implementation

### Capacity & Sizing (MVP — based on ~500 tickets/month, 5 concurrent agents)

* **Host**: single VPS (or bare-metal) with **4 vCPU / 8 GB RAM / 200 GB SSD** is sufficient; leave headroom for media.
* **MySQL**: 1 primary instance (8 GB RAM OK). Estimated growth: ~5–10 MB/month for text; media stored in MinIO. Enable slow query log & add provided indices.
* **Redis**: 512 MB AOF; used for sessions/rate-limits; low CPU.
* **RabbitMQ**: default Quorum queues OK; messages/day low; DLQ sized 1–2 GB.
* **Backups**: nightly full + binlog; restore test monthly (kept as-is).

### Coolify Deployment Profile (Dockerfile build pack)

> Coolify will act as the reverse proxy + TLS terminator. **Do not deploy an NGINX container** in production; keep NGINX only for local dev if desired.

**Repo layout (suggested)**

```
/ (repo root)
  api/        # NestJS HTTP API (webhook + REST)
  worker/     # NestJS worker (queues, scheduler)
  src/        # Next.js UI (app dir lives here)
  public/
  packages/
    shared/   # (optional) shared types/utils
```

**Environment variables (Coolify → each app)**

* Shared: `DATABASE_URL`, `REDIS_URL`, `RABBITMQ_URL`, `MINIO_*`, `POS_*`, `messaging_provider_*`, `APP_BASE_URL`.
* API-only: `PORT=8080`.
* Web-only: `PORT=3000`, `NEXT_PUBLIC_API_BASE`.
* Worker-only: `WORKER=1` (if you reuse API image).

**Security / rate-limiting env vars (current Next.js app)**

| Variable | Required | Description |
|---|---|---|
| `REDIS_URL` | Production required | Redis connection string for rate limiting (e.g. `redis://redis:6379` or `redis://:password@redis:6379/0` for password-only Redis). Falls back to in-memory store in development; throws at startup in production if absent. |
| `TRUSTED_PROXY` | Optional | Set to `"true"` when behind a reverse proxy (Coolify/Traefik) to enable `X-Forwarded-For` reading for IP-based rate limits. Leave unset when running without a proxy to prevent header spoofing. |
| `MINIO_PUBLIC_URL` | Optional | Public base URL for MinIO presigned URLs served to browsers (e.g. `https://files.example.my`). Needed when the internal `MINIO_ENDPOINT` is not reachable from clients. |
| `RECAPTCHA_SECRET_KEY` | Production required (demo form) | Google reCAPTCHA v2/v3 secret. If absent in production, the demo form `POST` returns HTTP 500 (fail-closed). |
| `DEMOFORM_GEO_BLOCK` | Optional | Country gate on demo form submissions. Unset (default) or any value other than `off`/`false`/`0`/`no` keeps it on: `POST /api/leads` accepts only Malaysian and Singaporean client IPs. Set to `off` to accept submissions from anywhere (container restart, no rebuild). |
| `LEAD_WHATSAPP_COUNTRY_CODE` | Optional | Default country code for the "Open in WhatsApp" button in the lead-assigned email. When a lead's digits-only telephone starts with `0`, the leading `0` is replaced with this code. Defaults to `60` (Malaysia) when unset. |
| `NEXT_PUBLIC_META_PIXEL_ID` | Optional | Meta (Facebook) Pixel ID. When set, the base pixel loads site-wide (`PageView`) and the demoform fires a `Lead` conversion on success. Baked into the client bundle at build time. Single source of the `Lead` event — do not duplicate it in GTM. |
| `META_CAPI_ACCESS_TOKEN` | Optional | Meta Conversions API access token (System User token). When set alongside `NEXT_PUBLIC_META_PIXEL_ID`, the demoform `Lead` is also sent server-side from `POST /api/leads` so it survives browser ad blockers; deduplicated with the browser pixel via a shared `event_id`. Server-only secret. |
| `META_CAPI_TEST_EVENT_CODE` | Optional | Test Events code for the Conversions API; when set, server events appear under Events Manager → Test Events. Leave unset in production. |

**MessagingProvider Messaging env**

* `messaging_provider_ACCOUNT_SID`
* `messaging_provider_AUTH_TOKEN`
* `messaging_provider_messaging_NUMBER` (e.g. `messaging:+14155238886`)
* `messaging_provider_WEBHOOK_URL`

**Health checks**

* API: `GET /health` → 200 OK (wire this in NestJS `@Controller('health')`).
* Web: `GET /` or `GET /api/health` (Next.js route).
* Worker: use **Docker HEALTHCHECK** that pings a lightweight `/healthz` in the worker or checks AMQP connectivity.

**Domains (Coolify)**

* API app → `api.<your-domain>` (public, used by Messaging webhook + web UI XHR).
* Web app → `<your-domain>` (public UI).

**Services in Coolify**

* **MySQL 8.4**, **Redis**, **RabbitMQ**, **MinIO** → provision as separate services (or use “Docker Image” service type with official images). Capture connection strings and inject into app env vars.

**MinIO Lifecycle Policy (object expiry)**

Uploaded attachments under the `uploads/` prefix are automatically deleted after 60 days by a MinIO-native lifecycle rule. Avatar images under `avatars/` are exempt. Apply this rule once after provisioning using the `mc` CLI:

```bash
mc alias set sims <MINIO_ENDPOINT> <MINIO_ACCESS_KEY> <MINIO_SECRET_KEY>
mc ilm add sims/<MINIO_BUCKET> \
  --prefix “uploads/” \
  --expiry-days 60
mc ilm ls sims/<MINIO_BUCKET>   # verify
```

Operational notes:
- MinIO's scanner runs every 24 hours. Objects are deleted within the first scanner cycle after their 60-day window closes — not at the precise moment.
- **Existing objects older than 60 days** will be deleted on the first scanner cycle after the rule is applied. Check before enabling if old attachments must be preserved.
- The rule is stored in MinIO metadata, not in Git. If MinIO is reprovisioned from scratch, re-apply the rule.
- After deletion, any `attachment_url` or `storage_key` column in MySQL that referenced the object becomes a dangling reference. The view proxy at `/api/uploads/view` returns `404 “File not found.”` for missing objects, so the user-facing impact is a broken attachment link rather than a 500 error.

---

### Dockerfiles

**api/Dockerfile** (NestJS API)

```dockerfile
# ---- base deps ----
FROM node:22-alpine AS deps
WORKDIR /app
COPY api/package*.json ./
RUN npm ci --omit=dev

# ---- build ----
FROM node:22-alpine AS build
WORKDIR /app
COPY api/package*.json ./
RUN npm ci
COPY api .
RUN npm run build

# ---- runtime ----
FROM node:22-alpine AS runtime
WORKDIR /app
ENV NODE_ENV=production
ENV PORT=8080
COPY --from=deps /app/node_modules ./node_modules
COPY --from=build /app/dist ./dist
EXPOSE 8080
HEALTHCHECK --interval=30s --timeout=3s --retries=3 CMD wget -qO- http://127.0.0.1:8080/health || exit 1
CMD ["node","dist/main.js"]
```

**worker/Dockerfile** (NestJS worker)

```dockerfile
FROM node:22-alpine AS deps
WORKDIR /app
COPY worker/package*.json ./
RUN npm ci --omit=dev

FROM node:22-alpine AS build
WORKDIR /app
COPY worker/package*.json ./
RUN npm ci
COPY worker .
RUN npm run build

FROM node:22-alpine AS runtime
WORKDIR /app
ENV NODE_ENV=production
COPY --from=deps /app/node_modules ./node_modules
COPY --from=build /app/dist ./dist
# optional healthcheck: a tiny HTTP server or amqp ping
CMD ["node","dist/worker.js"]
```

**Dockerfile** (Next.js — standalone output)

```dockerfile
# ---- deps ----
FROM node:22-alpine AS deps
WORKDIR /app
COPY package*.json ./
RUN npm ci

# ---- build ----
FROM node:22-alpine AS build
WORKDIR /app
COPY --from=deps /app/node_modules ./node_modules
COPY . .
# Ensure next.config.js contains: module.exports = { output: 'standalone' }
RUN npm run build

# ---- runtime ----
FROM node:22-alpine AS runner
WORKDIR /app
ENV NODE_ENV=production
ENV PORT=3000
# Copy the minimal standalone server
COPY --from=build /app/.next/standalone ./
COPY --from=build /app/public ./public
COPY --from=build /app/.next/static ./.next/static
EXPOSE 3000
HEALTHCHECK --interval=30s --timeout=3s --retries=3 CMD wget -qO- http://127.0.0.1:3000/ || exit 1
CMD ["node","server.js"]
```

**.dockerignore** (at each app root, or repo root for web)

```
node_modules
npm-debug.log
Dockerfile
.dockerignore
.next/cache
coverage
.env*
.git
```

---

### Coolify app setup (per app)

1. **Create Application → Dockerfile**; connect your Git repo; select the app subdir (`api`, `worker`, or `/` for web).
2. **Build settings**: leave default target; provide `Dockerfile` path relative to repo root (e.g., `api/Dockerfile`).
3. **Environment**: paste env vars from this spec. For secrets (tokens, DB passwords), use Coolify’s **Secret** type.
4. **Resources**: API/Web `0.5–1 vCPU / 512–1024 MB`; Worker `0.5 vCPU / 512 MB`.
5. **Domains**: set `api.example.my` for API; `example.my` for Web. Issue TLS via Coolify.
6. **Health check**: path `/health` (API), `/` (Web). For Worker, disable HTTP health check or add a minimal health endpoint.
7. **Auto-deploy** on push to `main`.
8. **Post-deploy commands** (API): apply schema updates via `schema.sql` (no migrations).

**Scaling guidance**

* API/Web: 1 replica (MVP). Worker: 1 replica (ensures single scheduler instance).
* Concurrency increases → scale API replicas; keep Worker at 1 unless you shard queues.

---

### Replacing docker-compose (local-only)

* Keep the provided `docker-compose.yml` for **local dev**.
* In production, **Coolify services** replace Compose: MySQL, Redis, RabbitMQ, MinIO run as managed services; API/Worker/Web are separate Dockerfile apps.

---

### 1) Infrastructure (VPS / Dedicated DC in Kuala Lumpur)

* **Host OS:** Ubuntu Server 24.04 LTS.
* **Networking:** Coolify proxy handles public ingress + TLS; restrict database/queue consoles to **private** access.
* **Secrets:** `.env` managed in Coolify; rotate app secrets quarterly.

### 2) Container Topology (docker-compose.yml — MVP, single host)

```yaml
# For LOCAL DEV only. In prod, use Coolify per-app Dockerfiles + services.
version: '3.9'
services:
  api:
    build: ./api
    ports: ['8080:8080']
    env_file: [.env]
    depends_on: [mysql, redis, rabbitmq]
  worker:
    build: ./worker
    env_file: [.env]
    depends_on: [redis, rabbitmq]
  web:
    build: .
    ports: ['3000:3000']
    env_file: [.env]
  mysql:
    image: mysql:8.4
    # ... (same as earlier)
  redis:
    image: redis:7
  rabbitmq:
    image: rabbitmq:3-management
  minio:
    image: minio/minio:latest
```

### 3) Environment variables (.env — key subset)

```
NODE_ENV=production
APP_BASE_URL=https://example.my

# MessagingProvider Messaging
messaging_provider_ACCOUNT_SID=...
messaging_provider_AUTH_TOKEN=...
messaging_provider_messaging_NUMBER=messaging:+14155238886
messaging_provider_WEBHOOK_URL=https://api.example.my/webhook

# Database & caches (use service hostnames from Coolify)
DATABASE_URL=mysql://user:pass@mysql:3306/engagement
REDIS_URL=redis://redis:6379          # Required in production for rate limiting
RABBITMQ_URL=amqp://user:pass@rabbitmq:5672

# Object storage
MINIO_ENDPOINT=http://minio:9000
MINIO_ACCESS_KEY=...
MINIO_SECRET_KEY=...
MINIO_BUCKET=wa-media
MINIO_PUBLIC_URL=https://files.example.my   # Public URL for browser-facing presigned URLs

# POS Adapter
POS_BASE_URL=https://pos.internal/api
POS_TOKEN=...

# Security
TRUSTED_PROXY=true                    # Set when behind Coolify/Traefik reverse proxy
RECAPTCHA_SECRET_KEY=...              # Required in production; demo form fails closed without it
```

### 4) NestJS (API/Worker) — Module layout

* `AppModule`
* `AuthModule` (RBAC, JWT), `UsersModule`
* `WebhookModule` (Messaging POST events)
* `MessagingModule` (send templates/service messages, session tracking)
* `TicketModule` (CRUD, assignment, SLA timers, outcomes)
* `POSAdapterModule` (contact→FID/OID resolution, outlet metadata, daily sync)
* `RenewalModule` (expiry-based scheduler, reminder sender)
* `CSATModule` (survey flow, aggregation)
* `StorageModule` (MinIO)
* `QueueModule` (RabbitMQ bindings)
* `ReportingModule` (analytics queries, CSV export)

### 5) Messaging Webhook + Send — Reference handlers (NestJS)

```ts
// webhook.controller.ts
@Post('webhook')
@Header('X-Handled-By', 'engagement')
async handle(@Headers('x-messagingProvider-signature') sig: string, @Req() req: RawBodyRequest<Request>) {
  const raw = req.rawBody as Buffer;
  verifymessaging_providerSignature(raw, sig, process.env.messaging_provider_AUTH_TOKEN!, process.env.messaging_provider_WEBHOOK_URL!);
  const event = req.body;
  await this.webhookService.ingest(event);
  return { ok: true };
}
```

### 6) Eventing & Queues (RabbitMQ)

* Exchanges/Queues kept as earlier; set Worker replicas = 1 in Coolify (scheduler singleton).

### 7) SLA & Automation

* **FRT timer**, **CSAT on resolve**, **renewal cadence** (from `expiry_date`).

### 8) POS Adapter & Daily Sync (Final)

* Daily 02:00 MYT sync + renewal schedule (pseudocode already provided in Appendix).

### 9) Frontend (Next.js) — Unified Inbox MVP

**UI System: shadcn/ui + Tailwind**

* We will use **shadcn/ui** components (Radix under the hood) with **Tailwind** for styling and theming (light/dark).
* Project keeps component source under `components/ui/*` for full control and versioning.

**CLI setup (run at repo root)**

```
# initialize shadcn
pnpm dlx shadcn@latest init

# add core primitives we need
pnpm dlx shadcn@latest add button card badge input textarea label avatar tooltip dropdown-menu dialog sheet tabs table separator scroll-area command toast sonner skeleton

# optional for data table (ticket list)
pnpm dlx shadcn@latest add table data-table
```

**Theme tokens**

* Use CSS variables (recommended) with `--background`, `--foreground`, `--primary`, etc., and enable dark mode via `class` on `html`.
* Create a `ThemeToggle` using `dropdown-menu` + `useTheme()`.

**Key screens & atoms**

* **Inbox**: tickets table (sortable, filter by status/priority/FID/OID), bulk assign, quick actions (command palette).
* **Ticket Detail**: message thread, internal notes, composer (attachments), SLA chips, canned replies.
* **Renewals Console**: due/overdue tabs, one‑click send template, interaction history.
* **Reports**: KPIs cards (FRT, ART, CSAT), charts later (non‑MVP).

**Component map**

* Layout: `sheet` for left nav on mobile, `tabs` for views.
* Lists: `data-table` + `badge` + `tooltip`.
* Thread: custom bubble + `scroll-area`.
* Composer: `textarea`, `button`, `dropdown-menu` for canned replies.
* Dialogs: `dialog` for resolve/close, `sonner`/`toast` for alerts.

**Example: Inbox page skeleton**

```tsx
// src/app/(app)/inbox/page.tsx
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { DataTable } from "@/components/ui/data-table";

export default function InboxPage() {
  const columns = [
    { accessorKey: 'id', header: 'Ticket' },
    { accessorKey: 'fid', header: 'FID' },
    { accessorKey: 'oid', header: 'OID' },
    { accessorKey: 'status', header: 'Status', cell: ({ getValue }: any) => <Badge variant="outline">{getValue()}</Badge> },
    { accessorKey: 'priority', header: 'Priority' },
    { accessorKey: 'assignee', header: 'Assignee' },
    { accessorKey: 'updated_at', header: 'Updated' },
  ];
  const data = [] as any[]; // fetch from API
  return (
    <Card>
      <CardHeader className="flex-row items-center justify-between">
        <CardTitle>Inbox</CardTitle>
        <div className="flex gap-2">
          <Button variant="outline">Filters</Button>
          <Button>Assign</Button>
        </div>
      </CardHeader>
      <CardContent>
        <DataTable columns={columns} data={data} />
      </CardContent>
    </Card>
  );
}
```

**Example: Ticket composer atoms**

```tsx
import { Textarea } from "@/components/ui/textarea";
import { Button } from "@/components/ui/button";

export function Composer({ onSend }: { onSend: (text: string)=>void }) {
  const [text, setText] = useState("");
  return (
    <div className="flex gap-2">
      <Textarea value={text} onChange={e=>setText(e.target.value)} placeholder="Type a reply..."/>
      <Button onClick={()=>{ onSend(text); setText(""); }}>Send</Button>
    </div>
  );
}
```

**Folder structure (web)**

```
/ (repo root)
  src/app/(auth)/*
  src/app/(app)/inbox/page.tsx
  src/app/(app)/tickets/[id]/page.tsx
  src/components/ui/*        # shadcn components
  src/components/common/*    # app-specific wrappers (Composer, SLAChip, etc.)
  src/lib/api.ts             # REST client
```

**Accessibility & i18n**

* Use Radix-based components from shadcn for a11y. Integrate simple i18n keys for EN/BM labels.

### Frontend Theming (Red + system default)

**Decision:** Accent = **Red**; Theme = **system by default** with user toggle.

**Packages** (at repo root)

```
pnpm add next-themes lucide-react
```

**1) Tailwind tokens (override primary → red)**
Add to `src/app/globals.css` (or your CSS where shadcn tokens live):

```css
/* Use Tailwind's red-500 HSL (0 84.2% 60.2%) as primary */
:root {
  --primary: 0 84.2% 60.2%;
  --primary-foreground: 210 40% 98%;
  --ring: 0 84.2% 60.2%;
}
/* Dark mode keeps red hue; you can slightly tweak l% for contrast if desired */
.dark {
  --primary: 0 72.2% 50.6%; /* ~red-600 */
  --primary-foreground: 210 40% 98%;
}
```

> This works because shadcn/ui maps component colors to the `--primary`/`--ring` CSS variables.

**2) Theme provider (system default + toggle)**
Create `src/components/theme-provider.tsx`:

```tsx
'use client';
import * as React from 'react';
import { ThemeProvider as NextThemesProvider } from 'next-themes';

export function ThemeProvider({ children }: { children: React.ReactNode }) {
  return (
    <NextThemesProvider attribute="class" defaultTheme="system" enableSystem>
      {children}
    </NextThemesProvider>
  );
}
```

Wrap the root layout in `src/app/layout.tsx`:

```tsx
import { ThemeProvider } from '@/components/theme-provider';

export default function RootLayout({ children }: { children: React.ReactNode }) {
  return (
    <html lang="en" suppressHydrationWarning>
      <body>
        <ThemeProvider>{children}</ThemeProvider>
      </body>
    </html>
  );
}
```

**3) Theme toggle component**
Create `src/components/theme-toggle.tsx`:

```tsx
'use client';
import { useTheme } from 'next-themes';
import { Button } from '@/components/ui/button';
import { Laptop, Moon, Sun } from 'lucide-react';
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from '@/components/ui/dropdown-menu';

export function ThemeToggle() {
  const { setTheme } = useTheme();
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <Button variant="outline" size="icon" aria-label="Toggle theme">
          <Sun className="h-4 w-4 rotate-0 scale-100 transition-all dark:-rotate-90 dark:scale-0" />
          <Moon className="absolute h-4 w-4 rotate-90 scale-0 transition-all dark:rotate-0 dark:scale-100" />
          <span className="sr-only">Toggle theme</span>
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end">
        <DropdownMenuItem onClick={() => setTheme('light')}><Sun className="mr-2 h-4 w-4"/> Light</DropdownMenuItem>
        <DropdownMenuItem onClick={() => setTheme('dark')}><Moon className="mr-2 h-4 w-4"/> Dark</DropdownMenuItem>
        <DropdownMenuItem onClick={() => setTheme('system')}><Laptop className="mr-2 h-4 w-4"/> System</DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
```

Add it to the top bar (e.g., Inbox header):

```tsx
import { ThemeToggle } from '@/components/theme-toggle';
// ...
<div className="flex gap-2"><ThemeToggle /></div>
```

**4) Visual checks**

* Ensure primary buttons, links, focus rings use red accent.
* Verify color contrast (WCAG) on both light/dark; adjust the L% values if needed.

### 10) Observability & Security

* Logs/metrics identical; Coolify surfaces container logs; use external ELK/Loki if desired.

### 11) Data Migration & Seed

* Run migration SQL in **post-deploy** step of API app or via phpMyAdmin once.

### 12) Templates (initial set)

* CSAT & Renewal EN/BM templates (Appendix).

### Capacity & Sizing (MVP — based on ~500 tickets/month, 5 concurrent agents)

* **Host**: single VPS (or bare-metal) with **4 vCPU / 8 GB RAM / 200 GB SSD** is sufficient; leave headroom for media.
* **MySQL**: 1 primary instance (8 GB RAM OK). Estimated growth: ~5–10 MB/month for text; media stored in MinIO. Enable slow query log & add provided indices.
* **Redis**: 512 MB AOF; used for sessions/rate-limits; low CPU.
* **RabbitMQ**: default Quorum queues OK; messages/day low; DLQ sized 1–2 GB.
* **NGINX**: rate-limit public webhook (e.g., 60 r/m IP burst 120). Enable WAF rules for common patterns.
* **Backups**: nightly full + binlog; restore test monthly (kept as-is).

### POS Authentication — Plain English Explainer

**Goal:** when our platform calls your POS API (and vice‑versa), both sides must be sure they are talking to the right party and the traffic is encrypted.

**Option A – Bearer Token over TLS (simple, good for MVP)**

* We include an HTTP header: `Authorization: Bearer <long-random-token>`.
* Connection is encrypted via **TLS** (HTTPS), preventing snooping.
* POS checks the token; if it matches, the call is accepted.
* **Pros:** Easiest to set up; works behind load balancers and proxies; easy rotation.
* **Cons:** If the token leaks, an attacker could call the POS until we rotate it.
* **Mitigations we’ll apply:** store token in secrets manager, **IP allow‑list** our egress IP(s), scope token to least privilege, **rate‑limit**, and **rotate quarterly**.

**Decision:** Use **Option A** only (Bearer over TLS with IP allow‑listing and quarterly rotation).

```plantuml
@startuml
actor Platform
participant "POS API" as POS

== Bearer over TLS ==
Platform -> POS : HTTPS + Header{Authorization: Bearer TOKEN}
POS --> Platform : 200 OK (verified token)

@enduml
```

### 1) Infrastructure (VPS / Dedicated DC in Kuala Lumpur)

* **Host OS:** Ubuntu Server 24.04 LTS.
* **Networking:** Public ingress **443** → NGINX → API; management ports (RabbitMQ, MySQL, phpMyAdmin, MinIO) **blocked** from public; access via **VPN** or bastion.
* **TLS:** Let’s Encrypt (ACME) auto‑renew; HSTS enabled.
* **Backups/DR:** Nightly full MySQL dump + binlog for PITR (30 days), MinIO object‑lifecycle + weekly offsite sync; monthly restore test.
* **Secrets:** `.env` via Vault/1Password; rotate app secrets quarterly.

### 2) Container Topology (docker‑compose.yml — MVP, single host)

```yaml
version: '3.9'
services:
  nginx:
    image: nginx:stable
    ports: ['443:443']
    volumes:
      - ./deploy/nginx/conf.d:/etc/nginx/conf.d:ro
      - ./deploy/nginx/certs:/etc/letsencrypt
    depends_on: [api]

  api:
    image: registry.local/engagement-api:latest
    env_file: [.env]
    command: ["node","dist/main.js"]
    restart: unless-stopped
    depends_on: [mysql, redis, rabbitmq]

  worker:
    image: registry.local/engagement-api:latest
    env_file: [.env]
    command: ["node","dist/worker.js"]
    restart: unless-stopped
    depends_on: [rabbitmq, redis]

  mysql:
    image: mysql:8.4
    command: ["--default-authentication-plugin=mysql_native_password","--sql-require-primary-key=ON"]
    environment:
      MYSQL_ROOT_PASSWORD: ${MYSQL_ROOT_PASSWORD}
      MYSQL_DATABASE: engagement
    volumes:
      - mysql-data:/var/lib/mysql

  phpmyadmin:
    image: phpmyadmin:5.2
    environment:
      PMA_HOST: mysql
    depends_on: [mysql]
    # Expose only on VPN/admin network
    networks: [admin]

  redis:
    image: redis:7
    command: ["redis-server","--appendonly","yes"]
    volumes:
      - redis-data:/data

  rabbitmq:
    image: rabbitmq:3-management
    environment:
      RABBITMQ_DEFAULT_USER: ${RABBITMQ_USER}
      RABBITMQ_DEFAULT_PASS: ${RABBITMQ_PASS}
    volumes:
      - rabbitmq-data:/var/lib/rabbitmq
    # Management UI bound only to admin network
    networks: [admin]

  minio:
    image: minio/minio:latest
    command: server /data --console-address ":9001"
    environment:
      MINIO_ROOT_USER: ${MINIO_ROOT_USER}
      MINIO_ROOT_PASSWORD: ${MINIO_ROOT_PASSWORD}
    volumes:
      - minio-data:/data
    networks: [admin]

volumes:
  mysql-data: {}
  redis-data: {}
  rabbitmq-data: {}
  minio-data: {}

networks:
  default: {}
  admin:
    internal: true
```

> **Note:** Place phpMyAdmin, RabbitMQ UI, and MinIO Console on the **internal admin** network; access via VPN only.

### 3) Environment variables (.env — key subset)

```
NODE_ENV=production
PORT=8080
APP_BASE_URL=https://eng.example.my

# MessagingProvider Messaging
messaging_provider_ACCOUNT_SID=...
messaging_provider_AUTH_TOKEN=...
messaging_provider_messaging_NUMBER=messaging:+14155238886
messaging_provider_WEBHOOK_URL=https://api.example.my/webhook

# Database & caches
DATABASE_URL=mysql://user:pass@mysql:3306/engagement
REDIS_URL=redis://redis:6379          # Required in production for rate limiting
RABBITMQ_URL=amqp://user:pass@rabbitmq:5672

# Object storage
MINIO_ENDPOINT=http://minio:9000
MINIO_ACCESS_KEY=...
MINIO_SECRET_KEY=...
MINIO_BUCKET=wa-media
MINIO_PUBLIC_URL=https://files.example.my   # Public URL for browser-facing presigned URLs

# POS Adapter
POS_BASE_URL=https://pos.internal/api
POS_TOKEN=...

# Security
TRUSTED_PROXY=true                    # Set when behind Coolify/Traefik reverse proxy
RECAPTCHA_SECRET_KEY=...              # Required in production; demo form fails closed without it
```

### 4) NestJS (API/Worker) — Module layout

* `AppModule`
* `AuthModule` (RBAC, JWT), `UsersModule`
* `WebhookModule` (Messaging POST events)
* `MessagingModule` (send templates/service messages, session tracking)
* `TicketModule` (CRUD, assignment, SLA timers, outcomes)
* `POSAdapterModule` (contact→FID/OID resolution, outlet metadata)
* `RenewalModule` (listen billing events, schedule reminders)
* `CSATModule` (survey flow, aggregation)
* `StorageModule` (MinIO)
* `QueueModule` (RabbitMQ bindings)
* `ReportingModule` (analytics queries, CSV export)

**Key packages** (NestJS): HTTP (axios), JWT, validation (class‑validator), MySQL ORM (**Prisma** or TypeORM), `@golevelup/nestjs-rabbitmq` for AMQP, multipart parsing for media.

### 5) Messaging Webhook + Send — Reference handlers (NestJS)

```ts
// webhook.controller.ts
@Post('webhook')
@Header('X-Handled-By', 'engagement')
async handle(@Headers('x-messagingProvider-signature') sig: string, @Req() req: RawBodyRequest<Request>) {
  const raw = req.rawBody as Buffer;
  verifymessaging_providerSignature(raw, sig, process.env.messaging_provider_AUTH_TOKEN!, process.env.messaging_provider_WEBHOOK_URL!); // throws if invalid
  const event = req.body;
  await this.webhookService.ingest(event); // publish to RabbitMQ with idempotency key = wa_message_id
  return { ok: true };
}

// messaging.service.ts
async sendTemplate(toE164: string, template: string, lang = 'en') {
  const to = `messaging:${toE164}`;
  const res = await this.messagingProvider.messages.create({
    from: process.env.messaging_provider_messaging_NUMBER!,
    to,
    body: `${template} (${lang})`,
  });
  return res; // includes sid/message_id; persist to message table
}
```

### 6) Eventing & Queues (RabbitMQ)

* **Exchanges:** `wa.events` (fanout), `billing.events` (topic), `tickets.events` (topic).
* **Queues:** `wa.ingest`, `ticket.updater`, `renewal.scheduler`, `renewal.sender`, `csat.sender` with **DLQ** (e.g., `wa.ingest.dlq`).
* **Idempotency:** dedupe on `wa_message_id` (UNIQUE), `payload_hash` in `webhook_event`.
* **Retry:** per‑queue TTL + DLX; worker consumes DLQ with backoff/jitter.

### 7) SLA & Automation

* **FRT (≤5m):** Timer starts on first inbound; alert if `first_response_at` NULL after 5m (working hours aware).
* **CSAT:** On `Resolved` → send rating template → store `csat_response`.
* **Renewal cadence (computed):** For each outlet, set `due_date = expiry_date`. If due within 60 days, schedule Messaging reminders at D-14, D-7, D-1, D+3 (cap: max 3 outstanding prompts per cycle).

### 8) POS Adapter & Daily Sync (Final)

* **Daily full sync (02:00 Asia/Kuala_Lumpur):** Pull all **franchises** and **outlets**; idempotent UPSERTs.
* **Endpoints (POS):**

  * `GET /franchises?updated_since=YYYY-MM-DDTHH:mm:ssZ` → `[ { fid, name, status } ]`
  * `GET /outlets?updated_since=...` → `[ { oid, fid, name, timezone, expiry_date, status, address{...} } ]`
* **Auth:** HTTPS + `Authorization: Bearer <token>`; IP allow-listing from our egress.
* **Renewal trigger source:** `outlet.expiry_date` (no POS push). Scheduler computes `renewal.due_date = expiry_date` and creates reminders.
* **Error handling:** Retry with exponential backoff; write failures to DLQ; admin manual rerun supported.
* **Pseudocode (NestJS Cron):**

```ts
@Cron('0 0 2 * * *', { timeZone: 'Asia/Kuala_Lumpur' })
async syncPOSAndSchedule() {
  await this.posSync.syncFranchises();
  await this.posSync.syncOutlets();
  await this.renewals.refreshFromExpiryDates(60); // days lookahead
}
```

### 9) Frontend (Next.js) — Unified Inbox MVP

* **Views:** Inbox (filters: status/priority/category/assignee/FID/OID), Ticket Detail (threaded messages, internal notes), Renewal Console, Reports.
* **Components:** Message bubble (text/media), reply composer, canned replies, assignment dropdown, SLA chips, CSAT banner.
* **i18n:** EN/BM.

### 10) Observability & Security

* **Logs:** JSON logs to filebeat/ELK (or Loki).
* **Metrics:** /metrics (Prometheus), alerts on webhook failures, 429 rate limit spikes, SLA breach.
* **Hardening:** VPN‑only admin UIs, least‑priv DB users, `STRICT_TRANS_TABLES`, webhook signature verify, rate‑limit on public endpoints, WAF on NGINX, CSP/HTTPS only.

#### Security Controls (Current Implementation)

**Security Headers**
Applied to all routes via `next.config.ts` `headers()` export:
- `X-Frame-Options: DENY`
- `X-Content-Type-Options: nosniff`
- `Referrer-Policy: strict-origin-when-cross-origin`
- `Strict-Transport-Security: max-age=63072000; includeSubDomains`
- `Permissions-Policy: camera=(), microphone=(), geolocation=()`

**Rate Limiting**
Implemented in `src/lib/rate-limit.ts` and `src/lib/rate-limit-store.ts`.
- **Backend:** Redis client (`redis` npm package) when `REDIS_URL` is set; in-memory `Map` fallback for local development. Throws at startup in production if `REDIS_URL` is missing.
- **IP derivation:** `getRateLimitIp(request)` reads `X-Forwarded-For` only when the `TRUSTED_PROXY` env var is set; otherwise falls back to `"direct"` — prevents IP spoofing via header injection.
- **Limits applied:**

| Endpoint | Limit |
|---|---|
| `POST /api/auth/login` | 10 req / 15 min per IP |
| `POST /api/auth/forgot-password` | 5 req / 15 min per IP |
| `POST /api/supportform/submit` | 5 req / 60 s per IP |
| `POST /api/leads` | 3 req / 60 s per IP |
| `POST /api/csat/[token]` | 10 req / 5 min per token |

**Password Policy**
Minimum 12 characters enforced at: account activation, password reset, profile password change, and admin user password-set routes.

**reCAPTCHA**
Fail-closed in production: if `RECAPTCHA_SECRET_KEY` is not set, the demo form `POST` returns HTTP 500 rather than bypassing verification. Local development retains a bypass with a console warning.

**Demo Form Country Gate**
`POST /api/leads` accepts public demo form submissions only from Malaysian and Singaporean client IPs (`src/lib/demoform-geo.ts`). It runs right after the rate limit, so blocked senders still use up their budget, and before reCAPTCHA and the insert. A blocked request gets HTTP 403 `{ error, code: "region_not_supported" }`; the form maps that code to a translated message, and the block is logged as a `warn` with the IP and reason.
- **Where:** only the submission is gated. `/demoform` and `/demoform/web` still render for everyone, because Meta and Google review ad landing pages from overseas IPs and a blocked page gets ads disapproved.
- **Country lookup:** SIMS is served straight from the VPS with no CDN in front, so no proxy sends a country header. The client IP from `getRateLimitIp` (which needs `TRUSTED_PROXY`) is matched against MY and SG blocks from APNIC's delegated statistics file, bundled as sorted, merged ranges in `src/lib/demoform-geo-ranges.generated.ts` and binary-searched (IPv4 as integers, IPv6 as 32-character hex strings, so no BigInt at runtime). `npm run geo:update` (`scripts/update-demoform-geo-ranges.mjs`) downloads the latest file and regenerates the module; refresh it every few months. APNIC records where a block was first allocated, so local ISPs and mobile carriers match, but some VPN and iCloud Private Relay users inside MY/SG will be blocked.
- **Let through:** `"direct"` (no trusted proxy, local dev only since production requires `TRUSTED_PROXY`), and private, loopback, link-local and CGNAT addresses. An IP that cannot be parsed is blocked.
- **Kill switch:** `DEMOFORM_GEO_BLOCK=off` (or `false`/`0`/`no`) turns the gate off; unset keeps it on.

**File Upload Viewer Auth**
`GET /api/uploads/view` requires authentication via `requireAuthenticatedUser`. Previously this endpoint was unauthenticated.

**CSS Injection Defence**
`src/components/ui/chart.tsx` validates color values with a `CSS_COLOR_SAFE` regex allowlist before interpolating into `dangerouslySetInnerHTML` CSS blocks. Values that do not match fall back to `"transparent"`.

### 11) Data Migration & Seed

* Apply DDL updates via `schema.sql`; seed **roles**, **categories**, baseline **franchise/outlet** from POS.

### 12) Templates (initial set)

* **CSAT Request:** en/bm variants.
* **Renewal Reminder:** en/bm; parameters: outlet name, due date, payment link.

```plantuml
@startuml
actor Merchant
participant Messaging as WA
participant Webhook as "Webhook API"
queue MQ as "RabbitMQ"
participant Ticket as "Ticket Service"
participant AgentUI as "Agent UI"

Merchant -> WA : message
WA -> Webhook : webhook (POST)
Webhook -> Webhook : verify signature
Webhook -> MQ : publish wa.ingest
MQ -> Ticket : consume
Ticket -> Ticket : create/update ticket (FID/OID)
Ticket -> AgentUI : websocket update
AgentUI -> Merchant : reply via WA (send API)
@enduml
```

## Renewal post-payment pipeline

What happens after a renewal proforma is paid, and where each fact lives.

**Marking paid.** Exactly one function, `confirmPayment` in
`src/lib/renewal/payment-confirmation.ts`, writes `renewal_invoices.status =
'paid'`. It is reached from three directions: the signed CommercePay callback
(`POST /api/public/commercepay/callback`), the hourly Query sweep
(`renewal-payment-reconcile` job) and a staff member recording an offline
payment (`mark_paid_offline` action). It locks the invoice, settles the paying
session, supersedes every other open session, flags the downstream steps
`pending`, and enqueues the `renewal-post-payment` job. The decision of what a
gateway notice means (paid, duplicate, overpayment, amount mismatch, closed,
refunded, ignore) is pure, in `payment-confirmation-rules.ts`, and shared by
the callback and the sweep.

**Callback verification.** The raw body is persisted to
`renewal_payment_callbacks` before parsing. `cap-signature` is verified over
the callback URL the session was opened with (read back from the session's
stored request) using `verifyCallbackSignature`. A mismatch is 401 and nothing
downstream runs. The response is 200 as soon as the notice is applied; the
post-payment job is driven after the response with `after()`.

**Post-payment steps** (`src/lib/renewal/post-payment.ts`), each idempotent
and recorded on the invoice:

1. *Extension.* One transaction: every line's outlet moves from the
   subscription's current `valid_until` by the paid term
   (`planExtensions`/`extendValidUntil` in `extension.ts`, pure). One row per
   line in `outlet_subscription_extensions`, unique on `invoice_item_id`, so a
   replay cannot extend twice. All or nothing; a refusal sets
   `extension_status = 'failed'` and raises `extension_failed`.
2. *Tax invoice.* A second `renewal_invoices` row, `document_type =
   'tax_invoice'`, `INV-` numbered from `renewal_invoice_sequences`, linked by
   `parent_invoice_id`; idempotent through `open_guard` on
   `(group_key, 'tax_invoice')`. Aggregates (list, overview, analytics, Bukku)
   filter on `document_type = 'proforma'` so the pair is never double-counted.
3. *Documents.* Receipt PDF on the proforma (`receipt_pdf_object_key`), tax
   invoice PDF on its own row. In the staff UI the tax invoice is not a page
   of its own: the Invoices list shows proformas only, each carrying its tax
   invoice number, the proforma's page lists all three documents, and a tax
   invoice's URL redirects to its proforma's page (`#documents`). Served through the token-gated public route
   (`?document=receipt|tax_invoice`) and the staff route; never through the
   generic upload proxy.
   What every document says (title, fact rows, Bill To / Ship To, renewal
   title, line descriptions, totals, terms) comes from
   `src/lib/renewal/document-content.ts`, which both the merchant's page
   (`/renew/{token}`) and the PDF renderer (`src/lib/pdf/renewal-documents.ts`)
   read, so the printed copy is laid out and worded like the page, with the
   Slurp logo from `public/`. A stored PDF keeps the look it was rendered
   with; an open proforma re-renders on a term change or **Re-print
   proforma**.
4. *POS push.* `PATCH /api/outlet-valid-until/{fid}/{oid}` per outlet
   (`src/lib/pos-valid-until.ts`), body `{"valid_until":
   "YYYY-MM-DDTHH:mm:ss+0800"}` from `formatPosValidUntil`. Per-outlet state on
   the extension row; invoice `pos_push_status` is `pushed` only when every row
   is. Failure raises `pos_push_failed` (informational) and never rolls back.
5. *Payer email.* Receipt and tax invoice PDFs to `payment_email` over SMTP
   (`payer_email_status`). Failure raises `payer_email_failed`. Held as
   `pending` while `dispatch_enabled` is off (PRD 4.9, AC36); resuming
   dispatch enqueues post-payment for every invoice still pending.

The receipt PDF is re-rendered only on the run that issues the tax invoice
(it prints the INV- number); later reruns leave the stored receipt alone.

**Bukku export.** An .xlsx in Bukku's "Invoices (Credit Sales) – Extended
Mode – MY" import layout (`buildBukkuRows` / `buildBukkuSheet` in
`bukku-export.ts`): `#` comment lines, one `$` line naming the template's
columns, then one row per paid line with an empty first cell. `No.` is the
linked INV- tax invoice (`parent_invoice_id`) and `Reference No.` the PI-
proforma. The customer is matched by `Contact Code` from the franchise's
billing profile today (`renewal_billing_profiles.bukku_contact_code`), else the
one in the invoice's `bill_to_json`, with `Legal Name` as Bukku's fallback; the
export screen lists every invoice without a code (`missingContactCode` in the
preview) so finance can add it first. `Account`, `Tax` (named only when the
line carries tax) and `Classification Code` come from
`renewal_settings.bukku_account_code`, `bukku_tax_code` and
`bukku_classification_code` (migration 040). `Title` is the PDF heading
(`buildDocTitle`: `(RN) FRANCHISE @ OUTLET - SLURP! PLAN LICENSE RENEWAL
(TERM)`, or `@ N OUTLETS` for a grouped invoice), and `Item Description` is
the same heading for that row's outlet followed by the period it covers
(`{heading} · {period}`, `DEFAULT_ITEM_DESCRIPTION`) unless
`renewal_settings.bukku_description_format` is set (tokens `{heading}`,
`{plan}`, `{outlet}`, `{period}`, `{oid}`, `{term}`). `Payment Term` and
`Field:sales_agent` come from the invoice's `document_meta_json` snapshot,
falling back to the live settings (franchise sales agent, then the default)
only for invoices raised before snapshots existed (`exportFactsFor`). The
payment method and reference go in `Description`, and the outlet ID in the
`Field:outlet_id` custom field. Paid invoices whose tax invoice is not issued
yet are left out and join a later batch. Batches generated before the change
are CSV and still download as CSV.

**Invoices raised.** Overview's funnel and Analytics count a proforma as
raised from the moment the cycle or a person creates it, drafts and lapsed
ones included; only `cancelled` and `superseded` are left out
(`NOT_RAISED_STATUSES` / `isRaisedInvoice` in `metrics.ts`, which the Overview
SQL reads too). Drafts stay drafts until someone clicks Issue, but their link,
reminders and payment work, so excluding them undercounted the funnel.

**Agreed prices set the terms.** An outlet whose assignment carries an
override (an agreed price) is offered and invoiced only on the term or terms
that carry one: a yearly-only override renews yearly, a six-month-only one
renews for six months at that price (never the catalog yearly price), and one
agreed on both terms keeps both. Catalog-priced outlets keep both terms (owner
decision, 8 Dec 2026). `agreedTerms` / `agreedTermRefusal` /
`chooseInvoiceTerm` in `plan-resolution.ts` carry the rule: `availableTerms`
drops the uncovered term, so the `/renew` term picker offers the terms every
line can be offered at; `repriceInvoiceForTerm` and `decideTermChange` refuse
the other term with `agreed_term_only`; manual renewal refuses it per outlet;
and the cycle invoices on the assignment's default term when the agreed price
covers it, otherwise on the term it does cover, logging why ("Invoice term
overruled by the agreed price") and counting `termsOverruledByAgreedPrice`.
A cycle group whose lines resolve to different terms is split by term
(`splitGroupByTerm`). The Renewal List projects the same term.

**Term changes are decided before anything is written (4.49.6).**
`decideTermChange` (`term-change.ts`, pure) finds every refusal first:
payability, the agreed-term rule, the terms every line can take and a full
dry-run reprice. Only an `apply` decision supersedes the live payment session,
puts a `payment_pending` invoice back to `issued` and writes the lines
(`changeInvoiceTerm` in `term-change-actions.ts`, used by the staff
**Override term** action and the public term API). A refused term leaves the
invoice, its session and its status exactly as they were. The staff dialog
offers only the terms `termOptionsForInvoice` accepts (returned as
`termOptions` by `GET /api/renewals/invoices/[invoiceId]`) and names the
reason for the others. The proforma's HOW TO PAY sentence and the reminder
emails name only the terms the invoice can take (`term-wording.ts`,
`availableTermsForInvoice`); the agreed-term refusal reads "This outlet's
agreed price is for 1 year only." The WhatsApp reminder bodies are left as
submitted to Meta: `renewal_reminder_first_v2` still says "choose a 1-year or
6-month term" and the second says "{totalAnnual} at the 1-year term", so they
need a resubmitted template before dispatch reaches an agreed-term outlet.

**Term-neutral WhatsApp reminders (4.49.7).** Each template in
`message-templates.ts` records `whatsappOffersTermChoice` (true for
`reminder_first` and `reminder_second` only; the final reminder names no term
and the receipt states the paid term) and, for those two, a `whatsappV3`
copy: `renewal_reminder_first_v3` and `renewal_reminder_second_v3`, same
variable count and button, no term offered (the second's seventh value is the
invoice's own total, `{totalCurrent}`, instead of `{totalAnnual}`). Migration
048 adds `renewal_settings.whatsapp_v3_templates_enabled` (default 0), shown on
Renewal Settings as "Use the term-neutral WhatsApp reminders (_v3)";
`templateForSend` swaps in the `_v3` name, body and button when it is on.
While it is off, `whatsappReminderSkip` (`dispatch-plan.ts`, pure) refuses the
WhatsApp rows of a term-offering reminder on an invoice where any line's
agreed price covers one term only (`termsLimitedByAgreedPrice`, from
`agreedTerms`); a catalog-only invoice is never skipped, whatever its plan's
catalog terms. `queueRenewalMessages` drops those rows before enqueueing
(`dropWhatsapp`), queues the email rows, logs the note "WhatsApp skipped:
approved template offers a term this outlet cannot take" and records a
`whatsapp_reminder_skipped` invoice event (recipients, email rows queued,
reason) shown on the invoice timeline. The sender applies the same rule at
send time, so a WhatsApp row queued earlier or resent is closed `cancelled`
with that note. A recipient with WhatsApp only gets no first or second
reminder on such an invoice; the timeline event says so when nobody has email.

**Overview funnel stages.** `overviewFunnelStagesSql` (`metrics.ts`) filters
raised, opened, reminded and sessions by the same raised set
(`NOT_RAISED_STATUSES`) Analytics uses, so no later stage can exceed raised.
The Renewal List reads a created draft proforma as "Invoice raised", not
"Not due".

**SQL placeholder guard.** `src/lib/sql-placeholder-guard.test.ts` checks every
INSERT's columns against each VALUES tuple and every query's `?` count against
its parameters. It inlines `const` strings and numbers, follows SQL and
parameter arrays held in `const`s, and counts spreads of literal arrays. Every
statement it cannot check is printed by file:line with the reason, and each
file has a budget of them: a new unchecked statement fails the test until it
is made checkable or the budget is raised in the same change.

**Amount mismatch recovery.** A gateway payment that does not match the
invoice marks the session `paid`, leaves the invoice `payment_pending`, and
raises `payment_amount_mismatch`; a later correct callback for the same
session is a duplicate. Confirmation is unchanged. Staff check the gateway and
either use **Mark paid offline** with the gateway reference (allowed on any
open proforma, `payment_pending` included, whatever its sessions say; see
`offline-payment-rules.ts`), which closes the entry, or refund the payment.

**Renewal message copy.** Every template in `message-templates.ts` opens
with `GREETING` ("Dear Valued Merchant,") and no longer uses `{picName}`;
`{documentLabel}` / `{documentLabelCapital}` name the document from the
invoice's `issued_as`. WhatsApp body parameters are derived from the copy's
placeholders in reading order (`whatsappBodyParameters`), so the greeting
change shifted every parameter. The WhatsApp template names therefore moved
to `_v2`, which keeps a send from ever pairing new parameters with an
approved v1 body: the v2 templates must be approved in Meta through
Respond.io before `dispatch_enabled` is switched on.

**Tooltips.** `Hint` and `InfoTip` in `renewal-retention/ui.tsx` wrap the
`ui/tooltip` primitive; `Hint` puts its trigger on a span so a disabled
button still explains itself. The copy lives in `src/lib/renewal/help-text.ts`
(invoice statuses, Renewal List states, headline metrics, billing profile
statuses). `KpiTile` takes a `hint`. Native `title=` attributes are no longer
used on the renewal screens.

**Quotations and PO numbers.** A quotation is a proforma in every respect
but its name: `renewal_invoices.issued_as` (`proforma` | `quotation`,
migration 042) changes only the title (`docTypeTitle`), the "Due date" label
("Valid until") and the number series (`QT-{YYYY}/{MM}-{NNN}`, its own row in
`renewal_invoice_sequences`). `document_type` stays `proforma`, so the open
guard, lapse sweep, payment reconcile and every aggregate are untouched.
`createProformaForGroup` issues the franchise's
`renewal_franchise_settings.default_document` unless the caller says
otherwise (set on Billing Profiles). The `switch_document_type` action
re-numbers an open document from the other series, records both numbers in
`document_type_switched`, supersedes any open payment session (its
description named the old number), returns `payment_pending` to `issued`, and
re-renders the PDF under the new number; the renewal token is unchanged.
`renewal_invoices.po_number` is set with `set_po_number` while the document
is open (`po_number_set` event, forced re-render), copied to the tax invoice,
printed as "PO No." on all three documents, and exported as Bukku's
`Reference No.` in place of the proforma number.

**Manual renewals.** `POST /api/renewals/invoices` (invoices manage key)
raises a document for chosen outlets of one franchise through
`createManualRenewal` (`manual-renewal-data.ts`; rules pure in
`manual-renewal.ts`). Outlets must be live, Slurp-billed, not on hold and
share one `valid_until_date`; each is priced with `resolvePlanForOutlet` and
`resolvePriceForLine` on the chosen term, the same functions the cycle uses.
The group key (`manualGroupKey`) is the one the cycle would claim for those
outlets, and `findOpenProformaForOutlets` refuses outlets already billed for
that expiry, so the nightly due pass reuses the document rather than raising
a second. A missing renewal PIC does not block it. The due date is the expiry,
or today if that has passed, so a lapsed outlet is not swept again the same
night. Recorded as `manually_created`. `GET /api/renewals/invoices/new` serves
the dialog: franchise search, then each outlet's price per term, block reason
and any open document.

**Proof of payment.** `renewal_payment_proofs` (migration 043) holds files
attached to a proforma: images and PDFs only, sniffed from the bytes
(`sniffUploadType`), at most five per upload and 10 MB each, stored in MinIO
under `renewal-payment-proofs/{year}/{invoiceId}/`. That prefix is outside
`OBJECT_KEY_PREFIXES`, so `/api/uploads/view` refuses the keys; files are
served only by `GET /api/renewals/invoices/{id}/proofs/{proofId}` behind the
invoice view keys, inline with `nosniff`. Attaching and removing are invoice
events (`payment_proof_attached`, `payment_proof_removed`); a removed file is
soft-deleted and its object kept. The Invoices list counts proofs for
`paid_via = 'manual'` invoices and flags those with none.

**Non-renewal reasons.** `renewal_non_renewals` (migration 044) holds one
reason per outlet per cycle (`cycle_valid_until`, the expiry it was due to
renew from): `change_of_ownership`, `closed_business`, `switched_system`,
`freeze_account`, `temp_close` or `other` (note required), defined with their
labels and a `temporary` flag in `non-renewal.ts`. `recordNonRenewal`
(`POST /api/renewals/non-renewals`, invoices manage key) upserts the rows,
sets `outlet_subscriptions.renewal_state = 'non_renewed'` with the label as
`renewal_state_reason`, resolves any open `non_renewal_reason_missing` entry,
and voids the open document billing exactly those outlets (an outlet on a
grouped document with others is refused from the Renewal List and recorded
from the invoice instead). `sweepLapsedProformas` raises that informational
entry for each outlet it marks non-renewed without a reason. In
`deriveOutletState` a recorded reason makes the outlet `non_renewed` unless
its invoice is paid. `nonRenewalMetrics` counts the cohort's renewable,
non-renewed outlets by reason over the same set `renewalMetrics` counts, so
the two cards agree.

**Billing profiles.** `renewal_billing_profiles` (migrations 040, 041) holds
one row per franchise: legal name, registration number and type (BRN for SSM,
NRIC, PASSPORT), old registration number, TIN, SST number and billing address,
plus the Bukku contact code behind them. **Import Bukku contacts** on
`/renewal-retention/billing-profiles` stores the Contacts export in
`renewal_bukku_contacts` (parsed by header text, `parseBukkuContactRows`), then
matches contacts to franchises (`matchContactsToFranchises`, pure): a
normalised company name (`normalizeCompanyName`) against the subscription's
company and outlet names and the merchant name first, then PIC and payer
emails. Exactly one fit creates a profile (`match_status = 'auto'`); several
are listed as candidates for review, computed on read so they follow the
latest import. Profiles linked to a contact are refreshed by each import
unless `source = 'manual'`. Each proforma snapshots its franchise's profile
into `renewal_invoices.bill_to_json` when created; `refreshOpenDocuments`
re-points every open proforma (draft to payment pending) at the current
profile and clears its stored PDF whenever a profile changes. The tax invoice
copies the proforma's snapshot. `buildBillTo` prints the legal name, then
`SSM {new} ({old})`, `TIN`, `SST`, up to four address lines (`addressLines`
drops email lines and does not repeat a postcode or state the street already
spells out) and the payment email. Access keys: `/renewal-retention/billing-profiles`
(view) and `/billing-profiles/manage` (import and edit).

Automatic re-queuing by the reconcile job stops 48 hours after payment; after
that a person uses **Retry post-payment steps** from the invoice page.

**Receipt page.** While a payment is unconfirmed the receipt page re-reads
the view with `?poll=1` (its own rate-limit bucket, never counted as an open)
up to `receipt_poll_ceiling_seconds`, and asks
`POST /api/public/renewal/{token}/check-payment` shortly after arriving and
then every minute. That runs one CommercePay query for the link's open
session through the same `querySessionOnce` the hourly sweep uses, throttled
to one query per link per minute with `cacheAcquire`, and drives the
post-payment job after the response when it finds a payment.

**Letterhead.** Company details live in `renewal_settings` (`seller_name`,
`seller_registration_no`, `seller_address`, `seller_contact`; migration 037)
and are edited on Renewal Settings. `buildSellerBlock` in `seller.ts` is the
one builder for the PDF and the public page: Settings win; the deprecated
`RENEWAL_SELLER_*` variables are read only while no Settings line is filled
in, and never mixed with Settings lines. Stored PDFs keep the letterhead they
were rendered with. An open proforma can be re-rendered with **Re-print
proforma** (`reprint_proforma` action, recorded in the timeline); issued tax
invoices and receipts are never re-rendered.

**Proforma parity with the finance team's manual document.** The manual
proforma the finance team issues by hand carries a payment term, a sales agent,
the PIC's name and phone under Bill To, the outlet's street address under Ship
To, and bank transfer details. SIMS now prints the same, from migration 047.

- The heading names the franchise and the outlet, not the billing entity:
  `(RN) <franchise> @ <outlet> - SLURP! <PLAN> LICENSE RENEWAL (YEARLY)`.
  The franchise is `merchants.name` (the POS brand; the legal company name is
  `$.company` and belongs under Bill To), read by `franchiseNameFor`. A grouped
  invoice heads with `<n> OUTLETS`, and a franchise whose outlets resolve to
  different plans heads without a plan name. A missing merchant row falls back
  to the company name, as before.
- Dates in the meta block are `dd/mm/yyyy` (`docShortDate`); the renewal line
  reads `SUBSCRIPTION DURATION: 30 JAN 2025 - 30 JAN 2026`.
- `renewal_settings.payment_term` (`NET30`), `default_sales_agent` and
  `bank_transfer_remarks` (newline per printed line, 8 lines) are edited on
  Renewal Settings. An empty value prints nothing. A franchise can name its own
  agent on Billing Profiles (`renewal_franchise_settings.sales_agent`,
  `setSalesAgent`), falling back to the default.
- Bill To adds the renewal PIC's name and phone. They are resolved when the
  document is created (`billToSnapshotWithPic`) and stored in
  `renewal_invoices.bill_to_json` beside the billing profile, so a later change
  of contact does not rewrite a document that has already been issued.
  `refreshOpenDocuments` preserves them when a profile changes.
- Ship To prints `Outlet Name: <outlet>` and the outlet street address, from
  `outlet_subscriptions.ship_to_address` (045), snapshotted onto
  `renewal_invoice_items.ship_to_address` when the document is created. A
  missing address (or an item issued before 047) simply omits the lines. A
  grouped invoice prints `<n> outlets (see items)` and the FID, and each line
  carries its own outlet name and address beneath the description: twenty
  outlets with addresses used to bury the table pages deep.
  `copyItemForTaxInvoice` (`invoice-item-copy.ts`, pure) is the one place a
  proforma line is copied onto its tax invoice, so the address, the plan and
  the amounts cannot drift apart between the two documents.
- The line's U/Price is the price actually charged (the agreed price), and Amt
  equals it. The catalog price and the adjustment stay in
  `renewal_invoice_items`, in staff reports and in the Bukku export; no
  merchant document prints a second figure, and there is no Disc column.
- The heading facts are snapshotted when the document is created:
  `renewal_invoices.document_meta_json` (`document-meta.ts`) holds the
  franchise name, payment term, sales agent and bank remarks, and the tax
  invoice copies it with `bill_to_json`. Rendering prefers the snapshot, so a
  later settings or merchant change cannot rewrite the merchant's page or the
  PDF of a document already issued; rows issued before the column existed hold
  NULL and render from the live values, as they did then.
- Bank transfer details print as a **Remarks** block beside the online **How to
  pay** block on the proforma (and a quotation), and under the pay button on
  `/renew/{token}` while the renewal is payable. A receipt or tax invoice
  records a payment already made and carries no remarks. Online payment is
  unaffected: bank transfer is the fallback for merchants who will not pay
  online.

**Document preview.** **Preview documents** on the Company details card in
Renewal Settings opens a dialog with a toggle between a sample proforma, tax
invoice and receipt (`sample-document.ts`: a made-up
two-outlet renewal whose every name and number says SAMPLE, one outlet at an
agreed price below catalog, with a PIC, outlet addresses, and the
payment term, sales agent and bank remarks as typed) drawn by the
merchant page's `RenewalDocumentCard`. The on-screen preview follows the form
as it is typed, through `previewSellerBlock`, which applies `buildSellerBlock`'s
rules over the environment-only letterhead the settings GET returns as
`sellerFallback`. **Open PDF** calls
`GET /api/renewals/settings/document-preview?kind=` (settings view key), which
renders the sample with the saved details through the real PDF renderer. It
is never stored or numbered.

**Setting a PIC from Actions Required.** `GET /api/renewals/pic-candidates`
lists the contacts mapped to the outlet or franchise with reachability;
`POST` on the same route makes someone PIC who is not mapped yet: a new
contact (validated and duplicate-checked exactly as `POST /api/contacts`,
409 with the matches) or an existing one, then a mapping chosen by
`decidePicMapping` (reuse an exact or franchise-wide row, else add under the
contact lock with the Contacts overlap rules), then `setRenewalDesignation`.
Gated by subscriptions manage AND Contacts.

**Expired outlets in the queue.** The cycle reads back to the start of the
grace window. Outlets expired but inside grace (`partitionForCycle`'s
`inGrace`) get the readiness checks for their *existing* open entries only,
so a fix clears them without the queue filling with outlets that lapsed
unasked. Past expiry plus grace (`renewalWindowClosedBefore`), plan and PIC
entries are retired as `dismissed` with a system note
(`retireEntriesPastRenewalWindow`). Expired outlets are still never invoiced.

**Setup checklist.** The Overview opens with the steps to a first invoice
(`setup-checklist.ts`, pure): company details, an active plan, outlets on a
plan, a renewal PIC, a reachable PIC, and a succeeded nightly check. The three
queue-based steps read "not checked yet" until the nightly check has
succeeded once. The card disappears when every step is done.

**Prices and the clock, as staff see them.** An assignment-level price is
called an **Agreed price** (applies every cycle, may need approval); a
line-level price is a **One-off price** (this invoice line only). Both are
measured against the catalog price and need approval past
`override_variance_threshold_pct`. Renewal Settings draws the readiness
window, the invoicing window (derived from the furthest reminder offset), the
reminders and the grace window on one line (`settings-timeline.ts`, pure).

**Lapse.** The nightly cycle (full runs only) moves open proformas to
`lapsed` once due date plus grace is behind today (`lapse.ts`, cutoff from
`lapsedIfDueBefore`, which agrees with the public page's `payabilityOf`),
records `status_lapsed`, and marks the billed outlets `non_renewed` where
their expiry has not moved. An invoice with an open payment session is
skipped, so a late payment whose callback was lost is still found by the
reconcile sweep. Migration 038 makes `open_guard` release on `cancelled`,
`superseded` and `lapsed`, so a voided or lapsed proforma no longer blocks a
fresh one for the same group; a paid one still does.

**POS drift.** When the POS reports a later expiry than a SIMS-owned date,
the subscription sync raises an informational `pos_valid_until_drift` entry
per outlet, naming any open proforma, and resolves entries for outlets in the
same batch that no longer drift (`pos-drift.ts`, `pos-drift-store.ts`).
**Accept POS date** (subscriptions manage key) takes the POS value as the
SIMS date, marked `manual`, forward only; the next cycle then reports the
open proforma for the old date as `stale_proforma`.

**Analytics.** Periods (`analytics-periods.ts`, pure) run from three months
ahead to eleven back, plus the current and previous full years; the loader
reads the selected period's year. Figures link to the Renewal List for the
same window through `?month=` (`YYYY-MM` or `YYYY`, which replaces the
90-day window with that expiry range), `?state=` and `?opened=`. PIC
directories for the list are loaded in three queries for every franchise
(`loadRenewalDirectories`) instead of three per franchise.

**Pilot controls (migration 046).** Controls for running the cycle on
real merchant data, each with its rule in a pure, tested module.

- *Pilot scope.* `renewal_settings.cycle_scope_expiry_from` (DATE) and
  `cycle_scope_franchise_ids` (JSON array, FIDs or POS ids; each is widened to
  the merchant's other identifier, `resolveScopeFranchiseKeys`) limit the
  nightly cycle's due pass (invoices and the reminder queued with them), the
  readiness sweep and the missing-expiry check to outlets expiring on or after
  the date and, when the list is non-empty, in those franchises
  (`cycle-scope.ts`, `splitForCycle`). Both blank means every outlet. Existing
  invoices are never scoped: the lapse and stale-proforma sweeps, payment,
  post-payment and the public page run as before, and manual **New renewal**
  is not limited. An open proforma for an out-of-scope outlet gets no further
  reminders, and a reminder already queued is skipped at send time (below).
  Franchise ids are compared as trimmed strings without regard to case
  (`franchiseKey`), whether they arrive as numbers or strings. Overview and Actions Required state the active scope
  (`describeCycleScope`: "Pilot scope: outlets expiring from 1 Feb 2027, all
  franchises"), and the run status counts only in-scope outlets.
- *What the cycle skips.* Reseller-billed outlets, outlets on a billing hold and
  out-of-scope outlets are taken out before any check (`cycleSkipReason`), so
  they raise no plan or PIC entry; an entry they had from before resolves on
  the next run. Held and reseller-billed outlets due beside a grouped invoice
  are still recorded in its `excluded_outlets_json`. `is_active = 0` outlets
  were already filtered by the query.
- *Missing expiry.* Every run raises the blocking `missing_valid_until` for
  active, Slurp-billed, not-held outlets whose `valid_until` is NULL. With no
  scope, every such outlet; with a scope that lists franchises, only outlets
  of those franchises; with a scope that has a date and no franchise list,
  none (an outlet with no date cannot be placed against the date). The entry
  resolves once the date arrives or the outlet stops qualifying (`planMissingExpiryEntries`, `sweepMissingValidUntil`
  in `cycle-scope-store.ts`). Entries tied to an invoice belong to
  post-payment and are left alone.
- *Staff switches.* `GET`/`PATCH /api/renewals/subscriptions/[franchiseId]/switches`
  (read: subscriptions manage, Renewal List or Billing Profiles key; write:
  subscriptions manage) set `renewal_franchise_settings.group_invoice_enabled`
  and, per outlet, `is_active`, `billing_hold` + `hold_reason` and `billed_by` +
  `reseller_name`. A hold needs a reason and a reseller a name; lifting the hold
  or returning to Slurp clears them (`billing-switches-rules.ts`). Every change
  writes one `renewal_subscription_events` row (event type, actor, before and
  after). Setting `is_active` by hand, either way, records
  `activity_set_by = 'staff'`; sending the current value pins it the same way
  (**Keep it on** / **Keep it off** in the dialog). The dialog, opened from a Renewal List franchise card or a
  Billing Profiles row, lists every outlet, inactive ones included, with the
  last 20 changes.
- *POS-closed outlets (opt-in).* `renewal_settings.pos_closed_statuses` (JSON
  array, edited on the Settings page; empty by default) lists the POS outlet
  statuses that mean an outlet has closed for good. `merchant_outlets.status`
  is the POS `status`, `state`, `lifecycle` or `status_code` (`mapStatus`:
  numeric 1/0 become Active/Inactive, other values pass through), and some
  values describe the licence rather than the shop, so nothing is mapped until
  staff list it. With the list empty the sync never switches an outlet off by
  POS status. A listed status (trimmed, case-insensitive; `isPosStatusClosed`)
  switches an active outlet off, recorded as
  `outlet_subscriptions.activity_set_by = 'pos'`, and the sync switches it back
  on when POS stops reporting a listed status (`subscription-sync.ts`,
  `decideActivity`, `initialActivity`). `activity_set_by` records who set the
  current `is_active`: a `'staff'` row is never changed by the sync, in either
  direction, and the sync's UPDATE re-checks that in SQL so a switch made
  while it runs is kept. A row with no marker (NULL: written before 046 or by
  an import that does not set it) is never switched on. `billing_hold` is
  never written by the sync.
- *Queued reminders.* At send time the dispatch sender re-reads the
  subscriptions of every outlet on a reminder's invoice. If any was switched
  off, put on billing hold, made reseller-billed, lost its subscription or
  left the pilot scope since the reminder was queued, the row is closed as
  `cancelled` with a "Skipped: …" note: no send, no retry
  (`reminderSkipReason` in `dispatch-plan.ts`). Receipts are never re-checked.
- *Channels on designation.* Making a contact renewal PIC or CC
  (`setRenewalDesignation`) adds the channels it has no row for and can be
  reached on: email for a usable address, WhatsApp only for a recognised
  mobile number (Malaysia +601…, Singapore +658/+659; landlines and other
  countries are left to a person) (`channel-defaults.ts`). A channel already
  present, enabled or switched off, is never changed.
- *Number prefixes.* `renewal_settings.proforma_number_prefix`,
  `quotation_number_prefix` and `tax_invoice_number_prefix` (2 to 6 capital
  letters, distinct; defaults PI, QT and INV) give the `<PREFIX>-YYYY/MM-NNN`
  prefix. `renewal_invoice_sequences.series` is now the prefix itself
  (VARCHAR(6)), so each prefix has its own monthly counter: a new prefix starts
  at 001, a return to an old one continues its counter, and no number is
  issued twice (`numbering.ts`, `prefixForSeries`).
- *Cadence check.* A settings change that touches the reminder offsets or the
  readiness window must keep the window at least the furthest offset
  (`crossFieldErrors`, judged against the saved settings). The Settings page
  has a one-click pilot cadence: T-30, T-15, T-5, T-1, with a 45-day window.

## Renewal message dispatch (Respond.io)

Reminders and receipts go to the renewal PIC and every CC, on each channel
they have enabled with a usable address, through the Respond.io Developer API.
It ships switched off (`dispatch_enabled`).

- **Rows.** `renewal_dispatches` (migration 039): one row per invoice,
  dispatch type (`reminder_first`, `reminder_second`, `reminder_final`,
  `receipt`), channel and recipient, unique on those four, so re-queueing is
  idempotent. The address is frozen at enqueue.
- **Queueing.** `queueRenewalMessages` (`dispatch-enqueue.ts`) writes rows only
  while dispatch is on (AC36) and wakes the job runner. The nightly cycle
  queues `reminder_first` the night a proforma is raised, then one reminder
  per offset night (`reminderTypeForNight`: furthest offset first, nearest
  final). Post-payment queues the receipt (`queueReceiptForInvoice`).
- **Fan-out and duplicates.** `planDispatches` (pure, tested): PIC first, then
  CCs; the same contact twice is one person; a repeated address is recorded as
  `suppressed`; on a receipt, an email to the address the payer documents went
  to is suppressed, the WhatsApp receipt kept (AC23).
- **Sending.** `renewal-dispatch` job → `sendDueDispatches`. At send time it
  cancels a reminder whose invoice closed or whose licence expired, and a
  receipt for an unpaid invoice. It holds reminders to the send window (Kuala
  Lumpur time; receipts go immediately), stamps the attempt before the call,
  and calls Respond.io once. Paced at 4 per second; a 429 refunds the attempt
  and stops the pass until `Retry-After`. Failures retry after 5, 30 and 120
  minutes; the third marks the row failed and raises informational
  `dispatch_failed`, cleared when a resend succeeds. A send interrupted
  mid-call is marked failed after 15 minutes, never resent automatically.
- **Copy.** `message-templates.ts`; `dispatch-message.ts` fills it from the
  public invoice view. WhatsApp body parameters follow the order of the
  placeholders in the copy; the URL button's dynamic suffix is the renewal
  token (receipts: `{token}/receipt`). The button parameter shape must be
  confirmed against the approved template before switch-on.
- **Surfaces.** Invoice timeline lists every row; **Resend dispatch** re-queues
  the latest message for everyone it went to; the Renewal List derives
  `reminder_sent`; Overview's funnel and Analytics' engagement tab count
  reminded invoices and failed messages.
- **Payer documents stay on SMTP** (`post-payment.ts`), not Respond.io: a
  deliberate deviation from PRD 4.15 (AC22), held by the same kill switch.

## Plan catalog: licences

A plan's **Licence** (`subscription_plans.license_plan`) is free text since
4.50.0. Migration 049 changes the column from
`ENUM('essential','meal','premium','feast')` to `VARCHAR(40) NOT NULL`,
keeping every stored value; it runs only while the column is still an enum,
so a re-run is a no-op. Invoice item snapshots
(`renewal_invoice_items.license_plan`) were already `VARCHAR(40)`; no other
column held the tier.

- **What it is.** The name the renewal book uses for the plan (ESSENTIAL,
  MEAL, PREMIUM, FEAST, PLUS, SNACK, 2ND CENTRAL, or any new one) and the
  word printed on its documents. Several plans may share a licence (two PLUS
  plans at RM 2,000 and RM 2,200); `plan_code` stays the unique key.
- **Validation** (`plan-validation.ts`). Required, trimmed, 1-40 characters,
  with at least one letter or digit; stored as entered. Licences are compared
  normalised (`normalizeLicence`: NFKC, lowercased, Unicode letters and
  digits only, `\p{L}\p{N}`), so "2ND CENTRAL", "2nd-Central" and
  "2ndcentral" are one licence while "PLUS甲" and "PLUS乙" stay two, and a
  licence in any script is valid. There is no fixed list of tiers anywhere in
  the code.
- **Plan Catalog.** The plan dialog has a "Licence" text field that suggests
  the catalog's existing licences (a `datalist`); the list shows "Licence
  X" under each plan and its search matches licences; the plan page shows it
  under the title.
- **Documents.** Each line prints `(RN) SLURP! <LICENCE> LICENSE RENEWAL
  (<TERM>)`, upper-cased. The heading names the licence when every line
  shares it and falls back to `SLURP! LICENSE RENEWAL` when lines differ
  (`buildDocTitle`), on the proforma, tax invoice, receipt, PDF and Bukku
  export alike.
- **A 2nd Central on its franchise's document.** A 2nd Central is its own
  outlet (its own OID) on a 2ND CENTRAL plan. Whether it shares the main
  licence's document is the existing grouping rule, unchanged
  (`second-central-invoice.test.ts`):
  - Nightly cycle: one document per franchise and `valid_until_date` only
    when `renewal_franchise_settings.group_invoice_enabled = 1` (default 0),
    split again by term. With grouping on, the same expiry and the same term,
    the main licence (MEAL, RM 1,200) and the 2nd Central (RM 600) go on one
    proforma with two lines, each with its own licence, headed `SLURP!
    LICENSE RENEWAL`. With grouping off (the default), a different expiry
    date, a different term (the 2ND CENTRAL plan prices only a year), or the
    2nd Central on hold, reseller-billed or blocked in Actions Required, they
    are separate documents.
  - Since 4.50.1 the renewal book import switches grouping on for a
    franchise whose book rows bill a 2nd Central (a licence normalising to
    "2ndcentral" on an outlet that is on, Slurp-billed and not on hold):
    `group_invoice_enabled = 1`, the settings row inserted if missing, in the
    franchise transaction, with a `group_invoice_changed` event (source
    `renewal_book_import`, reason "The franchise has a 2nd Central"). It never
    switches grouping off. A franchise whose latest `group_invoice_changed`
    event switched it off (a person's choice on the Billing switches dialog)
    is left off and reported under For information; an off row with no such
    event is the default and is switched on. Once on, a re-import changes
    nothing.
  - Manual renewal: staff who tick both outlets get one document whatever
    the grouping switch, provided both share the expiry date and price on the
    chosen term.

## Renewal book import

**Renewal → Import** (`/renewal-retention/import`) loads the renewal book (the
Finance spreadsheet, .xlsx or .csv) into SIMS: plan assignments and agreed
prices, renewal PIC and CCs, billing profiles, ship-to addresses and each
outlet's billing flags. Staff run a dry run, read the report, then commit.
Committing the same book again changes nothing. The import only ever adds
what SIMS lacks or takes an outlet out of billing; anything a person set in
SIMS wins, and every disagreement is reported on its row.

- **Layers.** `book-import-parse.ts` (pure, tested) reads the workbook, finds
  the header row and parses dates, prices, terms, licences, flags, people and
  billing details. `book-import-plan.ts` (pure, tested) diffs each franchise
  against a snapshot of SIMS and returns the operations plus a per-row
  outcome. `book-import-apply.ts` (pure, tested) builds the outlet and profile
  SQL, so tests check every column it names against the migrations.
  `book-import.ts` loads the snapshot, executes the plan and records each
  run. The routes under `/api/renewals/import/` (`dry-run`, `commit`, `runs`,
  `runs/[runId]`) stay thin.
- **File limits.** The upload is read up to 5 MB and no further (413), .xlsx
  or .csv only. Only the first sheet is parsed (`sheets: 0`), at most 5,000
  outlets (`sheetRows`); a sheet whose used range runs past that is refused,
  not truncated. Columns past 200 are ignored. Parsing is bounded by these
  limits plus an elapsed-time check after it; the bundled xlsx cannot be
  interrupted mid-parse without a worker thread.
- **xlsx 0.18.5.** The npm package carries CVE-2023-30533 (prototype
  pollution) and CVE-2024-22363 (ReDoS). Both are fixed in SheetJS 0.19.3 and
  0.20.2+, published only on cdn.sheetjs.com, not npm. The limits above
  narrow the exposure; the upgrade is a separate decision.
- **Keys, never guesses.** FID (the merchant's `external_id`, or its `fid`
  alias) plus OID resolve to `outlet_subscriptions`. `merchants.fid` is not
  unique: a fid shared by several merchants is ambiguous, never resolved to
  any of them, and its rows are errors. Rows with a blank OID, an unknown
  franchise or outlet, or a repeated FID:OID are errors and are skipped.
- **Mangled numbers.** Registration, Old Registration, TIN, SST and phone
  cells are read as the spreadsheet displays them. A value shown in exponent
  form (`2.02001E+11`, Excel's General format for 12 digits), a registration
  number stored as a number with fewer than 12 digits, or a mobile stored as
  a number without its leading 0 is a row warning and is not written.
  One exception (4.50.0): a Registration / ID No cell stored as a whole
  number of exactly 12 digits starting 19 or 20 (an SSM year) is read as that
  number's digits, whatever it displays (`ssmNumberDigits`). A spreadsheet
  holds such a number exactly; only its display is shortened. Exponent text
  typed into a cell, and every other identifier column, keep the warning.
- **Expiry is never written.** A row whose Expiry Date differs from
  `valid_until_date`, or whose outlet has none, is reported (*Expiry differs*).
  If the end of the Renewal Date range differs from Expiry Date, that is a
  warning.
- **Prices.**
  - Price accepts `1234`, `1234.5`, `1234.50` and `1,234.50` (an `RM` prefix
    is allowed). A decimal comma (`12,00`, `1.234,50`) or anything else is a
    row error, because reading a decimal comma as thousands multiplies the
    price by a hundred.
  - Licence Plan names the plan (`resolveLicencePlan`). There are no plan
    choices on the form. The cell is compared with each active plan's
    Licence ignoring case, spaces and punctuation (`normalizeLicence`:
    "2ND CENTRAL", "2nd-Central" and "2ndcentral" are one licence).
    - One plan: it is used, whatever the book's price.
    - Several plans (the two PLUS plans): only plans with a price for the
      row's term count. The one at the book's price is used, else the one
      whose price is closest to it; a tie goes to the lowest plan code. The
      row warns which plan was taken when none was exact.
    - No plan has the licence, the cell is blank, or none of a licence's
      plans prices the term: the row gets no plan and is listed under
      "Fix before commit". Its contacts, billing profile and flags still
      import. One plan without the term's price is refused as before.
  - The book's price is final. It is the catalog price when it equals the
    plan's price for the term, otherwise an agreed price
    (`override_price_*`) at the book's price.
  - Payment Plan: ANNUALLY maps to `annually`; BI-ANNUALLY, HALF YEARLY and
    6 MONTHS map to `bi_annually`; any other value is a row error.
  - Every assignment the import makes, catalog price included, carries the
    reason "Imported from renewal book <date>". That is how a later import
    tells its own assignments from a person's.
  - Only an assignment an earlier import made is superseded. When an outlet
    is priced today (its own assignment, else the franchise's) by one a
    person made, at a different plan, term or price, SIMS is kept and the row
    reports "SIMS price RM x kept …; the book says RM y". These are counted as
    *price conflicts*.
  - Scope is franchise only when every billable row shares plan, term and
    price, no row is blocked or in conflict, every billable SIMS outlet of the
    franchise is in the book, and the franchise's current assignment is absent,
    the import's own, or the same price. Otherwise it is per outlet. A
    franchise price ends only the outlet assignments an earlier import made.
  - Writes go through `createAssignmentOn`, so the usual supersede, lock and
    approval rules apply.
- **Provenance (4.50.1, migration 049).** Every assignment the import
  creates records its run in `subscription_plan_assignments.import_run_id`
  (FK to `renewal_book_imports.id`; NULL for a person's). The planner treats
  an assignment as the import's own, to supersede, approve or end, only by
  that column (`isImportedAssignment`); the reason "Imported from renewal
  book <date>" is a label. No import had been committed before 049, so
  nothing is backfilled.
- **Approval at the scope that prices (4.50.1).** The invoice's precedence
  (`resolvePlanForOutlet`: the outlet's own assignment before the
  franchise's) is followed. Under a new franchise price the import's own
  outlet assignments are ended only when the franchise assignment they fall
  back to, as it stands after the commit's writes and approvals, invoices at
  the book's price (4.50.2); otherwise one at the book's price is kept and
  one at another price is replaced at the outlet, and the row says the
  franchise price is pending or rejected in SIMS. A rejected outlet price
  that still decides the invoice is reported, and the franchise change and
  agreed price are not claimed for that row. The franchise price is planned
  only for rows that can rely on it (not those kept on a rejected or a
  person's own price); with none, no franchise price is written, approved,
  counted or put before the approve-key check, and a franchise operation and
  its approval always carry exactly the rows that resolve to it (4.50.3); a person's matching outlet assignment that
  is pending, rejected or now over the threshold is kept and reported. A
  matching assignment of the import's own that is pending, or now over the
  threshold because the catalog or threshold moved (`not_required`), is
  approved at its own scope (`approve_assignment`, conditional on the status
  planned and on `import_run_id IS NOT NULL`). A pending franchise
  assignment is never approved while it also prices billable outlets the
  book does not price at it; the book's outlet gets its own price instead
  and the franchise one is reported. A rejected price, the import's or a
  person's, is a person's decision: kept and reported.
- **Does the book need the key.** `approvals` lists every price the commit
  would set or approve over the threshold that is not yet approved; any
  means the approve-override key is needed. These are exactly writes still to
  make, so committing the same book again, with nothing changed, writes
  nothing and needs no key.
- **Approving imported prices (4.50.0).** Committing approves every imported
  price; nothing the import sets is left `pending`. An override over the
  variance threshold is created and approved in the same transaction
  (`decideAssignmentOverride`, the committer as approver, the reason kept as
  "Imported from renewal book <date>"), and a matching pending assignment an
  earlier import made is approved. A pending price a person set, and one
  rejected in SIMS, are left as they are and reported. The report's
  `approvals` lists the prices over the threshold. A book with any is refused
  (403, `BookImportApprovalError`, rule in `priceApprovalRefusal`) unless the
  committer holds the approve-override key, so the dry run says so and
  Commit is disabled for them. The refusal is for the whole book: when a
  franchise re-planned during the commit needs the key the committer lacks,
  that franchise and every later one are not written, the run is recorded
  `refused` (migration 049) with the saved franchises' rows and the rest as
  "Not written", and the response is the same 403 with the rows needing the
  key and the run id. The run's `approve_prices` and `approvalsOnCommit`
  count the approvals actually written (committed franchises only). The form has no options: no "approve imported prices" box
  and no approval-key list; the dry-run and commit requests carry the file
  and, on commit, the dry run's SHA-256.
- **Report summary.** The dry-run and commit reports open with
  `summary` (`buildImportSummary`), built from each row outcome's `notes`, so
  a saved run shows it too (runs saved before 4.50.0 have no notes):
  - *Fix before commit*: a licence with no plan (per licence, with its
    rows), blank licence, a plan without the term's price, duplicate
    FID:OID, blank OID, FID or outlet not in SIMS, other row errors, no
    renewal PIC email, no price.
  - *Will change*: plans and prices, contacts and PICs, billing profiles,
    outlets switched off, put on hold or moved to reseller billing, ship-to.
  - *For information*: agreed prices off the catalog (plan, catalog, book
    price, variance, over-threshold flag), expiry differs, SIMS values kept
    over the book (price, rejected or pending price, PIC, billing profile,
    on/off or hold, reseller), and unknown statuses.

  Each heading lists its rows by row number and FID:OID; the row table with
  its filters stays below.
- **Branch and Status.** One way only: the import takes an outlet out of
  billing, never puts it back.
  - Branch containing RESELLER: `billed_by = 'reseller'`, with
    `reseller_name`, only from `slurp`. A different reseller name, or a SIMS
    reseller outlet whose Branch names none, is reported.
  - Closed, Switched System, Discontinued, MIA, TERMINATED and Branch PLUS
    WITHDRAWN (reason e.g. "Status TERMINATED", stored in the switch event's
    payload and shown in the switch history since 4.50.1):
    `is_active = 0` with `activity_set_by = 'staff'` (migration 046), so the
    POS sync does not switch it back on. An outlet staff pinned on
    (`is_active = 1`, `activity_set_by = 'staff'`) is kept on and reported.
  - Freeze: `billing_hold = 1`, with the reason prefixed "Renewal book: ".
  - ACTIVE, ALMOST EXPIRY, Account Renewed or blank change nothing. ACTIVE
    (or the other two) against an outlet SIMS has off or on hold is reported:
    "Off in SIMS, active in the book: switch it on by hand if that is right."
  - An unknown status (including EXPIRED and INACTIVE) changes nothing and is
    reported as a warning and under *For information*.
- **Audit.** Every flag the import changes writes a
  `renewal_subscription_events` row through `recordSwitchEvent` (migration
  046), with the importing user as actor and `source: "renewal_book_import"`
  in the payload; the switch history shows it as "(renewal book import)".
- **Contacts.**
  - PIC 1 (name, email, mobiles) becomes the renewal PIC; PIC 2 and 3 become
    CCs.
  - Phone cells are split and only Malaysian mobiles are kept. Values are
    checked with `toE164` and `isUsableEmail`.
  - An existing contact with the same email is reused, so a shared mailbox
    stays one contact across franchises. A phone that already belongs to
    another contact is not copied. Before inserting, the existing duplicate
    finder runs inside the transaction.
  - A channel is enabled only when its address is usable.
  - Scope is franchise only when every billable row names the same people
    and every billable SIMS outlet is in the book; otherwise per outlet.
  - A renewal PIC someone designated is never replaced: not for the same
    slot, and for an outlet, not when the franchise has a PIC (an outlet PIC
    would shadow it). Both are reported. A contact mapped to the whole
    franchise is not designated for one outlet through that mapping.
- **Billing profiles.**
  - Fields: Company Name as legal name, registration number (12 digits read
    as BRN), old registration number, TIN, SST and billing address
    (postcode and state split out).
  - No profile: one is created from the book's non-blank fields with
    `source = 'renewal_book'` (migration 045), `match_status = 'auto'`.
  - The book's own unconfirmed profile (`renewal_book`, `auto`) is kept
    current, and the update only applies while it still is
    (`WHERE source = 'renewal_book' AND match_status = 'auto'`).
  - A manual, Bukku-linked or confirmed profile is never overwritten: only
    its empty fields are filled (`CASE WHEN col IS NULL OR col = ''`), and
    every field where the book differs is reported.
  - The billing address is compared as words (`address-compare.ts`):
    NFKC, lowercased, letters of any script and digits; spacing and
    punctuation are ignored. The stored street is never trimmed. From the end
    of the book's address only, the town (`billing_city`), postcode, state
    (any usual spelling, e.g. Penang / Pulau Pinang, WP Kuala Lumpur) and
    "Malaysia" the profile holds are taken off, each at most once; the
    address is the same when the stored street equals the book at any of
    those steps. "1 Jalan Klang" and "1 Jalan Selangor, Klang 41000
    Selangor" differ. A town the profile does not hold is still a
    difference.
  - A blank in the book never clears a stored value. When an FID's rows
    disagree, the profile is skipped and reported.
  - Open documents are refreshed (`refreshOpenDocuments`).
- **Ship-to.** Shipping Address fills `outlet_subscriptions.ship_to_address`
  (migration 045). It is set when different and never cleared. The POS sync
  never writes it.
- **Concurrency (4.50.1).**
  - Outlet changes carry the outlet state the plan saw (`expected`). The
    executor locks the row and applies a change only while what it depends on
    is unchanged (`buildOutletUpdate`); a staff edit since (pinned on, put on
    hold, reseller, ship-to) wins, the change is left out and the row reads
    "Changed in SIMS during the import, so left as is: …".
  - Before writing, each franchise locks every catalog plan an outlet will be
    priced from after its writes (`plansUsedBy`: new assignments, approvals,
    and the franchise plan an outlet falls back to when its own price is
    ended) and the threshold row (`SELECT … FOR UPDATE`), and compares them
    with what the fresh plan decided on and what the commit checked the book
    against (`catalogDrift`); any change rolls the franchise back and asks
    for a fresh dry run. Ending an outlet price also locks the existing
    franchise assignment it falls back to and requires its planned approval
    status (4.50.2).
  - Switching grouped invoicing on locks and re-reads the qualifying 2nd
    Central outlets; if none is still on, Slurp-billed and off hold, the
    write is skipped and the row says so (4.50.2).
  - A change the executor leaves out is removed from the op, so the row and
    summary never list it as made; a rolled-back row is not listed or counted
    as an expiry difference (4.50.2).
  - Approvals and ends check the affected rows; zero (someone decided or
    ended it first) rolls the franchise back.
  - Every franchise, including one the preview planned nothing for, is
    re-read under its lock during commit.
- **Commit.**
  1. The dry run returns the file's SHA-256. Commit refuses a file that does
     not match it (409).
  2. A MySQL named lock (`GET_LOCK('sims:renewal-book-import', 0)`) allows one
     commit at a time.
  3. A `renewal_book_imports` row is written (`running`, empty `rows_json`).
  4. Each franchise with work runs in its own transaction: `lockFranchise`,
     then re-read its state and plan it again, then write. Writes are decided
     on fresh data, not on the dry run's snapshot. A franchise that fails
     rolls back alone, and its rows become errors.
  5. Each franchise's row outcomes are appended to the run's `rows_json`
     inside its transaction, so what is saved and what is recorded commit
     together. A failed franchise's rows are appended after its rollback.
  6. The run row ends `completed` with counts and every row, or `failed` with
     the error. A run left `running` for more than an hour reads as
     *interrupted* when the page loads; its saved rows can still be opened,
     and running the same book again finishes the rest. A completed run with
     rolled-back franchises shows *Completed with errors*.
- **Idempotency.** The plan is a diff, so committing a book that has already
  been applied produces no operations, and every row reads *Unchanged*. A test
  re-plans the state a plan produced to check this.
- **Access.** There is no new key, because the import does in bulk what four
  keys already govern.
  - Page, dry run and past runs: `plans/manage`.
  - Commit: `plans/manage`, `billing-profiles/manage`,
    `subscriptions/manage` and `/contacts`.
  - Committing a book with any agreed price over the variance threshold
    (which the commit approves): the commit keys plus
    `plans/approve-override`.
  - The rules are in `book-import-access.ts` and tested.
- **Schema.** Migration 045 adds `renewal_book_imports` and
  `outlet_subscriptions.ship_to_address`, and widens
  `renewal_billing_profiles.source`. It runs after 046 and 047 are in place:
  046 adds `activity_set_by` and `renewal_subscription_events`, which the
  import writes. `schema.sql` is not changed, because it is the snapshot at
  migration 025. As with migrations 030–046, these tables reach a fresh
  database through the migrations. Migration 049 makes the plan's licence
  free text (see "Plan catalog: licences").

## Milestones

**M0 – Project Setup (1 week)**

* Repo, CI/CD, docker-compose baseline, environments, secret management.
* Acceptance: pipeline builds and deploys containers to VPS; health checks green.

**M1 – Messaging Ingest & Ticket Basics (2 weeks)**

* Webhook verify/signature, inbound parsing, ticket creation, basic inbox, assignment, statuses.
* Acceptance: send/receive text; ticket lifecycle; FRT timer starts.

**M2 – POS Sync & FID/OID Resolution (1 week)**

* Daily POS sync (franchises/outlets), contact→FID/OID linking UI.
* Acceptance: POS data present; new tickets auto-tagged with correct FID/OID.

**M3 – Inbox UX, SLAs & Notes (1 week)**

* Collision control, internal notes, canned replies, priority, categories, SLA indicators.
* Acceptance: agents resolve tickets end-to-end; audit log captured.

**M4 – Renewal Scheduler (1 week)**

* Compute renewals from `outlet.expiry_date`, schedule reminders, frequency caps, outcomes.
* Acceptance: outlets within 60 days generate reminders at D-14/D-7/D-1; statuses update on actions.

**M5 – CSAT Flow (0.5 week)**

* Post-resolution CSAT (1–5 + comment) via Messaging; dashboards.
* Acceptance: CSAT responses stored; per-agent and per-FID views.

**M6 – Analytics & Exports (1 week)**

* Volume by category/FID/OID, FRT/ART, CSAT, renewal recovery; CSV export.
* Acceptance: supervisor dashboard reflects last 30 days; scheduled email export.

**M7 – Hardening, Security & UAT (1 week)**

* Rate limits, WAF, VPN-only admin UIs, backup/restore test, load test at 2× expected volume; UAT sign-off.

**M8 – Go-Live (0.5 week)**

* Production cutover, runbooks, on-call, monitoring alerts.

**M9 – Post-launch (ongoing)**

* Tuning templates, add BM translations, agent coaching, backlog grooming.

## Gathering Results

**Success Metrics (from PRD goals)**

* **FRT:** median ≤ 5 minutes (business hours); **ART:** track and target -15% vs baseline.
* **CSAT:** +20% vs baseline within 60 days; response rate ≥ 25%.
* **Renewal recovery:** ≥ 60% of due outlets complete payment within D+7 of expiry.
* **Ops efficiency:** ≥ 40% reduction in manual steps per ticket (time-and-motion sampling).

**Dashboards & Reviews**

* Weekly: SLA breaches, top categories, top merchants by volume, open backlog age.
* Monthly: CSAT trends, renewal outcomes, agent QA sampling.

**Data Quality Checks**

* POS sync drift (counts by FID/OID), orphan contacts, duplicated OIDs, reminder frequency caps.

**Post-Production Monitoring**

* Alerts on webhook error rate, WA 429 spikes, queue backlogs, sync failures, CSAT send failures.

## Need Professional Help in Developing Your Architecture?

Please contact me at [sammuti.com](https://sammuti.com) :)

## Appendix — Ready‑to‑use Artifacts

### 1) SQL Migration — add outlet expiry + renewal source

This repo relies on `schema.sql` for database updates and does not use
separate migration files.

### 2) External scheduler — Daily POS sync + renewal scheduler

Scheduled jobs run via the platform scheduler (for example, Coolify) instead of
an in-app cron service. The scheduler should trigger a backend task or API call
that runs the POS sync and renewal refresh (for example, `POST /api/merchants/import`)
at the required time zone (Asia/Kuala_Lumpur).

**File:** `api/src/scheduler/scheduler.module.ts`

```ts
import { Module } from '@nestjs/common';
import { ScheduleModule } from '@nestjs/schedule';

@Module({
  imports: [ScheduleModule.forRoot()],
  providers: [CronService, PosSyncService, RenewalService, DistLockService],
  exports: [CronService],
})
export class SchedulerModule {}
```

**File:** `api/src/pos/pos-sync.service.ts`

```ts
import { Injectable, Logger } from '@nestjs/common';
import axios from 'axios';

@Injectable()
export class PosSyncService {
  private readonly log = new Logger(PosSyncService.name);
  private readonly base = process.env.POS_BASE_URL!;
  private readonly token = process.env.POS_TOKEN!;

  private async get<T>(path: string, params?: Record<string, any>): Promise<T> {
    const res = await axios.get(`${this.base}${path}`, {
      params,
      headers: { Authorization: `Bearer ${this.token}` },
      timeout: 15000,
    });
    return res.data as T;
  }

  async syncFranchises(): Promise<void> {
    const updatedSince = new Date(Date.now() - 24*60*60*1000).toISOString();
    const items = await this.get<Array<{ fid:number; name:string; status:string }>>('/franchises', { updated_since: updatedSince });
    for (const f of items) {
      await this.upsertFranchise(f);
    }
    this.log.log(`Franchises upserted: ${items.length}`);
  }

  async syncOutlets(): Promise<void> {
    const updatedSince = new Date(Date.now() - 24*60*60*1000).toISOString();
    const items = await this.get<Array<{ oid:number; fid:number; name:string; timezone:string; expiry_date?:string; status:string; address?:any }>>('/outlets', { updated_since: updatedSince });
    for (const o of items) {
      await this.upsertOutlet(o);
    }
    this.log.log(`Outlets upserted: ${items.length}`);
  }

  // Replace with your DB adapter (TypeORM/Prisma/knex). Using plain SQL for clarity.
  private async upsertFranchise(f: {fid:number; name:string; status:string}) {
    await db.execute(
      `INSERT INTO franchise (fid, name, status) VALUES (?, ?, ?)
       ON DUPLICATE KEY UPDATE name=VALUES(name), status=VALUES(status)`,
      [f.fid, f.name, f.status]
    );
  }

  private async upsertOutlet(o: {oid:number; fid:number; name:string; timezone:string; expiry_date?:string; status:string; address?:any}) {
    await db.execute(
      `INSERT INTO outlet (oid, fid, name, timezone, address, expiry_date) VALUES (?, ?, ?, ?, CAST(? AS JSON), ?)
       ON DUPLICATE KEY UPDATE name=VALUES(name), timezone=VALUES(timezone), address=VALUES(address), expiry_date=VALUES(expiry_date)`,
      [o.oid, o.fid, o.name, o.timezone, JSON.stringify(o.address||null), o.expiry_date || null]
    );
  }
}
```

**File:** `api/src/renewal/renewal.service.ts`

```ts
import { Injectable } from '@nestjs/common';

@Injectable()
export class RenewalService {
  async refreshFromExpiryDates(lookaheadDays: number) {
    // 1) Upsert renewal rows for outlets due within lookahead window
    await db.execute(
      `INSERT INTO renewal (fid, oid, cycle_start, due_date, amount_cents, currency, status, source)
       SELECT o.fid, o.oid, DATE_SUB(o.expiry_date, INTERVAL 1 YEAR) AS cycle_start,
              o.expiry_date AS due_date, 0, 'MYR', 'due', 'computed'
       FROM outlet o
       WHERE o.expiry_date IS NOT NULL
         AND o.expiry_date BETWEEN CURDATE() AND DATE_ADD(CURDATE(), INTERVAL ? DAY)
       ON DUPLICATE KEY UPDATE due_date=VALUES(due_date), status=VALUES(status), source='computed'`,
      [lookaheadDays]
    );

    // 2) Schedule Messaging reminders (D-14, D-7, D-1, D+3)
    await this.scheduleReminders();
  }

  private async scheduleReminders() {
    // Example: enqueue jobs; actual implementation uses RabbitMQ bindings
    await mq.publish('renewal.scheduler', { type: 'build-reminders' });
  }
}
```

> The `db`/`mq`/`DistLockService` symbols represent your project’s existing database, queue, and Redis-lock adapters registered in NestJS DI.

---

### 3) Messaging Templates — drafts (EN/BM)

You’ll create these in Messaging Manager (Templates). Use **Category: Utility**.

**A) CSAT request**

* **Name:** `csat_request_v1`
* **Languages:** `en_US`, `ms_MY`
* **Body (EN):**

  > Hi {{1}}, thanks for chatting with {{2}}. Please rate our support **1–5** (5 = excellent). You can just tap a number below and optionally reply with a comment.
* **Body (BM):**

  > Hai {{1}}, terima kasih berbual dengan {{2}}. Sila beri penilaian **1–5** (5 = terbaik). Tekan nombor di bawah dan balas komen jika mahu.
* **Buttons:** Quick replies → `1`, `2`, `3`, `4`, `5`.
* **Example variables:** `{{1}} = Ali`, `{{2}} = Company Support`.
* **Sample send (within 24h window not required since template):**

```json
{
  "messaging_product": "messaging",
  "to": "+60XXXXXXXXX",
  "type": "template",
  "template": {
    "name": "csat_request_v1",
    "language": { "code": "en_US" }
  }
}
```

**B) Renewal reminder (D-14/D-7/D-1)**

* **Name:** `renewal_reminder_v1`
* **Languages:** `en_US`, `ms_MY`
* **Body (EN):**

  > {{1}} — your subscription for **{{2}}** is due on **{{3}}**. Please complete payment here: {{4}}. Reply if you need help.
* **Body (BM):**

  > {{1}} — langganan untuk **{{2}}** akan tamat pada **{{3}}**. Sila buat bayaran di sini: {{4}}. Balas jika perlukan bantuan.
* **Variables:** `{{1}} = Franchise/Brand`, `{{2}} = Outlet Name`, `{{3}} = Due Date (e.g., 28 Feb 2026)`, `{{4}} = Payment URL`.

**C) Renewal overdue (D+3)**

* **Name:** `renewal_overdue_v1`
* **Body (EN):**

  > Reminder: **{{2}}** for {{1}} expired on **{{3}}**. Use {{4}} to renew now to avoid service interruption.
* **Body (BM):**

  > Peringatan: **{{2}}** untuk {{1}} telah tamat pada **{{3}}**. Guna {{4}} untuk perbaharui sekarang untuk elak gangguan perkhidmatan.

**Send API example (same as above, change `template.name` and language).**

**Delivery & frequency caps (enforced by app):**

* Max **3 outstanding reminders** per renewal cycle.
* Stop sending once merchant replies or status becomes `paid/cancelled`.

---

### 4) Optional — NGINX location for Messaging webhook verify

**File:** `deploy/nginx/conf.d/messaging.conf`

```nginx
server {
  listen 443 ssl http2;
  server_name eng.example.my;

  # TLS config omitted for brevity

  location /webhook/messaging {
    proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
    proxy_set_header X-Forwarded-Proto https;
    proxy_pass http://api:8080/webhook/messaging;
    # Basic rate limiting
    limit_req zone=public burst=120 nodelay;
  }
}
```

That’s it — these artifacts map 1:1 to the design above and are ready for your contractors to drop into the repo.
