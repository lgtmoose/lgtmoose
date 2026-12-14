---
id: generic
title: Generic
description: Rules for any language and any repo. Always on.
rules:
  - id: wrong-logic
    category: correctness
    severity: blocking
    rule: Wrong logic, such as an inverted or incomplete condition, an off-by-one error, the wrong operator or the wrong variable.
    example: |
      if (items.length > 0) return "empty";
  - id: unhandled-case
    category: correctness
    severity: blocking
    rule: A case the code clearly receives is not handled, such as an empty list, a missing key, null or undefined, zero or a negative number.
    example: |
      const first = users[0].name; // users can be empty
  - id: async-mistake
    category: correctness
    severity: blocking
    rule: A promise that is not awaited, work that runs in the wrong order, or shared state changed by concurrent calls.
    example: |
      save(record); // returns a promise; the next line reads the saved record
  - id: check-then-act
    category: correctness
    severity: should_fix
    rule: A check and the act that relies on it, with an await between them, where acting on a record deleted or changed meanwhile does harm, such as moving money, creating a record in another system or granting access. Or a write where order matters (a rotated secret, a superseded version, a balance) that lets an older, slower call overwrite a newer value. Ordinary edits where the last write wins, and a lookup that only returns not found before an update, are fine.
    example: |
      const invite = await invites.find(code);
      await mailer.sendWelcome(invite.email);
      await members.add(invite.orgId, userId); // the invite can be revoked during the send
  - id: stale-target
    category: correctness
    severity: should_fix
    rule: Follow-up work on an earlier action, such as a reversal, refund, cancellation or cleanup, sent to the account, provider or setting configured now instead of the one the original record names.
    example: |
      await providers[settings.provider].refund(charge.externalId); // charge.provider took the payment
  - id: broken-callers
    category: correctness
    severity: blocking
    rule: A changed signature, return type or behaviour that existing callers still rely on. Read the callers to check.
    example: |
      // parse() now returns undefined on bad input, but callers still call .value on it
  - id: resource-leak
    category: correctness
    severity: should_fix
    rule: A file, connection, timer or listener that is opened and never closed.
    example: |
      const handle = await open(path); // no close on any path
  - id: data-loss
    category: correctness
    severity: blocking
    rule: A write that overwrites, truncates or deletes more than intended.
    example: |
      await db.delete(orders); // no where clause
  - id: swallowed-error
    category: error_handling
    severity: should_fix
    rule: An error that is caught and ignored, or logged and then treated as success.
    example: |
      try { await charge(); } catch {} return { ok: true };
  - id: unhandled-failure
    category: error_handling
    severity: should_fix
    rule: A call that can fail (network, file system, parsing, external processes) with no handling where a failure is likely.
    example: |
      const config = JSON.parse(await readFile(path, "utf8")); // user-edited file
  - id: lossy-error-message
    category: error_handling
    severity: should_fix
    rule: An error message that drops the cause, or that leaks secrets or internal details to users.
    example: |
      res.status(500).send(error.stack);
  - id: cleanup-on-error
    category: error_handling
    severity: should_fix
    rule: Cleanup that does not run on the error path.
    example: |
      const dir = await mkdtemp(prefix); await work(dir); await rm(dir); // no finally
  - id: unsafe-retry
    category: error_handling
    severity: should_fix
    rule: Retries with no limit, or retries of an operation that is not safe to repeat, such as sending a message or a notification. A retry that can move money twice or create a second record in another system is lost-response.
    example: |
      while (!(await sendReceiptEmail(order))) {}
  - id: lost-response
    category: error_handling
    severity: should_fix
    rule: A call that moves money (a charge, refund or transfer) or creates a record in another system, which a retry repeats after its response was lost or after the save that follows it failed, with no idempotency key and no record of the first attempt.
    example: |
      const { orderId } = await supplier.createOrder(items); // no idempotency key
      await db.purchases.update(id, { supplierOrderId: orderId }); // if this throws, the retried job orders again
  - id: unchecked-vendor-call
    category: correctness
    severity: nit
    rule: A new or changed call to a third-party API, such as a payment provider or a partner's REST API, when the repository has nothing for that API to check it against (no docs, spec, SDK types or fixtures). The finding lists what the call assumes, such as the endpoint, method, field names, formats and units, auth and how the vendor's errors come back, and asks the author to confirm them against the vendor's docs or add a fixture. A call through an SDK package the repository depends on (listed in package.json or another manifest) counts as having SDK types; the rule targets raw HTTP calls and untyped calls. One finding per API, not per call. Calls to the repository's own services and packages are not third-party.
    example: |
      await fetch(`${carrierUrl}/v2/shipments`, { method: "POST", body: JSON.stringify({ weight: grams }) }); // nothing in the repo shows the carrier's API
  - id: injection
    category: security
    severity: blocking
    rule: User input built into SQL, shell commands, file paths, HTML, regular expressions or templates without escaping or parameters.
    example: |
      db.query(`SELECT * FROM users WHERE id = ${req.params.id}`);
  - id: unvalidated-input
    category: security
    severity: should_fix
    rule: Untrusted input (request bodies, headers, webhook payloads, file contents) that is not validated before use.
    example: |
      const amount = req.body.amount; // used as a number, never checked
  - id: unsafe-eval
    category: security
    severity: blocking
    rule: Unsafe deserialization, or eval and similar functions on input.
    example: |
      const fn = new Function(req.query.code);
  - id: path-traversal
    category: security
    severity: blocking
    rule: User input that can reach files outside the intended folder.
    example: |
      res.sendFile(join(uploads, req.params.name)); // name can be ../../etc/passwd
  - id: weak-crypto
    category: security
    severity: blocking
    rule: Home-made crypto, hard-coded keys or IVs, or a non-constant-time comparison of secrets.
    example: |
      if (req.headers["x-signature"] === expected) { … }
  - id: tls-disabled
    category: security
    severity: blocking
    rule: TLS or certificate checks turned off.
    example: |
      new https.Agent({ rejectUnauthorized: false });
  - id: missing-check
    category: authz
    severity: blocking
    rule: A new route, handler or action with no authentication or permission check, where similar code has one.
    example: |
      router.delete("/users/:id", deleteUser); // other routes use requireAdmin
  - id: wrong-subject
    category: authz
    severity: blocking
    rule: A check against the wrong user, role or tenant, or a check the caller can skip.
    example: |
      if (req.query.admin === "true") return next();
  - id: cross-user-access
    category: authz
    severity: blocking
    rule: Data from one user or tenant that another can read or change.
    example: |
      return db.invoices.find({ id: req.params.id }); // no owner filter
  - id: committed-secret
    category: secrets
    severity: blocking
    rule: Credentials, tokens, keys or passwords committed in code, config or test fixtures.
    example: |
      const STRIPE_KEY = "sk_live_…";
  - id: leaked-secret
    category: secrets
    severity: blocking
    rule: A secret, such as a credential, password, API key or token, written to logs, error messages, URLs or responses, including inside a logged request body.
    example: |
      log.info("connecting", { url, password });
  - id: missing-test
    category: tests
    severity: should_fix
    rule: New behaviour or a bug fix with no test, in a repo that has tests for similar code.
    example: |
      // adds a refund path to payments.ts; payments.test.ts covers only charges
  - id: test-cannot-fail
    category: tests
    severity: should_fix
    rule: A test that cannot fail, such as one with no assertions, one that asserts on the mock itself, one that is skipped, or one whose assertion runs only in a callback the test doesn't wait for.
    example: |
      it("refunds", async () => { await refund(order); });
  - id: test-matches-bug
    category: tests
    severity: should_fix
    rule: A test changed to match a bug instead of the intended behaviour.
    example: |
      expect(total([1, 2])).toBe(4); // was 3
  # NIC-1218: how a test is written is a nit unless the test could pass on broken code.
  - id: test-style
    category: tests
    severity: nit
    rule: How a test is written, when it would still fail if the code under test were wrong, such as its structure or names, assertion style, waits, non-null assertions, setup and teardown, or a request to cover more cases of behaviour it already tests.
    example: |
      it("creates, lists and deletes notes", async () => { … }); // could be three it blocks
  - id: flaky-test
    category: tests
    severity: should_fix
    rule: A test that depends on the clock, the network, random values or run order without controlling them.
    example: |
      expect(token.expiresAt).toBe(Date.now() + 3600_000);
  - id: unused-new-code
    category: wiring
    severity: should_fix
    rule: A new module, function or component that nothing imports or calls, when the PR means to use it.
    example: |
      // adds validateOrder() but the handler still calls the old check
  - id: missing-export
    category: wiring
    severity: should_fix
    rule: A new export left out of the package's index or public entry point.
    example: |
      // packages/core/src/money.ts exports formatCents; index.ts doesn't re-export it
  - id: unregistered-handler
    category: wiring
    severity: should_fix
    rule: A new route, command, job or handler that is never registered.
    example: |
      // adds jobs/cleanup.ts; the scheduler's job list is unchanged
  - id: undeclared-setting
    category: wiring
    severity: should_fix
    rule: A new environment variable or setting that is read but not added to the config schemas, examples, deployment files or docs that list the others.
    example: |
      const limit = Number(process.env.EXPORT_LIMIT); // not in .env.example or the schema
  - id: stale-reference
    category: wiring
    severity: blocking
    rule: A renamed or removed export, setting or environment variable that is still used somewhere else.
    example: |
      // renames getUser to fetchUser; admin/page.tsx still imports getUser
  - id: missing-dependency
    category: wiring
    severity: should_fix
    rule: A new dependency that is used but not added to the package manifest, or added to the wrong package.
    example: |
      import { z } from "zod"; // zod is only in the root package.json
---

Report a finding only when the diff breaks one of these rules, or a rule in another rule pack or in the repo's convention files.

Report a security problem under `authz` or `secrets` instead of `security` when one of them fits better.

For code that moves money or creates a record in another system, check the idempotency key it sends and whether a retry reuses it, what happens when the call succeeds but its response is lost, and what happens when the save after a successful call fails. For code that awaits between reading a record and moving money, creating a record in another system or granting access based on it, check what happens when the record is deleted or changed in between. Report these only when a retry, a second request or a concurrent job can reach the code.

For the wiring rules, read the files around the change to check that new code is connected to the rest of the system.

A tests finding is should_fix or blocking only when the test could pass while the code under test is wrong, and the finding says how: what wrong behaviour would still pass. Everything else about how a test is written is test-style, a nit at most. A missing test for new behaviour is missing-test.

An exception thrown in a test fails it. A non-null assertion, a cast or an index that throws when a value is missing fails the test as surely as an expect does, so it is not a reason to report the test.

A suggested fix must never weaken what the test checks. Don't suggest a looser assertion, a fixed delay in place of a controlled clock or a wait for a condition, or dropping a case.
