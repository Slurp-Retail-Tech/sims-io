"use client"

import * as React from "react"

import { Button } from "@/components/ui/button"
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card"
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog"
import { Input } from "@/components/ui/input"
import { useToast } from "@/components/toast-provider"
import type { BookImportCommitReport, BookImportReport, BookImportRunDetail, BookImportRunSummary } from "@/lib/renewal/book-import"
import type { ImportAccess } from "@/lib/renewal/book-import-access"
import type { ImportCounts, ImportSummaryGroup, RowOutcome } from "@/lib/renewal/book-import-plan"

import { ColumnHeadings, Hint, KpiTile, PageHeader, Pill, PillTabs, money, plural, shortDateTime } from "../ui"
import type { Tone } from "../ui"

/** A catalog plan as the form offers it. */
export type CatalogPlan = {
  id: string
  name: string
  licensePlan: string
  priceAnnuallyMinor: number | null
  priceBiAnnuallyMinor: number | null
}

/** The catalog's licences, each with its plans, as the book's Licence Plan cell is matched to them. */
function licencesOf(plans: readonly CatalogPlan[]): Array<{ licence: string; plans: CatalogPlan[] }> {
  const byKey = new Map<string, { licence: string; plans: CatalogPlan[] }>()
  for (const plan of plans) {
    // The import's comparison (`normalizeLicence`): letters and digits of any script.
    const key = plan.licensePlan.normalize("NFKC").toLowerCase().normalize("NFKC").replace(/[^\p{L}\p{N}]/gu, "")
    const entry = byKey.get(key) ?? { licence: plan.licensePlan.toUpperCase(), plans: [] }
    entry.plans.push(plan)
    byKey.set(key, entry)
  }
  return [...byKey.values()].sort((left, right) => left.licence.localeCompare(right.licence))
}

type Filter = "all" | "create" | "update" | "unchanged" | "warning" | "error" | "expiry"
const PAGE_SIZE = 100

const STATUS_PILL: Record<RowOutcome["status"], { label: string; tone: Tone }> = {
  create: { label: "Create", tone: "green" },
  update: { label: "Update", tone: "blue" },
  unchanged: { label: "Unchanged", tone: "gray" },
  error: { label: "Error", tone: "red" },
}

const RUN_PILL: Record<BookImportRunSummary["status"] | "partial", { label: string; tone: Tone; help?: string }> = {
  running: { label: "Running", tone: "blue" },
  completed: { label: "Completed", tone: "green" },
  partial: {
    label: "Completed with errors",
    tone: "amber",
    help: "Some franchises rolled back and saved nothing. Run the same book again to retry them.",
  },
  failed: { label: "Failed", tone: "red" },
  refused: {
    label: "Refused part-way",
    tone: "amber",
    help: "A price over the variance threshold appeared while committing and the committer lacks the approve-override key. Franchises before it were saved; nothing after it was written. Ask someone with the key to run the book again.",
  },
  interrupted: {
    label: "Interrupted",
    tone: "amber",
    help: "Started over an hour ago and never finished, so the server likely restarted mid-commit. Franchises it finished are saved; run the import again to finish the rest.",
  },
}

/** What the report on screen is: a preview, the commit just made, or an earlier commit. */
type Shown =
  | { kind: "dry-run"; report: BookImportReport; file: File }
  | { kind: "committed"; report: BookImportCommitReport }
  | { kind: "past"; run: BookImportRunDetail }

/**
 * Renewal -> Import: upload the renewal book, read the dry run, then commit.
 *
 * The dry run writes nothing. Commit sends the same file back with the dry
 * run's hash, so what is committed is what was previewed; changing the file
 * asks for a fresh dry run first. Re-running the same book reports every row
 * unchanged. The book's prices are final: committing approves them, so a
 * book with prices over the variance threshold needs the approve key.
 */
export function ImportView({ access, plans }: { access: ImportAccess; plans: CatalogPlan[] }) {
  const { showToast } = useToast()
  const fileInput = React.useRef<HTMLInputElement>(null)
  const [file, setFile] = React.useState<File | null>(null)
  const licences = React.useMemo(() => licencesOf(plans), [plans])
  const [running, setRunning] = React.useState<"dry-run" | "commit" | null>(null)
  const [requestError, setRequestError] = React.useState<string | null>(null)
  const [shown, setShown] = React.useState<Shown | null>(null)
  const [confirming, setConfirming] = React.useState(false)

  const [runs, setRuns] = React.useState<BookImportRunSummary[]>([])
  const [runsLoading, setRunsLoading] = React.useState(true)
  const [runsError, setRunsError] = React.useState<string | null>(null)
  const [openingRun, setOpeningRun] = React.useState<string | null>(null)

  const loadRuns = React.useCallback(async () => {
    setRunsLoading(true)
    setRunsError(null)
    try {
      const response = await fetch("/api/renewals/import/runs", { cache: "no-store" })
      if (!response.ok) throw new Error("Unable to load past imports.")
      setRuns(((await response.json()) as { runs: BookImportRunSummary[] }).runs)
    } catch (error) {
      setRunsError(error instanceof Error ? error.message : "Unable to load past imports.")
    } finally {
      setRunsLoading(false)
    }
  }, [])

  React.useEffect(() => {
    void loadRuns()
  }, [loadRuns])

  async function send(
    path: string,
    extra: Record<string, string> = {}
  ): Promise<{ report?: BookImportCommitReport; error?: string; ok: boolean }> {
    const form = new FormData()
    form.append("file", file as File)
    for (const [key, value] of Object.entries(extra)) form.append(key, value)
    const response = await fetch(path, { method: "POST", body: form })
    const payload = (await response.json().catch(() => ({}))) as {
      report?: BookImportCommitReport
      error?: string
      rows?: number[]
    }
    const rowsNote = payload.rows && payload.rows.length > 0 ? ` Rows: ${payload.rows.join(", ")}.` : ""
    return { ...payload, error: payload.error ? `${payload.error}${rowsNote}` : undefined, ok: response.ok && Boolean(payload.report) }
  }

  async function dryRun() {
    if (!file) return
    setRunning("dry-run")
    setRequestError(null)
    try {
      const result = await send("/api/renewals/import/dry-run")
      if (!result.ok || !result.report) {
        setRequestError(result.error ?? "Unable to read the renewal book.")
        return
      }
      setShown({ kind: "dry-run", report: result.report, file })
    } catch {
      setRequestError("Unable to reach the server. Try again.")
    } finally {
      setRunning(null)
    }
  }

  async function commit() {
    if (shown?.kind !== "dry-run") return
    setRunning("commit")
    setRequestError(null)
    try {
      const result = await send("/api/renewals/import/commit", { sha256: shown.report.sha256 })
      if (!result.ok || !result.report) {
        setRequestError(result.error ?? "Unable to commit the renewal book.")
        // A refusal part-way is recorded as a run; show it in Past imports.
        void loadRuns()
        return
      }
      setShown({ kind: "committed", report: result.report })
      showToast(
        result.report.failedFranchises > 0
          ? `Committed, but ${plural(result.report.failedFranchises, "franchise")} rolled back. See the errors below.`
          : "Renewal book committed.",
        result.report.failedFranchises > 0 ? "error" : "success"
      )
      void loadRuns()
    } catch {
      setRequestError("Unable to reach the server. The commit may still be running; check Past imports before trying again.")
    } finally {
      setRunning(null)
      setConfirming(false)
    }
  }

  async function openRun(runId: string) {
    setOpeningRun(runId)
    try {
      const response = await fetch(`/api/renewals/import/runs/${runId}`, { cache: "no-store" })
      if (!response.ok) throw new Error()
      setShown({ kind: "past", run: ((await response.json()) as { run: BookImportRunDetail }).run })
    } catch {
      showToast("Unable to load that import.", "error")
    } finally {
      setOpeningRun(null)
    }
  }

  const stale = shown?.kind === "dry-run" && shown.file !== file
  const commitBlocker = !access.canCommit
    ? `Committing also needs: ${access.missingForCommit.join(", ")}.`
    : shown?.kind !== "dry-run"
      ? "Run the dry run first."
      : stale
        ? "The file changed since the dry run. Run it again first."
        : shown.report.counts.create + shown.report.counts.update === 0
          ? "Nothing to write: every row is unchanged or an error."
          : shown.report.approvals.length > 0 && !access.canApprovePrices
            ? `This book has ${plural(shown.report.approvals.length, "agreed price")} over the variance threshold. Committing approves them, which needs the Plan Catalog approve-override key. Ask someone who holds it to commit.`
            : null

  return (
    <div className="animate-in fade-in slide-in-from-bottom-2 flex flex-col gap-5">
      <PageHeader
        title="Renewal Import"
        description="Load the renewal book into SIMS: plans and agreed prices, renewal PICs, billing profiles, ship-to addresses and outlet status. Expiry dates are compared, never written."
      />

      <Card>
        <CardHeader>
          <CardTitle className="text-base">1. Book</CardTitle>
          <CardDescription>
            Each row&apos;s Licence Plan finds the active plan with that licence, ignoring case, spaces and punctuation. Where plans share a
            licence, the one whose price for the row&apos;s term is the book&apos;s price is used. A row no plan fits imports without a plan
            and is listed under Fix before commit.
          </CardDescription>
        </CardHeader>
        <CardContent className="flex flex-col gap-4">
          <div className="flex flex-wrap items-center gap-3">
            <input
              ref={fileInput}
              type="file"
              accept=".xlsx,.csv"
              className="hidden"
              onChange={(event) => {
                setFile(event.target.files?.[0] ?? null)
                setRequestError(null)
              }}
            />
            <Button variant="outline" size="sm" onClick={() => fileInput.current?.click()} disabled={running !== null}>
              {file ? "Choose another file" : "Choose the renewal book"}
            </Button>
            <span className="text-muted-foreground text-sm">{file ? file.name : "No file chosen (.xlsx or .csv)."}</span>
          </div>

          {plans.length === 0 ? (
            <p className="text-sm text-amber-700 dark:text-amber-400">
              The plan catalog has no active plans. Add them under Plan Catalog before importing.
            </p>
          ) : (
            <div className="flex flex-col gap-1.5">
              <span className="text-muted-foreground text-xs">Licences with an active plan</span>
              <div className="flex flex-wrap gap-1.5">
                {licences.map((entry) => (
                  <Hint
                    key={entry.licence}
                    content={entry.plans
                      .map((plan) => `${plan.name}: ${money(plan.priceAnnuallyMinor)}/yr, ${money(plan.priceBiAnnuallyMinor)}/6 mo`)
                      .join(" · ")}
                  >
                    <span className="bg-muted rounded-full px-2.5 py-0.5 text-xs font-medium">
                      {entry.licence}
                      {entry.plans.length > 1 ? ` · ${entry.plans.length} plans` : ""}
                    </span>
                  </Hint>
                ))}
              </div>
            </div>
          )}

          <p className="text-muted-foreground text-xs">
            The book&apos;s price is final: catalog when it equals the plan&apos;s price for the term, otherwise an agreed price. Committing
            approves every imported price in your name; a book with prices over the variance threshold needs the approve-override key to
            commit.
          </p>

          <div className="flex flex-wrap items-center gap-3">
            <Button size="sm" onClick={() => void dryRun()} disabled={!file || running !== null || plans.length === 0}>
              {running === "dry-run" ? "Reading the book…" : "Dry run"}
            </Button>
            <span className="text-muted-foreground text-xs">Writes nothing. Shows what committing would change.</span>
          </div>
          {requestError ? <p className="text-destructive text-sm">{requestError}</p> : null}
        </CardContent>
      </Card>

      {shown ? (
        <ReportCard
          key={shown.kind === "past" ? `past-${shown.run.id}` : `${shown.kind}-${shown.report.sha256}`}
          shown={shown}
          stale={stale}
          action={
            shown.kind === "dry-run" ? (
              <Hint content={commitBlocker}>
                <Button size="sm" disabled={commitBlocker !== null || running !== null} onClick={() => setConfirming(true)}>
                  {running === "commit" ? "Committing…" : "Commit"}
                </Button>
              </Hint>
            ) : (
              <Button variant="ghost" size="sm" onClick={() => setShown(null)}>
                Close
              </Button>
            )
          }
        />
      ) : null}

      <Card>
        <CardHeader>
          <CardTitle className="text-base">Past imports</CardTitle>
          <CardDescription>Each commit, who ran it and what it changed. Dry runs are not recorded.</CardDescription>
        </CardHeader>
        <CardContent>
          {runsLoading ? <p className="text-muted-foreground py-4 text-center text-sm">Loading…</p> : null}
          {!runsLoading && runsError ? (
            <div className="flex items-center justify-center gap-3 py-4">
              <p className="text-destructive text-sm">{runsError}</p>
              <Button variant="outline" size="sm" onClick={() => void loadRuns()}>
                Retry
              </Button>
            </div>
          ) : null}
          {!runsLoading && !runsError && runs.length === 0 ? (
            <p className="text-muted-foreground py-4 text-center text-sm">No imports committed yet.</p>
          ) : null}
          {!runsLoading && !runsError && runs.length > 0 ? (
            <div className="overflow-x-auto">
              <div className="min-w-[640px]">
                <ColumnHeadings
                  grid={RUN_GRID}
                  columns={[{ label: "File" }, { label: "Committed" }, { label: "Changed" }, { label: "Status" }, { label: "" }]}
                />
                {runs.map((run) => {
                  const pill = RUN_PILL[run.status === "completed" && (run.counts?.failedFranchises ?? 0) > 0 ? "partial" : run.status]
                  return (
                    <div key={run.id} className={`grid items-center gap-3 border-b px-2 py-2.5 text-sm ${RUN_GRID}`}>
                      <span className="truncate font-medium">{run.fileName}</span>
                      <span className="text-muted-foreground text-xs">
                        {shortDateTime(run.startedAt)}
                        {run.createdByName ? ` · ${run.createdByName}` : ""}
                        {run.approvePrices ? " · approved prices" : ""}
                      </span>
                      <span className="text-muted-foreground text-xs">
                        {run.counts
                          ? changedLine(run.counts)
                          : run.savedRows > 0
                            ? `${plural(run.savedRows, "row")} saved before it stopped`
                            : (run.errorMessage ?? "—")}
                      </span>
                      <Hint content={pill.help ?? (run.status === "failed" ? run.errorMessage : null)}>
                        <Pill tone={pill.tone}>{pill.label}</Pill>
                      </Hint>
                      <div className="flex justify-end">
                        {run.counts || run.savedRows > 0 ? (
                          <Button variant="ghost" size="sm" disabled={openingRun !== null} onClick={() => void openRun(run.id)}>
                            {openingRun === run.id ? "Opening…" : "View rows"}
                          </Button>
                        ) : null}
                      </div>
                    </div>
                  )
                })}
              </div>
            </div>
          ) : null}
        </CardContent>
      </Card>

      <CommitDialog
        open={confirming}
        onOpenChange={(open) => {
          if (running !== "commit") setConfirming(open)
        }}
        report={shown?.kind === "dry-run" ? shown.report : null}
        loading={running === "commit"}
        onConfirm={() => void commit()}
      />
    </div>
  )
}

const RUN_GRID = "grid-cols-[minmax(0,1.4fr)_minmax(0,1.2fr)_minmax(0,1.6fr)_auto_auto]"
const ROW_GRID = "grid-cols-[3.5rem_minmax(0,1.1fr)_6.5rem_minmax(0,2.4fr)]"

function changedLine(counts: ImportCounts): string {
  const failed = counts.failedFranchises > 0 ? ` · ${plural(counts.failedFranchises, "franchise")} rolled back` : ""
  return `${counts.create} created · ${counts.update} updated · ${counts.unchanged} unchanged · ${counts.error} errors${failed}`
}

/**
 * The commit confirmation. The book's prices are final, so it says how many
 * agreed prices over the variance threshold the commit approves in the
 * committer's name; each is listed, with its variance, under For information.
 */
function CommitDialog({
  open,
  onOpenChange,
  report,
  loading,
  onConfirm,
}: {
  open: boolean
  onOpenChange: (open: boolean) => void
  report: BookImportReport | null
  loading: boolean
  onConfirm: () => void
}) {
  const confirmedRef = React.useRef(false)
  React.useEffect(() => {
    confirmedRef.current = false
  }, [open])
  if (!report) return null
  const { counts, approvals } = report

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-w-md">
        <DialogHeader>
          <DialogTitle>Commit the renewal book?</DialogTitle>
          <DialogDescription>
            {plural(counts.create + counts.update, "row")} will be written across {plural(counts.franchises, "franchise")}, each
            franchise in its own transaction.{" "}
            {counts.error > 0 ? `${plural(counts.error, "row")} have errors; what an error stops is not written. ` : ""}
            {counts.priceConflicts > 0 ? `${plural(counts.priceConflicts, "row")} keep the price set in SIMS. ` : ""}
          </DialogDescription>
        </DialogHeader>
        <p className="text-sm">
          {approvals.length === 0
            ? "No imported price is over the variance threshold. Every price is set as the book says."
            : `${plural(approvals.length, "agreed price")} over the variance threshold will be approved in your name (listed under For information). Every other price is set as the book says.`}
        </p>
        <DialogFooter>
          <Button type="button" variant="outline" disabled={loading} onClick={() => onOpenChange(false)}>
            Cancel
          </Button>
          <Button
            type="button"
            disabled={loading}
            onClick={() => {
              if (confirmedRef.current || loading) return
              confirmedRef.current = true
              onConfirm()
            }}
          >
            {loading ? "Working..." : "Commit"}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}

function ReportCard({ shown, stale, action }: { shown: Shown; stale: boolean; action: React.ReactNode }) {
  const [filter, setFilter] = React.useState<Filter>("all")
  const [search, setSearch] = React.useState("")
  const [limit, setLimit] = React.useState(PAGE_SIZE)

  const counts = shown.kind === "past" ? shown.run.counts : shown.report.counts
  const rows = shown.kind === "past" ? shown.run.rows : shown.report.rows
  const summary = shown.kind === "past" ? shown.run.summary : shown.report.summary
  const title =
    shown.kind === "dry-run"
      ? `2. Dry run of ${shown.report.fileName}`
      : shown.kind === "committed"
        ? `Committed ${shown.report.fileName}`
        : `Import of ${shown.run.fileName}, ${shortDateTime(shown.run.startedAt)}`

  const visible = React.useMemo(() => {
    const term = search.trim().toLowerCase()
    return rows.filter((row) => {
      if (filter === "warning" && row.warnings.length === 0) return false
      if (filter === "expiry" && !row.expiryMismatch) return false
      if (filter !== "all" && filter !== "warning" && filter !== "expiry" && row.status !== filter) return false
      if (!term) return true
      return [row.fid, row.oid, row.outletName, `${row.fid}:${row.oid}`].some((value) => value?.toLowerCase().includes(term))
    })
  }, [rows, filter, search])

  if (!counts) {
    return null
  }

  return (
    <Card>
      <CardHeader className="flex flex-row flex-wrap items-start justify-between gap-3">
        <div>
          <CardTitle className="text-base">{title}</CardTitle>
          <CardDescription>
            {shown.kind === "dry-run"
              ? shown.report.approvals.length > 0
                ? `Nothing has been written. ${plural(shown.report.approvals.length, "agreed price")} over the ${shown.report.thresholdPercent}% variance threshold: committing approves them, which needs the approve-override key.`
                : "Nothing has been written. Check Fix before commit, then commit."
              : shown.kind === "committed" && shown.report.failedFranchises > 0
                ? `${plural(shown.report.failedFranchises, "franchise")} rolled back and saved nothing; their rows are errors. Run the import again to retry them.`
                : "Running the same book again changes nothing."}
          </CardDescription>
          {shown.kind !== "past" && shown.report.missingColumns.length > 0 ? (
            <p className="mt-1.5 text-xs text-amber-700 dark:text-amber-400">
              Columns not found, so not imported: {shown.report.missingColumns.join(", ")}.
            </p>
          ) : null}
          {stale ? (
            <p className="mt-1.5 text-xs text-amber-700 dark:text-amber-400">The file changed since this dry run.</p>
          ) : null}
        </div>
        {action}
      </CardHeader>
      <CardContent className="flex flex-col gap-4">
        <ReportSummary
          groups={summary}
          legacy={rows.length > 0 && rows.every((row) => row.notes === undefined)}
          onPickRow={(row) => {
            setFilter("all")
            setSearch(`${row.fid}:${row.oid}`)
            setLimit(PAGE_SIZE)
          }}
        />

        <div className="grid grid-cols-2 gap-3 sm:grid-cols-3 lg:grid-cols-6">
          <KpiTile label="Rows" value={String(counts.rows)} meta={plural(counts.franchises, "franchise")} />
          <KpiTile label="Create" value={String(counts.create)} onClick={() => setFilter("create")} hint="Rows that add something new: a plan price, a PIC, a contact or a billing profile." />
          <KpiTile label="Update" value={String(counts.update)} onClick={() => setFilter("update")} hint="Rows that only change what SIMS already holds." />
          <KpiTile label="Unchanged" value={String(counts.unchanged)} onClick={() => setFilter("unchanged")} />
          <KpiTile label="Errors" value={String(counts.error)} metaTone="red" meta={counts.error > 0 ? "see the rows" : undefined} onClick={() => setFilter("error")} />
          <KpiTile
            label="Expiry differs"
            value={String(counts.expiryMismatches)}
            onClick={() => setFilter("expiry")}
            hint="The book's Expiry Date is not the outlet's valid-until in SIMS, or SIMS has none. Reported only; the import never changes expiry."
          />
        </div>
        <p className="text-muted-foreground text-xs">
          {[
            `${plural(counts.assignmentsCreated, "plan price")} set`,
            counts.assignmentsNeedingApproval > 0 ? `${counts.assignmentsNeedingApproval} waiting for approval` : null,
            counts.assignmentsApproved > 0 ? `${counts.assignmentsApproved} approved` : null,
            counts.assignmentsEnded > 0 ? `${plural(counts.assignmentsEnded, "old price")} ended` : null,
            `${plural(counts.contactsCreated, "contact")} created`,
            `${plural(counts.picsSet, "PIC")} and ${plural(counts.ccsSet, "CC")} set`,
            `${plural(counts.profilesWritten, "billing profile")} written`,
            `${plural(counts.subscriptionsUpdated, "outlet")} updated`,
            counts.priceConflicts > 0 ? `${plural(counts.priceConflicts, "row")} kept the SIMS price` : null,
            counts.failedFranchises > 0 ? `${plural(counts.failedFranchises, "franchise")} rolled back` : null,
          ]
            .filter(Boolean)
            .join(" · ")}
        </p>

        <div className="flex flex-wrap items-center justify-between gap-3">
          <PillTabs<Filter>
            size="sm"
            value={filter}
            onChange={(key) => {
              setFilter(key)
              setLimit(PAGE_SIZE)
            }}
            tabs={[
              { key: "all", label: `All ${counts.rows}` },
              { key: "create", label: `Create ${counts.create}` },
              { key: "update", label: `Update ${counts.update}` },
              { key: "unchanged", label: `Unchanged ${counts.unchanged}` },
              { key: "warning", label: `Warnings ${counts.warning}` },
              { key: "error", label: `Errors ${counts.error}` },
              { key: "expiry", label: `Expiry differs ${counts.expiryMismatches}` },
            ]}
          />
          <Input
            value={search}
            onChange={(event) => {
              setSearch(event.target.value)
              setLimit(PAGE_SIZE)
            }}
            placeholder="Search FID, OID or outlet"
            className="h-8 w-full sm:w-64"
          />
        </div>

        {visible.length === 0 ? (
          <p className="text-muted-foreground py-6 text-center text-sm">
            {rows.length === 0 ? "The book has no data rows." : "No rows match this filter."}
          </p>
        ) : (
          <div className="overflow-x-auto">
            <div className="min-w-[760px]">
              <ColumnHeadings grid={ROW_GRID} columns={[{ label: "Row" }, { label: "Outlet" }, { label: "Result" }, { label: "Details" }]} />
              {visible.slice(0, limit).map((row) => (
                <OutcomeRow key={row.rowNumber} row={row} />
              ))}
            </div>
          </div>
        )}
        {visible.length > limit ? (
          <Button variant="outline" size="sm" className="self-center" onClick={() => setLimit((current) => current + PAGE_SIZE)}>
            Show {Math.min(PAGE_SIZE, visible.length - limit)} more of {visible.length - limit}
          </Button>
        ) : null}
      </CardContent>
    </Card>
  )
}

const GROUP_TONE: Record<ImportSummaryGroup["key"], { box: string; title: string; empty: string }> = {
  fix: {
    box: "border-red-200 dark:border-red-900/60",
    title: "text-red-700 dark:text-red-400",
    empty: "Nothing to fix.",
  },
  change: {
    box: "border-blue-200 dark:border-blue-900/60",
    title: "text-blue-700 dark:text-blue-400",
    empty: "Nothing will change.",
  },
  info: {
    box: "border-border",
    title: "text-muted-foreground",
    empty: "Nothing to note.",
  },
}

/** Rows listed per heading before "show all". */
const SUMMARY_ROWS = 12

/**
 * The summary at the top of the report: Fix before commit, Will change, For
 * information. Each heading lists its rows by row number and FID:OID; picking
 * one finds it in the row list below.
 */
function ReportSummary({
  groups,
  legacy,
  onPickRow,
}: {
  groups: ImportSummaryGroup[]
  /** A run saved before 4.50.0: its rows carry nothing to summarise. */
  legacy: boolean
  onPickRow: (row: { fid: string; oid: string }) => void
}) {
  if (legacy) {
    return <p className="text-muted-foreground text-xs">This import was saved before the summary existed; see the rows below.</p>
  }
  if (groups.every((group) => group.items.length === 0)) {
    return null
  }
  return (
    <div className="grid gap-3 lg:grid-cols-3">
      {groups.map((group) => {
        const tone = GROUP_TONE[group.key]
        return (
          <section key={group.key} className={`flex flex-col gap-2 rounded-lg border p-3 ${tone.box}`}>
            <h3 className={`text-sm font-semibold ${tone.title}`}>{group.title}</h3>
            {group.items.length === 0 ? (
              <p className="text-muted-foreground text-xs">{tone.empty}</p>
            ) : (
              <ul className="flex flex-col gap-2">
                {group.items.map((item) => (
                  <SummaryItem key={`${item.code}-${item.detail ?? ""}`} item={item} onPickRow={onPickRow} />
                ))}
              </ul>
            )}
          </section>
        )
      })}
    </div>
  )
}

function SummaryItem({
  item,
  onPickRow,
}: {
  item: ImportSummaryGroup["items"][number]
  onPickRow: (row: { fid: string; oid: string }) => void
}) {
  const [expanded, setExpanded] = React.useState(false)
  const shownRows = expanded ? item.rows : item.rows.slice(0, SUMMARY_ROWS)
  if (item.rows.some((row) => row.price)) {
    return (
      <li className="flex flex-col gap-1">
        <span className="text-xs font-medium">
          {item.label} <span className="text-muted-foreground font-normal">· {plural(item.rows.length, "row")}</span>
        </span>
        <div className="max-h-64 overflow-auto rounded-md border">
          <table className="w-full text-[11px]">
            <thead className="bg-muted/50 text-muted-foreground sticky top-0">
              <tr className="text-left">
                <th className="px-1.5 py-1 font-medium">Row</th>
                <th className="px-1.5 py-1 font-medium">Plan</th>
                <th className="px-1.5 py-1 text-right font-medium">Catalog</th>
                <th className="px-1.5 py-1 text-right font-medium">Book</th>
                <th className="px-1.5 py-1 text-right font-medium">Var.</th>
              </tr>
            </thead>
            <tbody>
              {shownRows.map((row) => (
                <tr key={row.rowNumber} className="border-t">
                  <td className="px-1.5 py-1">
                    <button
                      type="button"
                      onClick={() => onPickRow(row)}
                      className="font-mono hover:underline"
                      title="Find this row below"
                    >
                      {row.rowNumber} · {row.fid}:{row.oid}
                    </button>
                  </td>
                  <td className="px-1.5 py-1">{row.price?.planName ?? "—"}</td>
                  <td className="px-1.5 py-1 text-right tabular-nums">{row.price ? money(row.price.catalogMinor) : "—"}</td>
                  <td className="px-1.5 py-1 text-right tabular-nums">{row.price ? money(row.price.bookMinor) : "—"}</td>
                  <td
                    className={`px-1.5 py-1 text-right tabular-nums ${row.price?.overThreshold ? "font-medium text-amber-700 dark:text-amber-400" : ""}`}
                    title={row.price?.overThreshold ? "Over the variance threshold: committing approves it" : undefined}
                  >
                    {row.price ? `${row.price.variancePercent > 0 ? "+" : ""}${row.price.variancePercent}%` : "—"}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
        {item.rows.length > SUMMARY_ROWS ? (
          <button
            type="button"
            onClick={() => setExpanded((current) => !current)}
            className="text-muted-foreground self-start px-1 text-[11px] underline-offset-2 hover:underline"
          >
            {expanded ? "Show fewer" : `+${item.rows.length - SUMMARY_ROWS} more`}
          </button>
        ) : null}
      </li>
    )
  }
  return (
    <li className="flex flex-col gap-1">
      <span className="text-xs font-medium">
        {item.label} <span className="text-muted-foreground font-normal">· {plural(item.rows.length, "row")}</span>
      </span>
      <div className="flex flex-wrap gap-1">
        {shownRows.map((row) => (
          <button
            key={row.rowNumber}
            type="button"
            onClick={() => onPickRow(row)}
            className="bg-muted hover:bg-muted/70 rounded px-1.5 py-0.5 font-mono text-[11px]"
            title="Find this row below"
          >
            {row.rowNumber} · {row.fid || "—"}:{row.oid || "—"}
          </button>
        ))}
        {item.rows.length > SUMMARY_ROWS ? (
          <button
            type="button"
            onClick={() => setExpanded((current) => !current)}
            className="text-muted-foreground px-1 text-[11px] underline-offset-2 hover:underline"
          >
            {expanded ? "Show fewer" : `+${item.rows.length - SUMMARY_ROWS} more`}
          </button>
        ) : null}
      </div>
    </li>
  )
}

function OutcomeRow({ row }: { row: RowOutcome }) {
  const pill = STATUS_PILL[row.status]
  return (
    <div className={`grid items-start gap-3 border-b px-2 py-2.5 text-sm ${ROW_GRID}`}>
      <span className="text-muted-foreground tabular-nums">{row.rowNumber}</span>
      <div className="flex min-w-0 flex-col">
        <span className="truncate font-medium">{row.outletName ?? "—"}</span>
        <span className="text-muted-foreground text-xs">
          FID {row.fid || "—"} · OID {row.oid || "—"}
        </span>
      </div>
      <div>
        <Pill tone={pill.tone}>{pill.label}</Pill>
      </div>
      <ul className="flex min-w-0 flex-col gap-0.5 text-xs">
        {row.errors.map((message, index) => (
          <li key={`e-${index}`} className="text-destructive">
            {message}
          </li>
        ))}
        {row.changes.map((message, index) => (
          <li key={`c-${index}`}>{message}</li>
        ))}
        {row.warnings.map((message, index) => (
          <li key={`w-${index}`} className="text-amber-700 dark:text-amber-400">
            {message}
          </li>
        ))}
        {row.errors.length + row.changes.length + row.warnings.length === 0 ? (
          <li className="text-muted-foreground">Already as the book says.</li>
        ) : null}
      </ul>
    </div>
  )
}
