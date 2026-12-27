# GAVEHO agent social API

Lets AI assistants create Instagram posts without the admin UI. The API uses the same validation,
image normalization (JPEG, ≤ 2160 px, < 4 MB) and publisher as `/admin/social`.

The unified agent guide (social + blog) is also served at `GET /admin/agent.md` (**key-only**:
`Authorization: Bearer gsk_…`; an admin session cookie alone does not grant access).

## Auth

Every request needs `Authorization: Bearer <key>`.

### Scoped API keys (recommended)

Create keys in `/admin/social/settings` → **Agent API keys**: give the key a label and pick the accounts it may use.
The key (`gsk_` + 43 base64url chars) is shown **once** with a copy button; only its SHA-256 hash and an
8-char display prefix are stored (`gaveho_social_agent_keys`). Revoke a key there at any time; the list shows
each key's accounts, last use and status.

A scoped key only sees its allowed accounts:

- `GET /accounts` returns only the allowed accounts.
- `GET /posts` returns only posts for allowed accounts; `?account=` for another account returns `403`.
- `POST /posts` to an account the key is not allowed to use returns `403`.

Without the header, with an unknown key, or with a revoked key, you get `401`.

### Legacy `SOCIAL_AGENT_API_KEY` (deprecated)

The single env-var key still works and grants **all accounts**. It is deprecated: move agents to scoped keys,
then remove `SOCIAL_AGENT_API_KEY` from Vercel.

Store the key in a local secrets file or env var (mode 600 if on disk). Never paste it in chats or commits.

```bash
export GAVEHO_KEY="<your gsk_ key>"
export GAVEHO=https://www.gaveho.com
```

## List accounts

```bash
curl -s "$GAVEHO/api/agent/social/accounts" -H "Authorization: Bearer $GAVEHO_KEY"
```

Returns `id, label, username, platform, api_host, is_active, caption_voice, ...`. Tokens are never returned.

## Create a post

`POST /api/agent/social/posts`

| field | type | notes |
| --- | --- | --- |
| `account` | string | username (`gaveho_ai`, `cadenza.ops`, `@` optional), label, or account id |
| `caption` | string | ≤ 2200 chars; required unless `mode` is `draft` or `type` is `story` (Meta ignores captions on Stories) |
| `images` | array (1–10) | each item is a public `https://` URL (string or `{ "url" }`), `{ "media_path": "agent/…" }` from a [direct upload](#large-files-direct-upload), or `{ "data": "<base64>", "contentType": "image/png" }`. 2 or more images make a carousel. |
| `mode` | `draft` \| `schedule` \| `publish_now` | default `draft` |
| `scheduled_at` | ISO 8601 | required for `schedule`; must be at least 1 minute in the future |
| `metadata` | object | optional producer metadata (see [Post metadata](#post-metadata)); copied to every `also_accounts` post |
| `producer` | string | producer slug (`gaveho`, `claude-reels`, `cadenza-videos`, `karidecor`, `manual`, …). See [Producer and generation context](#producer-and-generation-context). |
| `generation_context` | object | creative/prompt context used to generate the post (alias `prompts`). Copied to every `also_accounts` post. |

```bash
# Draft from a URL
curl -s -X POST "$GAVEHO/api/agent/social/posts" \
  -H "Authorization: Bearer $GAVEHO_KEY" -H 'content-type: application/json' \
  -d '{"account":"gaveho_ai","caption":"Building in public…","images":["https://example.com/image.jpg"]}'

# Schedule
curl -s -X POST "$GAVEHO/api/agent/social/posts" \
  -H "Authorization: Bearer $GAVEHO_KEY" -H 'content-type: application/json' \
  -d '{"account":"cadenza.ops","caption":"…","images":["https://example.com/a.jpg","https://example.com/b.jpg"],"mode":"schedule","scheduled_at":"2026-11-05T15:00:00Z"}'

# Publish now with a local file (base64)
jq -n --arg data "$(base64 < post.png | tr -d '\n')" \
  '{account:"gaveho_ai",caption:"…",mode:"publish_now",images:[{data:$data,contentType:"image/png"}]}' |
curl -s -X POST "$GAVEHO/api/agent/social/posts" \
  -H "Authorization: Bearer $GAVEHO_KEY" -H 'content-type: application/json' --data-binary @-
```

Responses:

- `201`: `{ id, account, status, scheduled_at, media_urls, metadata, producer, generation_context }`. When the post is published, the response also has `permalink` and `media_id`.
- `502`: publishing failed. The response has `status: "failed"` and `error`.
- `422`: validation error (including invalid `metadata`, `producer`, or `generation_context`).
- `503`: `metadata`, `producer`, or `generation_context` was sent but that storage is not available yet.
- `403`: the API key is not allowed to use that account.
- `404`: unknown account.

Vercel limits request bodies to about 4.5 MB. For large files use a [direct upload](#large-files-direct-upload) (`media_path`)
or a public URL instead of base64. `image_url` (string) is accepted as a shortcut for `images: ["…"]`, and
`media_path` (string) as a shortcut for `images: [{ "media_path": "…" }]`.
Scheduled posts are published by the `/api/internal/social-publisher` cron, which runs every 15 minutes.

## Reels

Same endpoint, `POST /api/agent/social/posts`, with `"type": "reel"` (alias `media_type`).

| field | |
|---|---|
| `media_path` | **recommended** for real reels: path from a [direct upload](#large-files-direct-upload) (`agent/<account_id>/<uuid>.mp4`) |
| `video` / `video_url` | alternative to `media_path`: public https URL (downloaded server-side), `{ "media_path": "…" }`, or `{ "data": "<base64>", "contentType": "video/mp4" \| "video/quicktime" }` (base64 only for small files: Vercel caps request bodies at ~4.5 MB) |
| `cover` / `cover_url` / `cover_media_path` | optional cover image (same formats as `images[]`, stored as JPEG) |
| `thumb_offset` | optional, milliseconds into the video for the thumbnail (ignored when `cover` is set) |
| `share_to_feed` | optional, default `true` |

The video is validated and stored as-is (no transcoding): MP4 or MOV, 3 s–15 min, ≤ 300 MB, must contain a video track. Non-9:16 videos are accepted with a `warnings` entry. Invalid videos return `422` with a clear message.

```bash
curl -sS -X POST "$BASE/api/agent/social/posts" -H "Authorization: Bearer $KEY" -H 'content-type: application/json' \
  -d '{"account":"gaveho","type":"reel","video_url":"https://example.com/clip.mp4","caption":"…","thumb_offset":2000,"mode":"publish_now"}'
```

Publishing a reel: we create a `REELS` container, then poll Meta's `status_code` for up to ~60 s.

- `201` + `permalink`: published. Once Meta marks the container `PUBLISHED`, the post is saved as published even if the media id is unknown. `media_id` is taken only from the `media_publish` response (or a previously stored id). It is never inferred from the account media list. If the id is missing, `media_id` is `null` and insights are skipped.
- `202` + `status: "publishing"`: Meta is still processing the video. The post keeps its `container_id`; the publisher cron (every 15 min) resumes polling and publishes it. Check with `GET /api/agent/social/posts`.
- `502` + `error`: Meta returned `ERROR`/`EXPIRED` (or another failure). The post is `failed`. After ~23 h we re-check the container: `PUBLISHED` (or a stored media id) still finalizes the post. Confirmed `ERROR`/`EXPIRED` clears the container so a later retry can upload again. A token error, “object does not exist”, an unreadable container older than 24 h, or any other unconfirmed status marks the post `failed` and **keeps** `container_id`. Check the Instagram account before retrying; retry resumes that container and does not create a new one unless Meta confirms `ERROR`/`EXPIRED`. Transient Graph/network errors keep `publishing` until the 24 h bound.

## Stories

Same endpoint, `POST /api/agent/social/posts`, with `"type": "story"` (alias `media_type`). Instagram only: TikTok or YouTube accounts return **400**. A story is **one** photo or **one** video (multiple images, mixed photo+video, or no media → **400**). `also_accounts` is not supported for stories.

Meta requires a **Business / professional Instagram account** connected with publishing permission (`instagram_content_publish`). If Meta rejects the container for permission or unsupported account type, the post fails with a message that mentions that requirement. **Interactive stickers and links are not supported** via the API (user mentions without a sticker are a Meta feature we do not currently send). Stories expire after 24 hours.

Caption is **optional** for `draft`, `schedule` and `publish_now`. If you send a caption it is stored on the post for the admin list, but it is **not** sent to Meta.

| field | |
|---|---|
| `images` / `image_url` / `media_path` (JPEG) | photo story: exactly one image. Same formats and normalization as feed images (stored JPEG, ≤ 2160 px, < 4 MB). 9:16 is recommended. |
| `video` / `video_url` / `media_path` (MP4/MOV) | video story: exactly one video. Validated like reels, with Story limits: MP4 or MOV, 3–60 s, ≤ 100 MB. Direct upload `media_path` works the same way as Reels, but the Story cap is 100 MB (the signed upload itself still allows up to 300 MB). |
| `caption` | optional |

```bash
# Photo story (draft)
curl -sS -X POST "$GAVEHO/api/agent/social/posts" \
  -H "Authorization: Bearer $GAVEHO_KEY" -H 'content-type: application/json' \
  -d '{"account":"gaveho_ai","type":"story","images":["https://example.com/story.jpg"],"mode":"draft"}'

# Video story via direct upload, publish now, no caption
curl -sS -X POST "$GAVEHO/api/agent/social/posts" \
  -H "Authorization: Bearer $GAVEHO_KEY" -H 'content-type: application/json' \
  -d '{"account":"gaveho_ai","type":"story","media_path":"agent/<account_id>/<uuid>.mp4","mode":"publish_now"}'

# Schedule a photo story
curl -sS -X POST "$GAVEHO/api/agent/social/posts" \
  -H "Authorization: Bearer $GAVEHO_KEY" -H 'content-type: application/json' \
  -d '{"account":"gaveho_ai","type":"story","image_url":"https://example.com/story.jpg","mode":"schedule","scheduled_at":"2026-12-22T15:00:00Z"}'
```

Publishing a story: we create a `STORIES` container (`image_url` or `video_url`), poll `status_code` until `FINISHED` (video processing can outlast the request, same resume-from-cron path as Reels), then `media_publish`.

- `201` + `permalink` / `media_id` when Meta returns them (story permalinks are not always available). Once Meta marks the container `PUBLISHED`, the post is saved as published even if the media id cannot be resolved. Unknown ids are stored as `null`; they are not guessed from `/stories`.
- `202` + `status: "publishing"`: Meta is still processing. The post keeps `container_id`; the publisher cron resumes it.
- `502` + `error`: Meta rejected the story or processing failed. Container TTL matches Reels: confirmed `ERROR`/`EXPIRED` may clear the container; an unconfirmed TTL failure keeps `container_id` and asks the operator to check Instagram before retrying.

`GET /api/agent/social/posts` returns `media_type: "story"`. `PATCH` on a draft/scheduled story may leave `caption` empty.

## Large files: direct upload

Reels are usually far above Vercel's ~4.5 MB body limit (a 1080x1920 reel is often 15–20 MB), so upload the file
straight to Supabase Storage in three steps. Nothing large goes through Vercel.

**1. Get a signed upload URL** — `POST /api/agent/social/uploads` (same `Authorization: Bearer` key)

| field | |
|---|---|
| `account` | username, label or id; must be an account your key is allowed to use (`403` otherwise) |
| `filename` | original file name (informational; the stored name is server-chosen) |
| `content_type` | `video/mp4`, `video/quicktime` or `image/jpeg` (PNG is not accepted by the bucket: send PNGs as URL/base64, they are converted to JPEG) |
| `size_bytes` | file size; videos ≤ 300 MB, images ≤ 25 MB. A Story video is still rejected later if it is over 100 MB. |

Response `201`:

```json
{
  "media_path": "agent/<account_id>/<uuid>.mp4",
  "upload_url": "https://<storage-host>/storage/v1/object/upload/sign/gaveho-social/agent/<account_id>/<uuid>.mp4?token=…",
  "token": "…",
  "method": "PUT",
  "headers": { "content-type": "video/mp4" },
  "expires_in": 7200
}
```

**2. PUT the file** to `upload_url` with the same `Content-Type` you declared (no Authorization header needed:
the token in the URL authorizes exactly this one path). The URL is valid for 2 hours and can be used once.

**3. Create the post** with `media_path`. The server checks that the path is under `agent/<account_id>/` of the
post's account (another account's upload → `403`), that the object exists (`422` if you skipped step 2), and that
its size is within the limits (videos ≤ 300 MB, images ≤ 25 MB; the declared `size_bytes` is not
re-checked) and its content type matches the declared one; videos are then validated (MP4/MOV, video track).
Reel videos: 3 s–15 min, ≤ 300 MB. Story videos: 3–60 s, ≤ 100 MB.
A Story `media_path` is additionally capped at 100 MB and 3–60 s when the post is created.

```bash
export GAVEHO_KEY="<your gsk_ key>"
export GAVEHO=https://www.gaveho.com
FILE=reel.mp4
SIZE=$(stat -f%z "$FILE" 2>/dev/null || stat -c%s "$FILE")

# 1. Signed upload URL
UPLOAD=$(curl -sS -X POST "$GAVEHO/api/agent/social/uploads" \
  -H "Authorization: Bearer $GAVEHO_KEY" -H 'content-type: application/json' \
  -d "$(jq -n --arg f "$FILE" --argjson s "$SIZE" '{account:"cadenza.ops",filename:$f,content_type:"video/mp4",size_bytes:$s}')")
UPLOAD_URL=$(echo "$UPLOAD" | jq -r .upload_url)
MEDIA_PATH=$(echo "$UPLOAD" | jq -r .media_path)

# 2. Upload straight to object storage (bypasses Vercel)
curl -sS -X PUT "$UPLOAD_URL" -H 'content-type: video/mp4' --data-binary @"$FILE"

# 3. Create the reel
curl -sS -X POST "$GAVEHO/api/agent/social/posts" \
  -H "Authorization: Bearer $GAVEHO_KEY" -H 'content-type: application/json' \
  -d "$(jq -n --arg p "$MEDIA_PATH" '{account:"cadenza.ops",type:"reel",media_path:$p,caption:"…",mode:"draft"}')"
```

For a large JPEG, use `content_type: "image/jpeg"` in step 1, `-H 'content-type: image/jpeg'` in step 2, and
`"images":[{"media_path":"…"}]` (or top-level `media_path`) in step 3. Uploaded images are re-encoded to the
usual Instagram JPEG and the original upload is then deleted. A reel cover can be uploaded the same way and passed as `cover_media_path`.

Rules:

- **One media source per slot.** Give exactly one of `images` / `image_url` / `media_path` (images) or
  `video` / `video_url` / `media_path` (reels), and at most one of `cover` / `cover_url` / `cover_media_path`.
  More than one returns `422`.
- **Uploads are referenced by `media_path` only.** A URL (`image_url`, `video_url`, `images[]`, `cover_url`, …)
  pointing at our own bucket's `agent/` prefix returns `422`; pass the `media_path` instead.
- **Cleanup:** uploads under `agent/` that are older than 24 h and not used by any post (`media_urls` or
  `cover_url`) are deleted by the `/api/internal/social-agent-cleanup` cron (hourly). Use a `media_path`
  within 20 h of uploading it: older uploads are refused at post time (`422`), so upload again.
- **Rate limit:** 30 signed upload URLs per API key per rolling hour, enforced atomically in the database.
  The legacy env key counts as one key: every caller using it shares a single bucket. A `429` carries a
  `Retry-After` equal to the seconds until the oldest upload in the window ages out. Successful responses carry `X-RateLimit-Limit` / `X-RateLimit-Remaining`.

### URLs (`video_url`, `image_url`, `images[]`)

The server downloads URLs itself: `https` only, no credentials in the URL, every DNS-resolved address must be
public (private, loopback, link-local, CGNAT, multicast and IPv4-mapped equivalents are rejected, checked at
connect time), at most 3 redirects (each re-checked), a size cap (videos 300 MB, images 25 MB) enforced while
streaming, a content-type check (`video/mp4`, `video/quicktime` or `application/octet-stream` for videos;
`image/*` or `application/octet-stream` for images) and a timeout (120 s video, 15 s image). The whole download
happens inside the function, so for very large videos prefer the direct upload.

## List posts

```bash
curl -s "$GAVEHO/api/agent/social/posts?status=published&account=gaveho_ai&limit=10" -H "Authorization: Bearer $GAVEHO_KEY"
```

`status` can be one of `draft, scheduled, publishing, published, failed`. `limit` defaults to 20 (max 100).

Each post includes `metadata` (`null` when none), `producer`, `generation_context`, and the creating key name when known. **LIST only:** long string fields (e.g. `script`, `notes`, `hook`) are truncated to ~500 characters, and `metadata_truncated` / `generation_context_truncated` are `true` when any field was shortened. Full metadata and generation context are returned on create/PATCH responses and on `GET …/insights` (there is no separate GET-by-id).

## Producer and generation context

Every agent (GAVEHO, Claude, Cadenza Videos, Karidecor, and manual posts) **must send** `producer` and `generation_context` when calling `POST /api/agent/social/posts`. That is how views and retention can be compared by producer, hook, voice, pacing, and visual style.

`producer` is a lowercase slug: letters, digits, `.`, `_`, `-`; max 64 characters; must start with a letter or digit. Examples: `gaveho`, `claude-reels`, `cadenza-videos`, `karidecor`, `manual`. Invalid values return `422`. The producer is **not** inferred from the API key name (GAVEHO and Claude currently share a key). Each created post is also stamped with the creating key (legacy env key → no key id).

`generation_context` is a plain JSON object, ≤ **100 KB** serialized UTF-8, nesting depth ≤ 8. Alias: top-level `prompts`. Extra keys are allowed. Documented optional fields:

| field | type | notes |
| --- | --- | --- |
| `script` | string | full script / voiceover |
| `script_prompt` | string | prompt used to write the script |
| `image_prompts` | string[] | image / scene prompts |
| `visual_style` | string | e.g. `clay-3d`, `talking-head` |
| `voice` | string or `{ provider, voice_id, voice_name, model, speed }` | TTS voice |
| `music_style` | string | bed / mood |
| `sfx` | string or string[] | sound design |
| `model` | string | generation model |
| `hook_text` | string | opening hook |
| `cta_text` | string | call to action |
| `duration_sec` | number ≥ 0 | length in seconds |
| `scene_count` | number ≥ 0 | scene count |
| `words_per_sec` | number ≥ 0 | pacing |
| `subtitle_style` | string | caption / subtitle look |
| `notes` | string | internal notes |

**Fallbacks (backwards compatible):** if top-level `producer` is omitted, `metadata.producer` is used when it is a non-empty string (normalized to a slug: lowercase, spaces → `-`). If top-level `generation_context` is omitted, `prompts` is used; otherwise `metadata.generation_context` or `metadata.prompts` when those are objects. If `prompts` is an array of strings, it is stored as `{ "image_prompts": [ … ] }`.

`PATCH /api/agent/social/posts/{id}` can backfill `producer` and `generation_context` on **any** status (same validation). `producer: null` or `generation_context: null` clears that field. The creating key is never changed via PATCH.

`GET /api/agent/social/posts/{id}/insights` returns `producer`, the creating key id and name, and the full `generation_context` (not truncated).

```bash
curl -s -X POST "$GAVEHO/api/agent/social/posts" \
  -H "Authorization: Bearer $GAVEHO_KEY" -H 'content-type: application/json' \
  -d '{
    "account":"gaveho_ai",
    "caption":"…",
    "type":"reel",
    "media_path":"agent/…/clip.mp4",
    "mode":"draft",
    "producer":"claude-reels",
    "generation_context":{
      "script":"Imagina esto…",
      "script_prompt":"Write a 25s Spanish reel hook about…",
      "image_prompts":["clay 3d city at dusk","close-up of the host"],
      "visual_style":"clay-3d",
      "voice":{"provider":"elevenlabs","voice_id":"daniel","voice_name":"Daniel","model":"eleven_multilingual_v2","speed":1.0},
      "music_style":"pulse-low",
      "model":"studio-v1",
      "hook_text":"Imagina esto",
      "cta_text":"Sígueme para la parte 2",
      "duration_sec":28,
      "scene_count":6,
      "words_per_sec":2.4,
      "subtitle_style":"bold-center"
    }
  }'
```

## Post metadata

Optional JSON object agents attach so the owner can cross-check creative choices against
performance in `/admin/rendimiento`. Custom keys are allowed; recommended fields:

| field | type | examples |
| --- | --- | --- |
| `topic` | string | short subject line |
| `category` | string | `cine`, `ia`, `dev`, `musica`, `nostalgia`, `producto` |
| `style` | string | `clay-3d`, `canvas-anim`, `toon`, `talking-head`, `carousel` |
| `hook` | string | opening line |
| `script` | string | full script / voiceover |
| `cta` | string | call to action |
| `duration_sec` | number ≥ 0 | video length in seconds |
| `voice` | string | e.g. `elevenlabs:daniel` |
| `music_style` | string | bed / mood |
| `producer` | string | `gaveho-bot`, `claude`, `cadenza-videos`, `human` |
| `series` | string | e.g. `paquete-diario`, `que-pasaria-si` |
| `tags` | string[] | free-form tags |
| `sources` | string[] or `{ title?: string, url: string }[]` | references |
| `notes` | string | internal notes |

**Hard limits (422):** must be a plain JSON object (not an array/string); serialized UTF-8 size ≤ **32 KiB**
(enforced on the **patch** and on the **merged/replaced result** — an existing ~30 KiB object plus a small
patch that would exceed 32 KiB returns `422`, not `500`); nesting depth ≤ **8**; no `__proto__` /
`constructor` / `prototype` keys at any depth (validated on every write patch, so merge cannot introduce them);
JSON values only. Recommended-field types are checked softly: obviously wrong types (e.g. `tags` not a string
array, `duration_sec` not a finite number ≥ 0, string fields longer than 20k chars) also return `422`.
`null` on create is treated as absent (post is created without metadata).

```bash
curl -s -X POST "$GAVEHO/api/agent/social/posts" \
  -H "Authorization: Bearer $GAVEHO_KEY" -H 'content-type: application/json' \
  -d '{
    "account":"gaveho_ai",
    "caption":"…",
    "type":"reel",
    "media_path":"agent/…/clip.mp4",
    "mode":"draft",
    "metadata":{
      "producer":"gaveho-bot",
      "style":"clay-3d",
      "category":"cine",
      "topic":"Qué pasaría si…",
      "hook":"Imagina esto",
      "duration_sec":28,
      "tags":["cine","hipotesis"]
    }
  }'
```

## Edit a post (caption / schedule / metadata)

`PATCH /api/agent/social/posts/{id}`

| field | type | notes |
| --- | --- | --- |
| `caption` | string | ≤ 2200 chars; required (non-empty) when the resulting status is `scheduled`, unless `media_type` is `story`. Only on `draft` / `scheduled`. |
| `scheduled_at` | ISO 8601 or `null` | Must be at least 1 minute in the future. Set to `null` to move a scheduled post back to draft. Only on `draft` / `scheduled`. |
| `status` | `draft` \| `scheduled` | Pause (`draft`) or schedule a draft. Only on `draft` / `scheduled`. |
| `metadata` | object or `null` | Allowed on **any** status (including `published` / `publishing` / `failed`) so you can backfill. See semantics below. |
| `metadata_replace` | boolean | Only with `metadata`. When `true`, replace the whole object instead of merging. |
| `producer` | string or `null` | Backfill or clear the producer slug. Any status. |
| `generation_context` | object or `null` | Backfill or clear generation/prompt context (alias `prompts`). Any status. |

**Editable fields** (`caption`, `scheduled_at`, `status`) only work on `draft` or `scheduled`. On
`publishing` / `published` / `failed`, sending those fields returns `409`. A **metadata / producer / generation_context-only** PATCH
on those statuses succeeds (and is independent of publisher claim races).

**Metadata semantics:**

- Default = **shallow merge**: top-level keys overwrite/insert; a top-level key set to `null` **deletes** that key; omitted keys stay.
- `metadata_replace: true` = replace the entire metadata object (top-level null-valued keys are dropped).
- `metadata: null` = clear all metadata (column → null).
- `metadata_replace` without `metadata` → `422`.

Unknown fields return `422`. At least one field must be provided. For editable fields, the final
resulting state is validated: `scheduled` always requires a non-null future `scheduled_at` and a caption, unless `media_type` is `story`.

Editable-field updates are race-safe: if the scheduler picks up the post between load and PATCH, you get `409`.
**Combined patches** (caption/status + metadata) apply **editable fields first**, then metadata — so a `409`
claim race means metadata was **not** applied. Metadata-only patches do not use that claim check.

```bash
# Update caption (draft/scheduled only)
curl -s -X PATCH "$GAVEHO/api/agent/social/posts/{id}" \
  -H "Authorization: Bearer $GAVEHO_KEY" -H 'content-type: application/json' \
  -d '{"caption":"Updated caption text"}'

# Reschedule
curl -s -X PATCH "$GAVEHO/api/agent/social/posts/{id}" \
  -H "Authorization: Bearer $GAVEHO_KEY" -H 'content-type: application/json' \
  -d '{"scheduled_at":"2026-12-10T15:00:00Z"}'

# Pause (move to draft)
curl -s -X PATCH "$GAVEHO/api/agent/social/posts/{id}" \
  -H "Authorization: Bearer $GAVEHO_KEY" -H 'content-type: application/json' \
  -d '{"status":"draft"}'

# Backfill metadata on a published post (merge)
curl -s -X PATCH "$GAVEHO/api/agent/social/posts/{id}" \
  -H "Authorization: Bearer $GAVEHO_KEY" -H 'content-type: application/json' \
  -d '{"metadata":{"producer":"claude","style":"talking-head","series":"paquete-diario"}}'

# Delete one metadata key
curl -s -X PATCH "$GAVEHO/api/agent/social/posts/{id}" \
  -H "Authorization: Bearer $GAVEHO_KEY" -H 'content-type: application/json' \
  -d '{"metadata":{"notes":null}}'

# Replace entire metadata
curl -s -X PATCH "$GAVEHO/api/agent/social/posts/{id}" \
  -H "Authorization: Bearer $GAVEHO_KEY" -H 'content-type: application/json' \
  -d '{"metadata":{"producer":"human","topic":"manual"},"metadata_replace":true}'

# Clear all metadata
curl -s -X PATCH "$GAVEHO/api/agent/social/posts/{id}" \
  -H "Authorization: Bearer $GAVEHO_KEY" -H 'content-type: application/json' \
  -d '{"metadata":null}'

# Backfill producer + generation context on a published post
curl -s -X PATCH "$GAVEHO/api/agent/social/posts/{id}" \
  -H "Authorization: Bearer $GAVEHO_KEY" -H 'content-type: application/json' \
  -d '{"producer":"claude-reels","generation_context":{"hook_text":"Imagina esto","duration_sec":28}}'
```

Responses:

- `200`: `{ id, account_id, status, caption, scheduled_at, media_urls, media_type, metadata, producer, generation_context, ... }`. The updated post.
- `409`: Editable fields on a non-editable status, or post picked up by the scheduler during an editable PATCH.
- `422`: Validation error (e.g. caption too long, scheduled_at in the past, bad metadata / producer / generation_context).
- `503`: Metadata or producer-context write requested but storage is not available yet.
- `403`: The API key is not allowed to access that post.
- `404`: Post not found.

## Delete a scheduled post

`DELETE /api/agent/social/posts/{id}`

Delete a draft or scheduled post. Posts that are `publishing`, `published`, or `failed` cannot be deleted (returns `409`).

Orphan uploads under `agent/` are cleaned by the hourly `/api/internal/social-agent-cleanup` cron (same as unused direct uploads). DELETE does not remove storage objects itself.

```bash
curl -s -X DELETE "$GAVEHO/api/agent/social/posts/{id}" \
  -H "Authorization: Bearer $GAVEHO_KEY"
```

Responses:

- `200`: `{ deleted: true }`
- `409`: Post is no longer deletable (may be `publishing`, `published`, `failed`, or picked up by the scheduler between the load and delete).
- `403`: The API key is not allowed to access that post.
- `404`: Post not found.

## Get post insights

`GET /api/agent/social/posts/{id}/insights`

Fetch Instagram insights for a published post via the Instagram Graph API.
The JSON also includes `metadata` (`null` when none), `producer`, the creating key id and name, and the full `generation_context`.

**Requirements:**
- Post must be `published`
- Instagram Login apps need the `instagram_business_manage_insights` permission (Facebook Login apps use `instagram_manage_insights`)
- Only works for Instagram posts (not TikTok)

**Metrics returned** (Meta retired `impressions` and `plays` on Apr 21 2025; use `views`):

Images/carousels and reels:
- `views` — Total times the media was played/displayed on Instagram
- `reach` — Unique accounts that saw the media
- `likes`, `comments`, `saved`, `shares`
- `total_interactions` — likes + comments + saves + shares (minus undos)

Reels also request:
- `ig_reels_avg_watch_time`
- `ig_reels_video_view_total_time`

Stories request Story metrics (`views`, `reach`, `replies`, `navigation`, `shares`, `total_interactions`). If Meta rejects that list, the fallback is `views`, `reach`, `replies` — not Feed metrics such as likes/comments/saved. Story insights are only available for 24 hours.

```bash
curl -s "$GAVEHO/api/agent/social/posts/{id}/insights" \
  -H "Authorization: Bearer $GAVEHO_KEY"
```

Response `200`:

```json
{
  "media_id": "17895695668004550",
  "media_type": "reel",
  "producer": "claude-reels",
  "agent_key_name": "GAVEHO Agent",
  "generation_context": {
    "hook_text": "Imagina esto",
    "cta_text": "Sígueme para la parte 2",
    "visual_style": "clay-3d",
    "duration_sec": 28
  },
  "metadata": {
    "producer": "gaveho-bot",
    "style": "clay-3d",
    "category": "cine",
    "topic": "Qué pasaría si…",
    "tags": ["cine", "hipotesis"]
  },
  "metrics": {
    "views": 1234,
    "reach": 890,
    "likes": 45,
    "comments": 12,
    "saved": 8,
    "shares": 3,
    "total_interactions": 68,
    "ig_reels_avg_watch_time": 4200,
    "ig_reels_video_view_total_time": 5100000
  }
}
```

`metadata` and `generation_context` are the full stored objects (`null` when none) — not truncated like the list endpoint.

Error responses:

- `422`: Post is not published, or missing media ID.
- `401`: Instagram access token expired or invalid (Meta code 190).
- `403`: Missing/restricted insights permission (`instagram_business_manage_insights` for Instagram Login), or Meta API access blocked.
- `502`: Upstream Instagram insights request failed (details only in server logs).
- `404`: Post not found.
- `403` (scope): The API key is not allowed to access that post.

**Meta App Setup (Instagram Login):**

1. Request `instagram_business_manage_insights` (Advanced Access if serving accounts you do not own)
2. Complete App Review when required
3. Confirm the account token is valid and not expired

## Caption voice

Each account has an optional `caption_voice` you can edit in `/admin/social/settings` (**set/edit voice**). The admin AI
caption generator always writes as the account owner, using that voice.


## TikTok

TikTok accounts (connected in /admin/social/settings, see `docs/tiktok-setup.md`) show up in `GET /api/agent/social/accounts`
with `platform: "tiktok"`. Scoped keys work the same way: a key limited to some accounts can only post to those.

- `account` may be a TikTok account. TikTok only takes videos; `type` defaults to `reel` for TikTok accounts.
- `also_accounts` (alias `also_post_to`): up to 5 more accounts (username or id) that get the same video. Every one must
  be allowed by the key (403 otherwise) and active. The video is ingested once; each account gets its own post.
- `tiktok`: optional `{ mode, privacy_level, disable_comment, disable_duet, disable_stitch, is_aigc, brand_content_toggle, brand_organic_toggle }`.
  Not to be confused with the top-level `mode` (`draft` / `schedule` / `publish_now`), which says *when* the post is created.

#### `tiktok.mode`: `"draft"` (default) or `"direct"`

| `tiktok.mode` | What happens |
| --- | --- |
| `draft` (default) | **Upload to inbox.** The video is sent to the creator's TikTok inbox. The creator gets a notification, opens it, and finishes the post in the TikTok app (description, privacy, interactions). Works while the TikTok app is unaudited, even for public accounts. |
| `direct` | **Direct Post.** The video is posted straight away using `privacy_level` and the other fields. An unaudited TikTok app can only direct-post to private accounts; for a public account TikTok answers `unaudited_client_can_only_post_to_private_accounts`. |

- The server default is `draft` while the app is unaudited. The operator can change it with the `TIKTOK_DEFAULT_MODE` environment variable (`draft` or `direct`). An explicit `tiktok.mode` always wins. Any other `tiktok.mode` value returns **422**.
- In `draft` mode `privacy_level`, `disable_*`, `is_aigc`, `brand_*` and the caption are **not sent** (TikTok's inbox upload has no post fields; the creator sets them in the app). They are accepted and ignored, never rejected. The creator's maximum video duration is not checked for drafts either (TikTok lets the creator trim in the app).
- In `direct` mode `privacy_level` defaults to `SELF_ONLY` and must be one the creator allows. Videos longer than the creator's maximum duration are rejected.
- Inbox limits (TikTok's): at most 5 pending inbox uploads per creator per 24 hours (`spam_risk_too_many_pending_share`), and 6 init requests per minute per account.

#### Draft (inbox) results

A draft is tracked until TikTok reports `SEND_TO_USER_INBOX`. That is stored as `status: "published"` **without a `permalink`** (nothing is public yet). The response and `GET /api/agent/social/posts` mark it with:

```json
{ "status": "published", "platform": "tiktok", "tiktok_mode": "draft", "delivery": "inbox",
  "note": "Open TikTok → inbox/notifications to finish posting.", "media_id": "<publish id>" }
```

- While TikTok is still receiving the video the post stays `status: "publishing"` (with `container_id` and `message`); the publisher finishes it automatically (about every 15 minutes) and it then becomes `published` as above.
- If TikTok rejects the video the post becomes `failed` with the TikTok reason (for example `file_format_check_failed`).
- `delivery: "inbox"` means "delivered to the creator's inbox", not "live on TikTok". `media_id` is TikTok's publish id; there is no video id or link unless the creator posts and TikTok reports it.
- Large videos are streamed to TikTok in chunks when the storage URL is not verified with TikTok (`FILE_UPLOAD`); files under 20 MiB go up as a single chunk, larger ones in 10 MiB chunks.

```json
POST /api/agent/social/posts
{
  "account": "gaveho",
  "type": "reel",
  "media_path": "agent/<instagram account id>/clip.mp4",
  "caption": "Nuevo video",
  "mode": "publish_now",
  "also_accounts": ["<tiktok account id>"],
  "tiktok": { "mode": "draft" }
}
```

The response is unchanged for the primary `account` (same fields and HTTP status) and adds
`platform` and `also: [{ id, account, platform, status, permalink?, media_id?, container_id?, error? }]`.
TikTok entries also carry `tiktok_mode` and, for drafts, `delivery` and `note`.
If the same username exists on Instagram and TikTok, refer to the accounts by id.
`media_path` must still be under `agent/<primary account id>/`.

## YouTube

YouTube accounts (connected in `/admin/social/settings`, see `docs/youtube-setup.md`) show up in
`GET /api/agent/social/accounts` with `platform: "youtube"`. Scoped keys work the same way.

- YouTube only takes videos; `type` defaults to `reel` for YouTube accounts.
- `also_accounts` can include a YouTube account next to Instagram/TikTok (same video ingested once).
- `youtube` (optional object):

| Field | Required | Notes |
| --- | --- | --- |
| `title` | yes* | ≤ 100 chars; no control chars; no `<` / `>`. *Falls back to the caption’s first line when omitted. |
| `description` | no | ≤ 5000 chars; same character rules. Defaults to the full caption. |
| `tags` | no | `string[]`; comma-joined length `tags.join(',').length` ≤ 500. |
| `privacyStatus` | no | `"private"` (default) \| `"unlisted"` \| `"public"`. |
| `playlistId` | no | Added after upload; failure is a warning only. |
| `categoryId` | no | Default `"28"` (Science & Technology). |
| `madeForKids` | no | Default `false` (`selfDeclaredMadeForKids`). |
| `thumbnailUrl` | no | https URL; custom thumbs usually need a verified channel (non-fatal if skipped). |

**Important:** until Google audits the API project, uploads are locked to **private** regardless of
`privacyStatus`. Every create/list response for YouTube includes a `note` stating that.

Quota: ~10,000 units/day; ~1,600 per upload → about **6 uploads/day**. `quotaExceeded` fails the post
with a Spanish error — retry the next day (do not hot-loop). Revoked tokens → reconnect in admin.

```bash
export GAVEHO_SOCIAL_AGENT_KEY="gsk_…"
curl -sS https://www.gaveho.com/api/agent/social/posts \
  -H "Authorization: Bearer $GAVEHO_SOCIAL_AGENT_KEY" \
  -H "Content-Type: application/json" \
  -d '{
    "account": "<youtube account id or channel title>",
    "type": "reel",
    "media_path": "agent/<account-id>/tutorial.mp4",
    "caption": "Tutorial: cómo publicar en GAVEHO",
    "mode": "publish_now",
    "youtube": {
      "title": "Tutorial: cómo publicar en GAVEHO",
      "description": "Paso a paso desde el agent API.",
      "tags": ["gaveho", "tutorial"],
      "privacyStatus": "private"
    }
  }'
```

Example success fields: `platform: "youtube"`, `permalink`, `media_id` (video id), `youtube_privacy`,
`note` (audit / private lock).

**Large files:** uploads are **chunked resumable** (8 MiB chunks, multiples of 256 KiB). A create that
cannot finish inside the request budget returns `status: "publishing"` with opaque `container_id` /
`media_id` `youtube:uploading`. The publisher cron (every ~15 minutes) continues the same session until
complete. Recovery is automatic: retries with backoff on transient errors, status-query offset
reconciliation, session re-creation on 404/410 (except near-complete uploads → `outcome_unknown`;
check the channel before retrying), ~23 h session TTL. Poll
`GET /api/agent/social/posts?status=publishing` (list + filters; there is no per-id GET) until
`status: "published"` (or `failed`).

### Multi-account results

With `also_accounts`, the primary account publishes inline and extra accounts are queued (`status: "scheduled"`, published by the cron within about 15 minutes). Each entry (the primary and each item in `also`) has its own `status`. An account that failed shows `status: "error"`, `http_status` and `error`. The HTTP status is the shared status when all accounts agree, otherwise **207**.
