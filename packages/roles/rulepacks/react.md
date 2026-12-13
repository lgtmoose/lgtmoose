---
id: react
title: React
description: Rules for React components and hooks.
rules:
  - id: hook-rules
    category: correctness
    severity: blocking
    rule: A hook called conditionally, in a loop or after an early return, so hooks run in a different order between renders.
    example: |
      if (!user) return null;
      const [open, setOpen] = useState(false);
  - id: stale-hook-dependencies
    category: correctness
    severity: should_fix
    rule: A useEffect, useMemo or useCallback that reads a value missing from its dependency list, so it uses a stale value.
    example: |
      useEffect(() => { load(orgId); }, []);
  - id: effect-cleanup
    category: correctness
    severity: should_fix
    rule: An effect that subscribes, starts a timer or fetches without cleanup, so it leaks or sets state after unmount.
    example: |
      useEffect(() => { const id = setInterval(poll, 1000); }, []);
  - id: stale-async-result
    category: correctness
    severity: should_fix
    rule: Async work that uses what is current when it finishes instead of what it started with, such as a result written into the cache of an account or item the user has since left, an action on the item shown now instead of the one submitted, or a ref or idempotency key cleared by an older attempt. An effect whose fetch isn't cancelled or ignored when its dependencies change is effect-cleanup.
    example: |
      const saved = await api.saveDraft(draft);
      cache.set(openDraftId.current, saved); // the user may have opened another draft
  - id: unstable-key
    category: correctness
    severity: should_fix
    rule: A list rendered with array indexes or random values as keys when items can be reordered, added or removed.
    example: |
      {rows.map((row, i) => <Row key={i} row={row} />)}
  - id: state-mutation
    category: correctness
    severity: blocking
    rule: State or props changed in place instead of replaced, so React doesn't re-render.
    example: |
      items.push(item); setItems(items);
  - id: dangerous-html
    category: security
    severity: blocking
    rule: dangerouslySetInnerHTML with content that isn't sanitised.
    example: |
      <div dangerouslySetInnerHTML={{ __html: post.body }} />
  - id: derived-state
    category: correctness
    severity: nit
    rule: State copied from props or other state and kept in sync with an effect, where computing it during render would do.
    example: |
      useEffect(() => setFullName(`${first} ${last}`), [first, last]);
  - id: client-secret
    category: secrets
    severity: blocking
    rule: A secret or server-only key read in code that is bundled for the browser, such as through a public environment variable.
    example: |
      const key = process.env.NEXT_PUBLIC_STRIPE_SECRET_KEY;
---

For async work in components and hooks, check what happens when the user switches account or item, or starts another attempt, before the first one finishes. The work should use the ids it started with, and drop or key its results by them.

In tests, act() runs a synchronous callback and applies its updates before it returns, so act(() => { … }) with a synchronous callback needs no await and gives no warning, in React 18 and 19. Only act with an async callback must be awaited.
