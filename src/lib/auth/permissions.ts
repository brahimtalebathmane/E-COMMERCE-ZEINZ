/** Granular admin panel permission keys stored on staff profiles. */
export const PERMISSIONS = {
  view_orders: "view_orders",
  confirm_orders: "confirm_orders",
  cancel_orders: "cancel_orders",
  manage_products: "manage_products",
  view_analytics: "view_analytics",
  view_meta_monitoring: "view_meta_monitoring",
  marketing_messages: "marketing_messages",
  /** Inventory (local-operations market only — see hasLocalOperations). */
  manage_inventory: "manage_inventory",
  /** Treasury read access (local-operations market only). */
  view_treasury: "view_treasury",
  /** Treasury writes: expenses, transfers, collections (local-operations market only). */
  manage_treasury: "manage_treasury",
  /** WhatsApp inbox of the official number: read conversations, hand a chat back to the bot or stop it. */
  view_whatsapp_conversations: "view_whatsapp_conversations",
  /** 122: reply to customers from the inbox (text, voice, photos, videos, templates). */
  reply_whatsapp_conversations: "reply_whatsapp_conversations",
  /** WhatsApp bot configuration: rules, bot products, settings, test chat. */
  manage_whatsapp_bot: "manage_whatsapp_bot",
} as const;

export type PermissionKey = (typeof PERMISSIONS)[keyof typeof PERMISSIONS];

export const ALL_PERMISSIONS: PermissionKey[] = Object.values(PERMISSIONS);

export type PanelRole = "owner" | "staff";

export type AdminProfile = {
  role: PanelRole;
  permissions: PermissionKey[];
  isActive: boolean;
  displayName: string | null;
  email: string | null;
};

export type AdminAccess = AdminProfile & {
  isOwner: boolean;
  userId: string;
};

export const ROUTE_PERMISSIONS: Record<string, PermissionKey | PermissionKey[] | "owner"> = {
  "/admin/staff": "owner",
  "/admin/countries": "owner",
  "/admin/audit": "owner",
  "/admin/products": PERMISSIONS.manage_products,
  "/admin/orders": PERMISSIONS.view_orders,
  // Strategy 2026-12-28: the team task list, same data and permission as «تقرير اليوم».
  "/admin/tasks": PERMISSIONS.view_orders,
  // 153b: «المؤجلات» (actions need confirm_orders, checked in the actions).
  "/admin/postponed": PERMISSIONS.view_orders,
  "/admin/analytics": PERMISSIONS.view_analytics,
  // 2026-12-31: Meta ads analysis engine (recommendations; approving a status change also needs manage_products).
  "/admin/ads-engine": PERMISSIONS.view_analytics,
  "/admin/meta": PERMISSIONS.view_meta_monitoring,
  // 149: order staff see the page for «ضغط اطلب ولم يكمل» only (campaign actions still need marketing_messages).
  "/admin/marketing": [PERMISSIONS.marketing_messages, PERMISSIONS.confirm_orders, PERMISSIONS.cancel_orders],
  // First match wins: the stocktake pages are the owner's (116).
  "/admin/inventory/opening": "owner",
  "/admin/inventory/count-sheet": "owner",
  "/admin/inventory": PERMISSIONS.manage_inventory,
  "/admin/treasury": [PERMISSIONS.view_treasury, PERMISSIONS.manage_treasury],
  // First match wins: more specific /admin/whatsapp/* routes must be listed
  // above the general one.
  "/admin/whatsapp/bot": PERMISSIONS.manage_whatsapp_bot,
  "/admin/whatsapp/automation": PERMISSIONS.manage_whatsapp_bot,
  "/admin/whatsapp/agents": [PERMISSIONS.manage_whatsapp_bot, PERMISSIONS.manage_treasury],
  "/admin/whatsapp/report": PERMISSIONS.view_orders,
  "/admin/whatsapp/orders": [PERMISSIONS.confirm_orders, PERMISSIONS.cancel_orders],
  // 141: everyone who wrote to us; same permission as campaigns.
  "/admin/whatsapp/contacts": PERMISSIONS.marketing_messages,
  "/admin/whatsapp": PERMISSIONS.view_whatsapp_conversations,
};

export function parsePermissions(raw: unknown): PermissionKey[] {
  if (!Array.isArray(raw)) return [];
  return raw.filter((p): p is PermissionKey =>
    typeof p === "string" && ALL_PERMISSIONS.includes(p as PermissionKey),
  );
}

export function isOwnerRole(role: string | null | undefined): boolean {
  return role === "owner";
}

export function hasPermission(access: Pick<AdminAccess, "isOwner" | "permissions">, key: PermissionKey): boolean {
  if (access.isOwner) return true;
  return access.permissions.includes(key);
}

export function hasAnyPermission(
  access: Pick<AdminAccess, "isOwner" | "permissions">,
  keys: PermissionKey[],
): boolean {
  if (access.isOwner) return true;
  return keys.some((k) => access.permissions.includes(k));
}

export function canAccessRoute(
  access: Pick<AdminAccess, "isOwner" | "permissions">,
  pathname: string,
): boolean {
  if (access.isOwner) return true;

  for (const [route, requirement] of Object.entries(ROUTE_PERMISSIONS)) {
    if (pathname === route || pathname.startsWith(`${route}/`)) {
      if (requirement === "owner") return false;
      if (Array.isArray(requirement)) return hasAnyPermission(access, requirement);
      return hasPermission(access, requirement);
    }
  }

  // Dashboard home is always reachable for authenticated panel users.
  if (pathname === "/admin" || pathname === "/admin/") return true;
  return true;
}

/** Status transitions that require confirm vs cancel authority. */
export function permissionForOrderStatus(status: string): PermissionKey | null {
  if (status === "confirmed" || status === "shipped") return PERMISSIONS.confirm_orders;
  if (
    status === "cancelled" ||
    status === "internal_return" ||
    status === "requires_human_intervention"
  ) {
    return PERMISSIONS.cancel_orders;
  }
  return PERMISSIONS.confirm_orders;
}

export function canChangeOrderStatus(
  access: Pick<AdminAccess, "isOwner" | "permissions">,
  nextStatus: string,
): boolean {
  if (!hasPermission(access, PERMISSIONS.view_orders)) return false;
  const required = permissionForOrderStatus(nextStatus);
  return required ? hasPermission(access, required) : false;
}

/**
 * Whether a staff member can edit order-detail fields that aren't a status
 * transition (e.g. delivery cost) — anyone who can confirm or cancel orders at
 * all, same gate the order detail modal already uses for its status editor.
 */
export function canEditOrderDetails(access: Pick<AdminAccess, "isOwner" | "permissions">): boolean {
  return (
    hasPermission(access, PERMISSIONS.view_orders) &&
    hasAnyPermission(access, [PERMISSIONS.confirm_orders, PERMISSIONS.cancel_orders])
  );
}

/** 124: «تعديل الطلب» — the owner, or staff with view_orders AND confirm_orders (as order_admin_edit checks). */
export function canEditWholeOrder(access: Pick<AdminAccess, "isOwner" | "permissions">): boolean {
  if (access.isOwner) return true;
  return access.permissions.includes(PERMISSIONS.view_orders) && access.permissions.includes(PERMISSIONS.confirm_orders);
}

export type PermissionMeta = {
  key: PermissionKey;
  labelAr: string;
  shortAr: string;
  descriptionAr: string;
};

export const PERMISSION_CATALOG: PermissionMeta[] = [
  {
    key: PERMISSIONS.view_orders,
    labelAr: "عرض الطلبات",
    shortAr: "الطلبات",
    descriptionAr: "الوصول إلى لوحة الطلبات ومتابعة حالتها.",
  },
  {
    key: PERMISSIONS.confirm_orders,
    labelAr: "تأكيد الطلبات",
    shortAr: "تأكيد",
    descriptionAr: "تغيير حالة الطلب إلى «مؤكد» أو «تم التسليم» مع تسجيل التحصيل في الخزينة.",
  },
  {
    key: PERMISSIONS.cancel_orders,
    labelAr: "إلغاء الطلبات",
    shortAr: "إلغاء",
    descriptionAr: "إلغاء الطلبات، الإرجاع الداخلي، أو حذفها.",
  },
  {
    key: PERMISSIONS.manage_products,
    labelAr: "إدارة المنتجات",
    shortAr: "المنتجات",
    descriptionAr: "عرض وإضافة وتعديل وأرشفة المنتجات.",
  },
  {
    key: PERMISSIONS.view_analytics,
    labelAr: "عرض الأرباح",
    shortAr: "الأرباح",
    descriptionAr: "الوصول إلى تحليلات الربح ومصاريف الإعلانات.",
  },
  {
    key: PERMISSIONS.view_meta_monitoring,
    labelAr: "مراقبة Meta",
    shortAr: "Meta",
    descriptionAr: "متابعة أحداث Meta Pixel/CAPI والأعطال.",
  },
  {
    key: PERMISSIONS.marketing_messages,
    labelAr: "الرسائل التسويقية",
    shortAr: "التسويق",
    descriptionAr: "إرسال حملات واتساب تسويقية للعملاء السابقين.",
  },
  {
    key: PERMISSIONS.manage_inventory,
    labelAr: "إدارة المخزون",
    shortAr: "المخزون",
    descriptionAr: "عرض المخزون وتسجيل المشتريات (موريتانيا فقط). الجرد وتعديل الكميات للمالك فقط.",
  },
  {
    key: PERMISSIONS.view_treasury,
    labelAr: "عرض الخزينة",
    shortAr: "الخزينة",
    descriptionAr: "عرض الحسابات والأرصدة والحركات المالية (موريتانيا فقط).",
  },
  {
    key: PERMISSIONS.manage_treasury,
    labelAr: "إدارة الخزينة",
    shortAr: "تسجيل مالي",
    descriptionAr: "تسجيل المصاريف والتحويلات والتحصيلات (موريتانيا فقط). تعديل الحركات والحسابات والجرد للمالك فقط.",
  },
  {
    key: PERMISSIONS.view_whatsapp_conversations,
    labelAr: "عرض محادثات واتساب",
    shortAr: "المحادثات",
    descriptionAr: "قراءة محادثات رقم واتساب الرسمي، وإرجاع المحادثة للبوت أو إيقافه.",
  },
  {
    key: PERMISSIONS.reply_whatsapp_conversations,
    labelAr: "الرد على محادثات واتساب",
    shortAr: "الرد",
    descriptionAr: "إرسال رسائل نصية وصوتية وصور وفيديو وقوالب للعملاء من داخل البرنامج، من رقم زينة الرسمي.",
  },
  {
    key: PERMISSIONS.manage_whatsapp_bot,
    labelAr: "إدارة بوت واتساب",
    shortAr: "البوت",
    descriptionAr: "تعديل قواعد البوت ومنتجاته وإعداداته وتجربته.",
  },
];
