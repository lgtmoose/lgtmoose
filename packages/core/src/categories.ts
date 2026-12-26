/**
 * The protected rule categories, on their own with no imports, so code built for the browser (the
 * dashboard bundles `agent-markdown.ts`) can use them without pulling in `node:crypto`.
 */

/**
 * Categories where a wrongly dropped finding is expensive. They're only dropped on an exact
 * fingerprint match, never a fuzzy one.
 */
export const PROTECTED_CATEGORIES: readonly string[] = [
  "authz",
  "tenant_scoping",
  "money",
  "secrets",
];

export function isProtectedCategory(category: string): boolean {
  return PROTECTED_CATEGORIES.includes(category);
}

/**
 * Categories about money or security (NIC-1766): the protected ones, and security. An open
 * finding of ours in one, at should-fix or above, is named as what holds approval.
 */
export const MONEY_OR_SECURITY_CATEGORIES: readonly string[] = [
  ...PROTECTED_CATEGORIES,
  "security",
];

export function isMoneyOrSecurity(category: string): boolean {
  return MONEY_OR_SECURITY_CATEGORIES.includes(category);
}

/** What a rule category's id looks like. */
export const CATEGORY_ID = /^[a-z][a-z0-9_]*$/;

/**
 * A rule category as a model wrote it, read as the id it plainly means (NIC-2555):
 * "Tenant-Scoping" and "tenantScoping" are tenant_scoping. An id that's valid already stays
 * exactly as it is, so findings stored before still match. What has no id in it, such as "--",
 * comes back as something `CATEGORY_ID` refuses.
 */
export function readCategoryId(written: string): string {
  if (CATEGORY_ID.test(written)) return written;
  return written
    .replace(/([a-z0-9])(?=[A-Z][a-z])/g, "$1_")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "_")
    .replace(/^_|_$/g, "");
}
