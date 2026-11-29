---
name: add-api-route
description: Use when adding or changing a Next.js route handler under app/api.
---

# Add an API route

1. Find the endpoint in `docs/API_CONTRACTS.md`. If it is not listed, stop and ask before adding it.
2. Validate the body, params, and query with zod. Reject unknown fields.
3. Get the actor and role from the verified server session (provider per `docs/DECISIONS.md` O-03). Never from the request.
4. Run all database work inside the shared actor-scoped transaction helper so `app.user_id` and `app.role` are set first. Call the SQL function named in `docs/ARCHITECTURE.md`. Do not write status or money columns directly.
5. For files, follow `.agents/rules/storage.md`: presign through the storage helper, verify with HEAD before saving a key.
6. Return the documented success shape and the documented error shape `{ "error": { "code", "message" } }` with the documented status codes.
7. Never read an amount from the request body.
8. Add tests: success, validation failure, wrong role, and the conflict case for the endpoint.
9. Run `npm run check` and paste the output. If the contract changed, ask before editing `docs/API_CONTRACTS.md`.
