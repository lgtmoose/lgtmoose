/**
 * TEMPORARY (NIC-1231): NIC-1230's person-credential names and tags, as its contract gives them,
 * until that branch lands. Delete this file and its export in index.ts then, and use
 * `SECRET_NAMES.person` and `PERSON_CREDENTIAL_TAGS` from secrets.ts.
 */

/** `lgtmoose/person/<numeric GitHub user ID>`. */
export const PERSON_SECRET_PREFIX_STUB = "lgtmoose/person/";

export const PERSON_CREDENTIAL_TAGS_STUB = {
  app: "app",
  kind: "lgtmoose:kind",
  person: "lgtmoose:person",
  login: "lgtmoose:login",
  harness: "lgtmoose:harness",
  auth: "lgtmoose:auth",
} as const;

export const PERSON_CREDENTIAL_KIND_STUB = "person-credential";
