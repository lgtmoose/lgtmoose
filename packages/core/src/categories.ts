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
