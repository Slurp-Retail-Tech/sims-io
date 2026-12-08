/**
 * Shaping a `PublicInvoice` into the fields `RenewalDocumentCard` renders.
 *
 * The wording, figures and order come from `src/lib/renewal/document-content`,
 * the same module the printed PDF reads, so the page and the paper copy say
 * the same thing. This file only maps the public view onto it.
 */

import {
  docTypeTitle,
  documentLabel,
  buildBillTo as contentBillTo,
  buildDocLines as contentDocLines,
  buildDocMeta,
  buildDocTitle as contentDocTitle,
  buildShipTo as contentShipTo,
  bankRemarkLines,
} from "@/lib/renewal/document-content"
import type {
  DocMetaRow,
  DocumentKind,
  DocumentLineRow,
  DocumentSource,
} from "@/lib/renewal/document-content"

import type { PublicInvoice } from "./types"

export function documentSourceFor(view: PublicInvoice, kind: DocumentKind = "proforma"): DocumentSource {
  return {
    kind,
    invoiceNumber: view.invoiceNumber,
    issuedAs: view.issuedAs,
    poNumber: view.poNumber,
    taxInvoiceNumber: view.taxInvoiceNumber,
    issueDate: view.issueDate,
    dueDate: view.dueDate,
    paidAt: view.payment.paidAt,
    paidVia: view.paidVia,
    paymentReference: view.paymentReference,
    companyName: view.companyName,
    franchiseName: view.franchiseName,
    billTo: view.billTo,
    franchiseId: view.franchiseId,
    paymentEmail: view.paymentEmail,
    paymentTerm: view.paymentTerm,
    salesAgent: view.salesAgent,
    bankTransferRemarks: view.bankTransferRemarks,
    isGrouped: view.isGrouped,
    outletCount: view.outletCount,
    term: view.term,
    periodEnd: view.periodEnd,
    currencyCode: view.currencyCode,
    lines: view.lines,
    totals: {
      subtotalMinor: view.totals.subtotalMinor,
      taxRatePercent: view.taxRatePercent,
      taxMinor: view.totals.taxMinor,
      totalMinor: view.totals.totalMinor,
    },
  }
}

export function buildBillTo(view: PublicInvoice): { name: string; lines: string[] } {
  return contentBillTo(documentSourceFor(view))
}

export function buildShipTo(view: PublicInvoice): { name: string; lines: string[] } {
  return contentShipTo(documentSourceFor(view))
}

export function buildDocTitle(view: PublicInvoice, suffix?: string): string {
  return contentDocTitle(documentSourceFor(view), suffix)
}

export function buildDocLines(view: PublicInvoice): DocumentLineRow[] {
  return contentDocLines(documentSourceFor(view))
}

/** Whether the document carries a Disc column: only when something came off the price. */
export function buildDiscountVisible(view: PublicInvoice): boolean {
  return view.lines.some((line) => line.adjustmentMinor < 0)
}

/** The bank transfer remarks printed on the document; empty when none are set. */
export function buildRemarksLines(view: PublicInvoice): string[] {
  return bankRemarkLines(view.bankTransferRemarks)
}

export function buildProformaDocMeta(view: PublicInvoice): DocMetaRow[] {
  return buildDocMeta(documentSourceFor(view, "proforma"))
}

export function buildReceiptDocMeta(view: PublicInvoice): DocMetaRow[] {
  return buildDocMeta(documentSourceFor(view, "receipt"))
}

/** PROFORMA INVOICE or QUOTATION, as the document is titled. */
export function buildDocTypeTitle(view: PublicInvoice): string {
  return docTypeTitle(documentSourceFor(view, "proforma"))
}

/** `proforma` or `quotation`, for running text on the page. */
export function documentWord(view: PublicInvoice): string {
  return documentLabel(view.issuedAs)
}
