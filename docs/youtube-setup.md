# YouTube publishing (GAVEHO social publisher)

Agents can upload tutorials / screen recordings to Gabriel's YouTube channel through the existing
agent social API (`POST /api/agent/social/posts`), the same way Instagram Reels and TikTok are published.
Implementation uses the **YouTube Data API v3** with plain `fetch` (no `googleapis` SDK): Google OAuth
(offline refresh token) + **resumable upload**.

## 1. Google Cloud project

1. https://console.cloud.google.com → create (or pick) a project owned by AGASocial / Gabriel.
2. **APIs & Services → Enable APIs**: enable **YouTube Data API v3**.
3. **OAuth consent screen**:
   - User type: **External**.
   - App name / support email / developer contact: GAVEHO / Gabriel.
   - Scopes: `https://www.googleapis.com/auth/youtube.upload` and
     `https://www.googleapis.com/auth/youtube.readonly`.
   - While the app is in **Testing**, add Gabriel's Google account as a **test user**.
   - **Important:** refresh tokens for apps in Testing expire after **7 days**. Publish the consent
     screen to **In production** (Production status) even if the app is still **unverified** by Google,
     so the refresh token stays valid. Unverified production apps still force uploads to **private**
     until the YouTube API audit is approved.
4. **Credentials → Create credentials → OAuth client ID**:
   - Application type: **Web application**.
   - Authorized redirect URIs (exact match, https, no trailing slash on the path beyond callback):
     - `https://www.gaveho.com/api/admin/youtube/callback`
     - `http://localhost:3000/api/admin/youtube/callback` (local only)
   - Copy the **Client ID** and **Client secret**.

## 2. Environment variables (Vercel, team agasocial)

| Name | Required | Notes |
| --- | --- | --- |
| `GOOGLE_YOUTUBE_CLIENT_ID` | yes | OAuth client ID |
| `GOOGLE_YOUTUBE_CLIENT_SECRET` | yes | OAuth client secret (server only) |
| `GOOGLE_YOUTUBE_REDIRECT_URI` | no | Defaults to `${NEXT_PUBLIC_SITE_URL}/api/admin/youtube/callback` (prod default site `https://www.gaveho.com`) |
| `SOCIAL_TOKEN_ENCRYPTION_KEY` | yes (existing) | Encrypts the YouTube refresh/access tokens |
| `NEXT_PUBLIC_SITE_URL` | recommended | e.g. `https://www.gaveho.com` |

Redeploy after setting the env vars. The **Conectar YouTube** button appears in `/admin/social/settings`
when both Google env vars and `SOCIAL_TOKEN_ENCRYPTION_KEY` are set; otherwise the UI shows a Spanish
message that the env vars are missing.

## 3. Database

Apply `supabase/migrations/20261215190000_gaveho_social_youtube.sql` **before** (or with) deploying this
code. It allows `platform` / `api_host = 'youtube'`, adds `youtube_options`, resumable upload session
columns (`youtube_upload_session_uri`, `youtube_bytes_uploaded`, `youtube_upload_stall_count`),
`needs_reconnect` on accounts, and updates `gaveho_claim_due_social_posts` so the `*/15` publisher cron
continues unfinished uploads.

`youtube_upload_stall_count` tracks consecutive resume claims with **no byte progress**. After
`YOUTUBE_MAX_STALL_CLAIMS` (5) stalled claims the post fails so a stuck session cannot loop forever.
When bytes advance (including advances confirmed by a status query), the stall counter resets to 0.
Mid-upload resumes with a session URI are **not** subject to the `publish_attempts` ceiling (that
ceiling applies to fresh starts only); admin/agent retry from `failed`/`draft`/`scheduled` clears the
session and resets `publish_attempts` to 1.

## 4. Connect the channel

1. Open `/admin/social/settings` while logged in as admin.
2. Click **Conectar YouTube** → Google consent → pick the channel's Google account.
3. Callback upserts `gaveho_social_accounts` (`platform = youtube`, channel id in `ig_user_id`,
   channel title as username/label). Refresh token is stored encrypted.
4. **Auto-grant:** the new account is appended to the agent key whose `key_prefix` is exactly
   `gsk_1egJQsdK` only (not selected by display name). The Cadenza key (`gsk_yWgxPEHj…`) is never
   granted. If that key is missing, grant is skipped silently (grant manually in Agent API keys). The
   legacy env key (all accounts) needs no DB grant.

## 5. How upload works

- Agent `POST /api/agent/social/posts` with a YouTube account + `type: "reel"` + video + `youtube: { title, … }`.
- Server refreshes the access token from the encrypted refresh token.
- `videos.insert` with `uploadType=resumable` → session URI saved server-side (never returned by the agent API).
- Source video is streamed in **8 MiB** chunks (multiples of 256 KiB) via Range GET + resumable PUT.
  Google’s non-final responses are HTTP **308 Resume Incomplete** (handled with `redirect: 'manual'`).
- Each invocation uploads until near a **~200 s** budget, then returns `status: "publishing"` with
  opaque `media_id` / `container_id` `youtube:uploading`. The publisher cron (`*/15`, `maxDuration` 300)
  continues with a shared per-run deadline so multiple claimed posts cannot exceed the function limit.
- Automatic recovery: per-request retry with backoff on network / 408 / 429 / 5xx; after a failed chunk,
  a status query (`Content-Range: bytes */TOTAL`) reconciles the true offset; **404/410** recreates the
  session once per invocation unless the upload is within one chunk of complete (or the final chunk PUT
  failed) — then the post fails with `outcome_unknown` (check the channel before retrying). Sessions
  expire after ~**23 h**. Cron only starts YouTube work when remaining run budget ≥ chunk reserve + margin;
  deferred fresh claims are reset to `scheduled`.
- Poll completion with `GET /api/agent/social/posts?status=publishing` (or omit `status` and find the post by `id` in the list) until `status: "published"`. There is no per-id GET.
- On success: `published_media_id` = video id, permalink `https://www.youtube.com/watch?v=<id>`
  (Shorts link when vertical + ≤60s is detected).
- Optional `playlistId`: `playlistItems.insert` after upload (failure → warning, post still succeeds).
- Custom `thumbnailUrl`: recorded as a non-fatal warning (usually needs a verified channel).

## 6. Limits and audit

- Default quota: **10,000 units/day**. A resumable upload costs about **1,600 units** → roughly **6 uploads/day**.
- `403 quotaExceeded`: post fails with a clear Spanish error; do not hot-loop — retry the next day.
- `invalid_grant` / 401: account marked `needs_reconnect`; reconnect from settings.
- Until Google completes the **YouTube API Services Audit**, uploads are locked to **private** regardless
  of `privacyStatus`. Request the audit (YouTube API Services Audit and Quota Extension form) when ready
  for public/unlisted uploads.

## 7. Insights

Daily insights sync calls `videos.list?part=statistics` (1 unit, up to 50 ids per call) for views / likes /
comments. Failures are non-fatal (error snapshots). TikTok remains skipped (`unsupported_platform`).
