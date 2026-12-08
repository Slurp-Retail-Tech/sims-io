"use client"

import * as React from "react"

import { Button } from "@/components/ui/button"
import { Checkbox } from "@/components/ui/checkbox"
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog"
import { Input } from "@/components/ui/input"
import { useToast } from "@/components/toast-provider"

import { longDate, shortDateTime } from "./ui"

type SwitchOutlet = {
  outletId: string
  outletName: string | null
  validUntilDate: string | null
  posStatus: string | null
  posReportsClosed: boolean
  isActive: boolean
  activitySetBy: "pos" | "staff" | null
  billingHold: boolean
  holdReason: string | null
  billedBy: "slurp" | "reseller"
  resellerName: string | null
}

type FranchiseSwitches = {
  franchiseId: string
  name: string | null
  fid: string | null
  groupInvoiceEnabled: boolean
  outlets: SwitchOutlet[]
  history: Array<{ id: string; outletId: string | null; summary: string; actorName: string | null; createdAt: string }>
}

export type BillingSwitchesTarget = { franchiseId: string; label: string }

/**
 * The switches that decide whether SIMS bills an outlet: grouped invoicing
 * for the franchise, and per outlet whether it is active, on a billing hold,
 * or billed by a reseller. Every outlet is listed, switched off or not, so
 * one switched off can be switched back on. Each change saves on its own and
 * is recorded with who made it; the recent changes are listed underneath.
 *
 * Shared by the Renewal List and Billing Profiles.
 */
export function BillingSwitchesDialog({
  target,
  canManage,
  onOpenChange,
  onChanged,
}: {
  target: BillingSwitchesTarget | null
  canManage: boolean
  onOpenChange: (open: boolean) => void
  onChanged?: () => void
}) {
  const { showToast } = useToast()
  const [data, setData] = React.useState<FranchiseSwitches | null>(null)
  const [error, setError] = React.useState<string | null>(null)
  const [busy, setBusy] = React.useState<string | null>(null)

  React.useEffect(() => {
    if (!target) {
      setData(null)
      setError(null)
      return
    }
    let cancelled = false
    fetch(`/api/renewals/subscriptions/${encodeURIComponent(target.franchiseId)}/switches`, { cache: "no-store" })
      .then(async (response) => {
        const payload = (await response.json().catch(() => ({}))) as { switches?: FranchiseSwitches; error?: string }
        if (!response.ok || !payload.switches) throw new Error(payload.error ?? "Unable to load the switches.")
        if (!cancelled) setData(payload.switches)
      })
      .catch((loadError: unknown) => {
        if (!cancelled) setError(loadError instanceof Error ? loadError.message : "Unable to load the switches.")
      })
    return () => {
      cancelled = true
    }
  }, [target])

  async function save(key: string, body: Record<string, unknown>): Promise<boolean> {
    if (!target) return false
    setBusy(key)
    try {
      const response = await fetch(`/api/renewals/subscriptions/${encodeURIComponent(target.franchiseId)}/switches`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      })
      const payload = (await response.json().catch(() => ({}))) as { switches?: FranchiseSwitches; error?: string; changed?: number }
      if (!response.ok) {
        showToast(payload.error ?? "Unable to save the change.", "error")
        return false
      }
      if (payload.switches) setData(payload.switches)
      if (payload.changed) {
        showToast("Saved. The next nightly check uses it.", "success")
        onChanged?.()
      }
      return true
    } catch {
      showToast("Unable to reach the server. Try again.", "error")
      return false
    } finally {
      setBusy(null)
    }
  }

  return (
    <Dialog open={target !== null} onOpenChange={onOpenChange}>
      <DialogContent className="max-h-[85vh] overflow-y-auto sm:max-w-3xl">
        <DialogHeader>
          <DialogTitle>Billing switches · {target?.label}</DialogTitle>
          <DialogDescription>
            Whether SIMS bills these outlets at all. Changes apply from the next nightly check; documents already
            raised are not changed.
          </DialogDescription>
        </DialogHeader>

        {error ? <p className="text-destructive text-sm">{error}</p> : null}
        {!data && !error ? <p className="text-muted-foreground text-sm">Loading…</p> : null}

        {data ? (
          <div className="flex flex-col gap-4">
            <label className="flex items-start gap-3 rounded-md border px-3 py-2.5">
              <Checkbox
                checked={data.groupInvoiceEnabled}
                disabled={!canManage || busy !== null}
                onCheckedChange={(checked) => void save("group", { groupInvoiceEnabled: checked === true })}
                className="mt-0.5"
              />
              <span className="flex flex-col">
                <span className="text-sm font-medium">Grouped invoice</span>
                <span className="text-muted-foreground text-xs">
                  Outlets of this franchise that expire on the same day go on one proforma instead of one each.
                </span>
              </span>
            </label>

            <div className="flex flex-col divide-y rounded-md border">
              {data.outlets.map((outlet) => (
                <OutletSwitchesRow
                  key={outlet.outletId}
                  outlet={outlet}
                  canManage={canManage}
                  busy={busy === outlet.outletId}
                  disabled={busy !== null}
                  onSave={(body) => save(outlet.outletId, { outletId: outlet.outletId, ...body })}
                />
              ))}
            </div>

            <div>
              <div className="text-muted-foreground mb-1.5 text-xs tracking-[0.05em] uppercase">Recent changes</div>
              {data.history.length === 0 ? (
                <p className="text-muted-foreground text-xs">No switch has been changed yet.</p>
              ) : (
                <ul className="grid gap-1 text-xs">
                  {data.history.map((entry) => (
                    <li key={entry.id} className="flex flex-wrap gap-x-2">
                      <span className="text-muted-foreground tabular-nums">{shortDateTime(entry.createdAt)}</span>
                      <span>{entry.outletId ? `OID ${entry.outletId}: ` : "Franchise: "}{entry.summary}</span>
                      <span className="text-muted-foreground">by {entry.actorName ?? "system"}</span>
                    </li>
                  ))}
                </ul>
              )}
            </div>
          </div>
        ) : null}
      </DialogContent>
    </Dialog>
  )
}

function OutletSwitchesRow({
  outlet,
  canManage,
  busy,
  disabled,
  onSave,
}: {
  outlet: SwitchOutlet
  canManage: boolean
  busy: boolean
  disabled: boolean
  onSave: (body: Record<string, unknown>) => Promise<boolean>
}) {
  const [holdReason, setHoldReason] = React.useState(outlet.holdReason ?? "")
  const [resellerName, setResellerName] = React.useState(outlet.resellerName ?? "")
  const [holding, setHolding] = React.useState(outlet.billingHold)
  const [reseller, setReseller] = React.useState(outlet.billedBy === "reseller")

  React.useEffect(() => {
    setHoldReason(outlet.holdReason ?? "")
    setResellerName(outlet.resellerName ?? "")
    setHolding(outlet.billingHold)
    setReseller(outlet.billedBy === "reseller")
  }, [outlet])

  const posClosed = outlet.posReportsClosed
  const setByStaff = outlet.activitySetBy === "staff"
  // A pin only matters while the POS sync could still change the outlet.
  const pinLabel = setByStaff
    ? null
    : outlet.isActive && posClosed
      ? "Keep it on"
      : !outlet.isActive && outlet.activitySetBy === "pos"
        ? "Keep it off"
        : null
  const locked = !canManage || disabled
  const holdDirty = holding !== outlet.billingHold || (holding && holdReason.trim() !== (outlet.holdReason ?? ""))
  const resellerDirty = reseller !== (outlet.billedBy === "reseller") || (reseller && resellerName.trim() !== (outlet.resellerName ?? ""))

  return (
    <div className="flex flex-col gap-2 px-3 py-2.5 text-[0.8125rem]">
      <div className="flex flex-wrap items-baseline justify-between gap-2">
        <span className="font-medium">{outlet.outletName ?? `Outlet ${outlet.outletId}`}</span>
        <span className="text-muted-foreground text-xs">
          OID {outlet.outletId} · expires {outlet.validUntilDate ? longDate(outlet.validUntilDate) : "— (no date)"} · POS
          status {outlet.posStatus ?? "—"}
        </span>
      </div>

      <div className="flex flex-col gap-1">
        <label className="flex items-start gap-2.5">
          <Checkbox
            checked={outlet.isActive}
            disabled={locked}
            onCheckedChange={(checked) => void onSave({ isActive: checked === true })}
            className="mt-0.5"
          />
          <span className="flex flex-col">
            <span>Active for renewals</span>
            <span className="text-muted-foreground text-xs">
              {setByStaff
                ? outlet.isActive
                  ? "Switched on by staff. The POS sync never changes it."
                  : "Switched off by staff. The POS sync never changes it."
                : outlet.isActive
                  ? posClosed
                    ? "POS reports a status listed as closed in Settings; the next sync switches it off unless you keep it on."
                    : "Off takes the outlet out of the renewal module. Once set here, the POS sync never changes it."
                  : outlet.activitySetBy === "pos"
                    ? "Switched off by the POS sync because POS reports a status listed as closed. It comes back on when POS stops reporting it."
                    : "Switched off. The POS sync leaves it off."}
            </span>
          </span>
        </label>
        {canManage && pinLabel ? (
          <Button
            size="sm"
            variant="outline"
            className="ml-7 h-7 self-start px-2 text-xs"
            disabled={disabled}
            onClick={() => void onSave({ isActive: outlet.isActive })}
          >
            {pinLabel}
          </Button>
        ) : null}
      </div>

      <div className="flex flex-wrap items-center gap-2.5">
        <label className="flex items-center gap-2.5">
          <Checkbox checked={holding} disabled={locked} onCheckedChange={(checked) => setHolding(checked === true)} />
          <span>Billing hold</span>
        </label>
        {holding ? (
          <Input
            value={holdReason}
            onChange={(event) => setHoldReason(event.target.value)}
            placeholder="Why it is on hold"
            className="h-7 min-w-[14rem] flex-1 text-xs"
            disabled={locked}
            maxLength={500}
          />
        ) : null}
        {canManage && holdDirty ? (
          <Button
            size="sm"
            variant="outline"
            className="h-7 px-2 text-xs"
            disabled={disabled || (holding && !holdReason.trim())}
            onClick={() => void onSave({ billingHold: holding, holdReason: holding ? holdReason : null })}
          >
            {busy ? "Saving…" : "Save hold"}
          </Button>
        ) : null}
      </div>

      <div className="flex flex-wrap items-center gap-2.5">
        <label className="flex items-center gap-2.5">
          <Checkbox checked={reseller} disabled={locked} onCheckedChange={(checked) => setReseller(checked === true)} />
          <span>Billed by a reseller</span>
        </label>
        {reseller ? (
          <Input
            value={resellerName}
            onChange={(event) => setResellerName(event.target.value)}
            placeholder="Reseller name"
            className="h-7 min-w-[14rem] flex-1 text-xs"
            disabled={locked}
            maxLength={255}
          />
        ) : null}
        {canManage && resellerDirty ? (
          <Button
            size="sm"
            variant="outline"
            className="h-7 px-2 text-xs"
            disabled={disabled || (reseller && !resellerName.trim())}
            onClick={() => void onSave({ billedBy: reseller ? "reseller" : "slurp", resellerName: reseller ? resellerName : null })}
          >
            {busy ? "Saving…" : "Save billing"}
          </Button>
        ) : null}
      </div>
    </div>
  )
}
