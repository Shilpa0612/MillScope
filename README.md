# MillScope backend: ID-01 and WS-01 through WS-03

This is a NestJS/Fastify backend for registration, verified identity provisioning, sessions, workspace ownership, the company membership lifecycle, and scoped private file access. The source requirements are **ID-01** and **WS-01 through WS-03** in `Backend product requirements.md`. Company administration remains an internal staff operation in V1.

## Run

1. Create a Supabase project with email verification enabled and TOTP MFA enabled. Set its site URL and email templates/deep links so the client can send a `tokenHash` to `POST /v1/auth/verify` and a recovery `tokenHash` to `POST /v1/auth/reset/complete`.
2. Apply `supabase/migrations/202612240001_id01.sql`, `202612240002_ws01.sql`, `202612240003_ws02.sql`, then `202612240004_ws03.sql` from the same directory, using a migration owner with access to `auth.users` and `storage.buckets`. Run each migration once and in order. The WS-01 migration backfills wallet and ledger ownership from ID-01 data; it stops if an existing wallet has no identifiable creator.
3. Create a dedicated non-owner database login for `DATABASE_URL` and grant it the `authenticated` role. It must not have `BYPASSRLS`; it must not own app tables. `CONTROL_DATABASE_URL` and `SUPABASE_SERVICE_ROLE_KEY` are privileged server-only credentials. Keep them off mobile and web clients. Verify that the `millscope-private` bucket is private, restricted to JPEG/PNG/WebP, and capped at 16 MiB after the migration.
4. Copy `.env.example` to `.env` and set the values. Set `APP_ENV=staging` or `production` when deployed; these modes refuse missing credentials. Load the env file through your deployment environment or shell.
5. Run `npm install`, `npm run build`, then `npm start`.

For the first internal admin, verify and provision that person's account, then insert one `app.staff_roles` row with `role='admin'` using a trusted database console. The staff user must enroll TOTP MFA and authenticate at `aal2`. Later staff changes use `POST /v1/staff/roles` and are audited.

## Authentication flow

1. `POST /v1/auth/register` accepts `username`, `email`, `password`, `professionalRole`, `languageCode`. Usernames are lowercase, cannot look like email addresses, and reserve administrative names. Supabase stores the password.
2. Email verification calls `POST /v1/auth/verify` with `email` and `tokenHash`. `POST /v1/auth/verification/resend` sends another email. The first verified login also retries provisioning if a callback was interrupted.
3. `POST /v1/auth/login` accepts `identifier` (email or username) and `password`. Username lookup happens privately on the server. Unknown account and wrong password both return `Invalid credentials`.
4. The client stores `accessToken` and `refreshToken` in platform secure storage, uses `Authorization: Bearer <accessToken>`, and calls `POST /v1/auth/refresh` with both tokens. Persisting the refresh token is the mobile or web client's responsibility; the backend mirrors the Supabase session ID in PostgreSQL.
5. `POST /v1/auth/logout` takes the refresh token, signs out that Supabase session, then revokes its local mirror. `POST /v1/me/sessions/:id/revoke` and `POST /v1/me/sessions/revoke-all` block access through this backend immediately. Password reset revokes all mirrored sessions. `POST /v1/auth/reset/request` returns a generic response for any email.
6. Staff enroll, challenge, and verify TOTP through `/v1/auth/mfa/enroll`, `/v1/auth/mfa/challenge`, and `/v1/auth/mfa/verify`, passing the refresh token and current bearer token. Staff routes require a current `aal2` JWT and an active `app.staff_roles` entry.

All protected API requests validate the Supabase token and check the local session revocation and suspension state. Clients must use this backend for logout. Supabase access JWTs may remain cryptographically valid until expiry after Supabase-side logout; local revocation blocks them here immediately.

## Scope flow

- An internal admin creates a company workspace, branches, and plants through `POST /v1/companies`, `/v1/branches`, and `/v1/plants`.
- An internal admin issues a single-use invitation with a recipient email, company workspace, role, assigned plant IDs, and expiry through `POST /v1/invitations`. The API returns the token for delivery through an approved channel. Reissuing an invitation invalidates the previous one. A verified user accepts it at `POST /v1/invitations/accept`.
- `GET /v1/me` returns the user's memberships, visible plants, and active workspace selection. A user can belong to several companies. Company members and plant leads see assigned plants; company admins see all plants in their company. Ordinary SQL reads apply row-level security. Plant and branch IDs are tied to the same workspace by composite foreign keys.
- An internal admin removes a company membership through `POST /v1/companies/:workspaceId/members/:userId/remove`. Subsequent scoped reads deny company access.
- `PATCH /v1/me/preferences` changes professional role and language only; neither grants access.

## WS-01 ownership

- `app.inspections`, `app.uploads`, `app.saved_calculations`, `app.workspace_activity`, wallets, and credit ledger rows carry workspace ownership. Work rows identify the creator and require a plant for company work. Composite foreign keys and triggers reject a plant or inspection from another scope. Ownership fields cannot be changed after creation.
- `GET /v1/workspaces/:workspaceId` resolves a selected workspace, current role, visible plants, and an accessible wallet. `GET /v1/workspaces/:workspaceId/records` lists visible history. `GET /v1/workspaces/:workspaceId/records/:kind/:id` reads a visible record. These endpoints take the workspace explicitly and never substitute a personal workspace when company membership is lost.
- Company members see their own work in assigned plants. Plant leads see work in assigned plants. Company admins see company work. A personal owner sees their personal records. Database row-level security enforces these rules on the ordinary connection.
- `POST /v1/workspaces/:workspaceId/calculations` saves a client-supplied calculation and logs an activity entry. `DELETE /v1/workspaces/:workspaceId/calculations/:id` soft-deletes the owner's saved calculation. These stored results are not yet validated by a calculator engine.
- A personal owner can read or change private research permission at `GET/PATCH /v1/workspaces/:workspaceId/research-permission`. It defaults to false. `GET/POST /v1/workspaces/:workspaceId/deletion-requests` records a pending request; it does not delete data automatically.
- Internal admins with MFA can inspect all workspace record metadata and a specific full record through `POST /v1/staff/workspaces/:workspaceId/records/access` and `POST /v1/staff/workspaces/:workspaceId/records/:kind/:id/access`. Each request requires a reason and writes an audit event.

The inspection and upload tables provide the ownership contract for later processing and private storage flows. Worker access, exports, and the review and execution of deletion requests require their later workflows and policy checks.

## WS-02 membership lifecycle

- After login, a session starts with **no active workspace**. `GET /v1/me` lists available memberships. The client must show the choice and call `POST /v1/me/active-workspace` with a `workspaceId` before workspace work. The selection persists in the server-side session across app restarts and refreshes.
- Workspace history, saved calculations, personal settings, and visible wallet are read under the selected workspace. A request using another workspace ID returns a selection error. The ordinary database connection also sets the session ID, and RLS denies work and wallet rows outside the active workspace.
- `POST /v1/workspaces/:workspaceId/drafts` creates an inspection draft with the selected workspace and plant. The `app.jobs` table carries immutable workspace, plant, creator, and inspection IDs for the later processing pipeline. Switching the session does not rewrite existing drafts or queued jobs. No customer job submission is enabled yet.
- Internal admins with MFA manage roles and plant assignments through `GET /v1/companies/:workspaceId/members`, `PUT /v1/companies/:workspaceId/members/:userId`, and the removal endpoint. Company admins cannot edit membership in V1. Changes are audited.
- Removing membership cancels pending invitations and clears that company's active selection in the affected user's sessions. It never selects a personal workspace or wallet automatically. Company records stay with the company; the user's personal records stay in the personal workspace. A new invitation can reactivate access, after which the user must select the company again.

Commercial limits will use this selected workspace when those later workflows are implemented. The current endpoints do not submit paid work.

## WS-03 enforced isolation and private files

- Customer work requests resolve the authenticated actor, session's active workspace, current membership, role, plant and action in `requireScope`. Record reads also use RLS and workspace-aware foreign keys. The upload-intent body must name a draft in the same workspace and plant, created by the same user. Untyped saved-calculation JSON rejects embedded UUID references until calculator-specific schemas can authorize them.
- `POST /v1/workspaces/:workspaceId/uploads` accepts `plantId`, `inspectionId`, `mime` and exact `bytes`. It creates a pending row with an opaque `workspaces/<workspace UUID>/uploads/<upload UUID>/original` key and returns a signed direct-upload URL. No original filename enters the key. `POST .../uploads/:id/link` can reissue a link while the intent is pending and unexpired.
- The client uploads to the returned private Storage URL, then calls `POST .../uploads/:id/complete`. The backend downloads the object, checks actual bytes, decoded JPEG/PNG/WebP format, dimensions, and integrity, and only then marks it verified. This does **not** enqueue an inspection. Invalid files are rejected and removed.
- Verified originals use `GET .../uploads/:id/content`, a mediated download that checks membership and active scope before and after fetching the object and sends `Cache-Control: no-store`. `POST .../uploads/:id/signed-download` only works for assets explicitly classified as not requiring mediation; those links use the configured short download TTL. Original uploads default to mediated access. Internal admins can retrieve a verified original through an MFA-protected, reason-audited mediated endpoint.
- An internal admin can read or change size, dimension, app-intent, and signed-download TTL policy through `GET/POST /v1/staff/storage-policy`. `POST /v1/staff/storage/cleanup-expired` removes expired pending objects after signed-upload expiry and marks their intents rejected. These actions are audited.

Supabase [signed upload links remain valid for two hours](https://supabase.com/docs/guides/storage/uploads/faq); that duration is set by Supabase, not the app policy. The default app intent lasts 15 minutes, so a late upload cannot be verified. A signed link already issued may still be usable until it expires; originals use mediated downloads where immediate access revocation matters. Run expired-intent cleanup regularly. The bucket's restrictive policy denies direct client read, list and ordinary writes; the backend's Storage key is used only server-side.

Internal admin configuration endpoints: `GET /v1/staff/auth-limits`, `POST /v1/staff/auth-limits/:action`, `GET/POST /v1/staff/signup-grants`, `POST /v1/staff/roles`, and user suspension, restoration, and session revocation. Grant amounts default to zero until a policy is recorded. Config changes are audited.

## Verification

`npm run check`, `npm run build`, and `npm test` verify TypeScript, input validation and image decoding. For database integration, run `test/schema-bootstrap.sql`, then each numbered migration followed by its matching `test/id01.integration.sql`, `test/ws01.integration.sql`, `test/ws02.integration.sql`, and `test/ws03.integration.sql` against a **disposable** PostgreSQL database. Set `DATABASE_URL` to the ordinary test role and `CONTROL_DATABASE_URL` to the privileged test role, then run `node --import tsx test/ws03.service-check.ts`. The service test uses fake Storage to check the upload lifecycle, scope changes, image rejection, signed-link rules and cleanup.

No real Supabase project credentials are included. Auth email delivery, TOTP, direct Storage upload URLs, private bucket behavior and client token persistence require end-to-end validation against the chosen project and client app before customer use.
