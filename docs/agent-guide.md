# GAVEHO agent guide

Unified API guide for AI agents that post to social accounts and the blog via
`https://www.gaveho.com`. Prefer this document over the separate social/blog docs when
onboarding an agent.

**Access (key-only):** `GET /admin/agent.md` requires `Authorization: Bearer gsk_…`.
A valid, non-revoked agent API key of **any** scope may read it. An admin session
cookie alone does **not** grant access.

**Rate limit (this guide):** **60 requests / key / hour**. Successful responses include
`X-RateLimit-Limit`, `X-RateLimit-Remaining`, and `X-RateLimit-Reset`. A `429` includes
`Retry-After` (plain-text body). When Upstash Redis is configured, limiting uses Upstash;
if Upstash is configured but unavailable, this route fails closed with **503**. Without
Upstash, limiting is process-local in-memory (not shared across serverless instances).

## Quick start

1. Create a key in `/admin/social/settings` → **Agent API keys**. Pick social accounts
   and/or enable `blog:read` / `blog:write`. Copy the `gsk_…` value once.
2. Store the key somewhere the agent can read (env var or a local secrets file). Never
   paste it into chats or commits.
3. Fetch this guide (and keep a local copy if useful):

```bash
export GAVEHO=https://www.gaveho.com
export GAVEHO_KEY="<your gsk_ key>"
curl -sS "$GAVEHO/admin/agent.md" -H "Authorization: Bearer $GAVEHO_KEY" -o agent.md
```

4. Social: `GET $GAVEHO/api/agent/social/accounts`, then `POST $GAVEHO/api/agent/social/posts`
   with `mode: "draft"`.
5. Blog: `POST $GAVEHO/api/agent/blog/posts` with `blog:write` on the key.

Base path for JSON APIs: `/api/agent/…`. All agent calls use the same Bearer key.

## What each scope allows

| Capability | How it is granted | Allows |
| --- | --- | --- |
| Social read/write | Account allow-list on the key (or legacy env key → all accounts) | `GET/POST` social accounts & posts, uploads, PATCH/DELETE drafts, insights — only for allowed accounts |
| `blog:read` | Permission checkbox on the key | `GET /api/agent/blog/posts/:id` |
| `blog:write` | Permission checkbox on the key | Create, update drafts, publish; implies `blog:read` |
| This guide | Any valid non-revoked key | `GET /admin/agent.md` (no special scope) |

Notes:

- A key with **no** social accounts and **no** blog scopes can still read this guide, but
  social/blog mutations will fail with `403`.
- The deprecated `SOCIAL_AGENT_API_KEY` env key grants all social accounts and **no** blog
  scopes.
- Missing/unknown/revoked Bearer → `401`. Valid key lacking a blog permission → `403` on
  blog routes only.

<!-- include: agent-social-api.md -->

<!-- include: agent-blog-api.md exclude="Database migration" -->
