# Conventions

- ES modules, with `.js` in import paths.
- Handlers take `(db, req, res)` and end the response themselves.
- Money is integer cents.

## Reviews

- Missing permission or ownership checks are nits until the access audit is done. Report them as
  nit at most, whatever the route does.
