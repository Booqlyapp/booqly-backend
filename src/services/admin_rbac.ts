/**
 * Admin RBAC for Booqly admin panel.
 * Keeps mobile `User.role` as "admin"; granular access lives in `adminRole`.
 */

export type AdminRoleKey = "owner" | "support" | "finance" | "trust_safety";

export type AdminPermission =
  | "view_users"
  | "bookings"
  | "money"
  | "verification"
  | "moderation"
  | "suspend"
  | "roles";

export type ActivityType =
  | "Money"
  | "Account"
  | "Privacy"
  | "Content"
  | "Verification";

export const ADMIN_ROLE_KEYS: AdminRoleKey[] = [
  "owner",
  "support",
  "finance",
  "trust_safety",
];

export const ADMIN_ROLE_META: Record<
  AdminRoleKey,
  {
    label: string;
    sub: string;
    /** Order matches UI columns: users, bookings, money, verification, moderation, suspend */
    perms: [boolean, boolean, boolean, boolean, boolean, boolean];
    permissions: AdminPermission[];
  }
> = {
  owner: {
    label: "Owner",
    sub: "Everything, including roles and payouts",
    perms: [true, true, true, true, true, true],
    permissions: [
      "view_users",
      "bookings",
      "money",
      "verification",
      "moderation",
      "suspend",
      "roles",
    ],
  },
  support: {
    label: "Support",
    sub: "Users, bookings and tickets. No money moves",
    perms: [true, true, false, false, true, false],
    permissions: ["view_users", "bookings", "moderation"],
  },
  finance: {
    label: "Finance",
    sub: "Refunds, payments, payouts, subscriptions",
    perms: [true, true, true, false, false, false],
    permissions: ["view_users", "bookings", "money"],
  },
  trust_safety: {
    label: "Trust & Safety",
    sub: "Verification, moderation, suspensions",
    perms: [true, false, false, true, true, true],
    permissions: ["view_users", "verification", "moderation", "suspend"],
  },
};

export function normalizeAdminRole(
  value: string | null | undefined
): AdminRoleKey {
  const key = String(value || "")
    .trim()
    .toLowerCase()
    .replace(/[\s&]+/g, "_")
    .replace(/_+/g, "_");
  if (key === "trust_&_safety" || key === "trustsafety") return "trust_safety";
  if ((ADMIN_ROLE_KEYS as string[]).includes(key)) return key as AdminRoleKey;
  return "owner";
}

export function adminRoleLabel(role: string | null | undefined): string {
  return ADMIN_ROLE_META[normalizeAdminRole(role)].label;
}

export function formatAdminActorLabel(
  admin: {
    id?: string;
    name?: string | null;
    email?: string | null;
    adminRole?: string | null;
  },
  viewerId?: string | null
): string {
  const roleLabel = adminRoleLabel(admin.adminRole);
  if (viewerId && admin.id && viewerId === admin.id) {
    return `You (${roleLabel})`;
  }
  const name =
    (admin.name && String(admin.name).trim()) ||
    (admin.email && String(admin.email).trim()) ||
    "Admin";
  return `${name} (${roleLabel})`;
}

export function adminHasPermission(
  adminRole: string | null | undefined,
  permission: AdminPermission
): boolean {
  const role = normalizeAdminRole(adminRole);
  if (role === "owner") return true;
  return ADMIN_ROLE_META[role].permissions.includes(permission);
}
