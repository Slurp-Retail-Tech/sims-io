import {
  AlertTriangle,
  BarChart3,
  BookOpen,
  Building2,
  Cable,
  CalendarCheck2,
  CalendarClock,
  CalendarRange,
  ClipboardCheck,
  ClipboardList,
  ContactRound,
  Download,
  FileUp,
  FolderKanban,
  Handshake,
  LayoutDashboard,
  ListTree,
  MapPinned,
  MessageSquare,
  MessageSquareText,
  Receipt,
  Settings2,
  Store,
  Tags,
  Ticket,
  UserPlus,
  Users,
} from "lucide-react"
import type { LucideIcon } from "lucide-react"

import { GENERAL_OVERVIEW_PATH } from "@/lib/page-access"

export type NavSubItem = {
  title: string
  url: string
  isActive?: boolean
}

/** A live count the sidebar fetches and shows beside an item. */
export type NavBadgeKey = "actionsRequiredBlocking"

export type NavItem = {
  title: string
  url: string
  icon: LucideIcon
  isActive?: boolean
  items?: NavSubItem[]
  /** Names the live count shown beside the item; the sidebar fills in `badge`. */
  badgeKey?: NavBadgeKey
  /** The count itself, filled in at render time. Hidden when zero or absent. */
  badge?: number
}

export type NavGroup = {
  label: string
  items: NavItem[]
}

export const merchantSuccessNav: NavItem[] = [
  {
    title: "Overview",
    url: "/merchant-success/overview",
    icon: LayoutDashboard,
  },
  {
    title: "Tickets",
    url: "/merchant-success/tickets",
    icon: Ticket,
  },
  {
    title: "ClickUp Tasks",
    url: "/merchant-success/clickup-tasks",
    icon: ClipboardCheck,
  },
  {
    title: "Ticket Categories",
    url: "/merchant-success/ticket-categories",
    icon: ListTree,
  },
  {
    title: "Audit Trail",
    url: "/merchant-success/audit-trail",
    icon: ClipboardList,
  },
  {
    title: "Analytics",
    url: "/merchant-success/analytics",
    icon: BarChart3,
    items: [
      {
        title: "Overview",
        url: "/merchant-success/analytics",
      },
      {
        title: "Tickets",
        url: "/merchant-success/analytics/tickets",
      },
      {
        title: "Issue",
        url: "/merchant-success/analytics/issue",
      },
      {
        title: "Merchant Frequency",
        url: "/merchant-success/analytics/merchant-frequency",
      },
      {
        title: "MS",
        url: "/merchant-success/analytics/ms",
      },
    ],
  },
  {
    title: "CSAT Insights",
    url: "/merchant-success/csat-insights",
    icon: MessageSquare,
  },
  {
    title: "SLA Breaches",
    url: "/merchant-success/sla-breaches",
    icon: AlertTriangle,
  },
  {
    title: "Onboarding Schedule",
    url: "/merchant-success/onboarding-schedule",
    icon: CalendarRange,
  },
]

export const salesNav: NavItem[] = [
  {
    title: "Overview",
    url: "/sales/overview",
    icon: LayoutDashboard,
  },
  {
    title: "Leads",
    url: "/sales/leads",
    icon: UserPlus,
  },
  {
    title: "Deals",
    url: "/sales/deals",
    icon: Handshake,
  },
  {
    title: "Analytics",
    url: "/sales/analytics",
    icon: BarChart3,
  },
  {
    title: "Sales Appointment",
    url: "/sales/appointments",
    icon: CalendarCheck2,
  },
]

export const renewalRetentionNav: NavItem[] = [
  {
    title: "Overview",
    url: "/renewal-retention/overview",
    icon: LayoutDashboard,
  },
  {
    title: "Analytics",
    url: "/renewal-retention/analytics",
    icon: BarChart3,
  },
  {
    title: "Renewal List",
    url: "/renewal-retention/renewal-due",
    icon: CalendarClock,
  },
  {
    title: "Plan Catalog",
    url: "/renewal-retention/plans",
    icon: Tags,
  },
  {
    title: "Invoices",
    url: "/renewal-retention/invoices",
    icon: Receipt,
  },
  {
    title: "Actions Required",
    url: "/renewal-retention/actions-required",
    icon: AlertTriangle,
    badgeKey: "actionsRequiredBlocking",
  },
  {
    title: "Message Templates",
    url: "/renewal-retention/templates",
    icon: MessageSquareText,
  },
  {
    title: "Billing Profiles",
    url: "/renewal-retention/billing-profiles",
    icon: Building2,
  },
  {
    title: "Import",
    url: "/renewal-retention/import",
    icon: FileUp,
  },
  {
    title: "Bukku Export",
    url: "/renewal-retention/exports",
    icon: Download,
  },
  {
    title: "Settings",
    url: "/renewal-retention/settings",
    icon: Settings2,
  },
]

export const generalNav: NavItem[] = [
  {
    title: "Overview",
    url: GENERAL_OVERVIEW_PATH,
    icon: LayoutDashboard,
  },
  {
    title: "Merchants",
    url: "/merchants",
    icon: Store,
  },
  {
    title: "Contacts",
    url: "/contacts",
    icon: ContactRound,
  },
  {
    title: "Merchant Coverage Map",
    url: "/maps",
    icon: MapPinned,
  },
  {
    title: "PLUS",
    url: "/plus",
    icon: Store,
  },
  {
    title: "Project Tracker",
    url: "/projects",
    icon: FolderKanban,
  },
  {
    title: "Knowledge Base",
    url: "/knowledge-base",
    icon: BookOpen,
  },
  {
    title: "Integrations",
    url: "/integrations",
    icon: Cable,
  },
  {
    title: "User Management",
    url: "/user-management",
    icon: Users,
  },
]

export const navData = {
  merchantSuccess: merchantSuccessNav,
  sales: salesNav,
  renewalRetention: renewalRetentionNav,
  general: generalNav,
}
