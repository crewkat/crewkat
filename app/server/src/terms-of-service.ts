// Terms of Service version — shared by the server (signup stamping,
// acceptance action, session payload) and the client (the subtle
// "terms updated" notice for existing users). Mirrors the Marketplace
// terms versioning in marketplace-terms.ts.
//
// Version history:
//   1.0 — the original terms (effective September 26, 2026), from before
//         acceptance was versioned; no account has it stored.
//   1.1 — December 16, 2026: Marketplace liability paragraph, Payments
//         through Crewkat, Electronic signatures, app-store billing,
//         and the Office / founding-offers paragraphs.
// Accounts created before 1.1 have terms_version NULL and are asked to
// accept once, in-app; new signups are stamped with the current version
// at creation (they accept the current terms at signup).
export const TERMS_OF_SERVICE_VERSION = "1.1";
export const TERMS_OF_SERVICE_EFFECTIVE_DATE = "December 16, 2026";
