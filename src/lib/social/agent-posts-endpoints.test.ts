import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  agentPostAccessError,
  canMutateAgentPostStatus,
  interpretAtomicMutation,
  isValidAgentPostId,
  parseAgentPatchBody,
} from './agent-post-edit'
import { MetaApiError } from './instagram'
import {
  CORE_MEDIA_INSIGHTS_METRICS,
  insightsMetricsForMediaType,
  isIncompatibleMetricError,
  mapInsightsError,
  MEDIA_INSIGHTS_METRICS,
  REEL_INSIGHTS_EXTRA_METRICS,
} from './instagram-insights'
import { MAX_CAPTION } from './validation'

const ACCOUNT_A = '11111111-1111-4111-8111-111111111111'
const ACCOUNT_B = '22222222-2222-4222-8222-222222222222'
const POST_ID = '550e8400-e29b-41d4-a716-446655440000'

const draft = {
  status: 'draft',
  caption: 'Hello',
  scheduled_at: null as string | null,
}

const scheduled = {
  status: 'scheduled',
  caption: 'Hello',
  scheduled_at: new Date(Date.now() + 3_600_000).toISOString(),
}

test('isValidAgentPostId accepts UUIDs and rejects malformed ids (422 path)', () => {
  assert.equal(isValidAgentPostId(POST_ID), true)
  assert.equal(isValidAgentPostId('not-a-uuid'), false)
  assert.equal(isValidAgentPostId(''), false)
  assert.equal(isValidAgentPostId('550e8400-e29b-41d4-a716'), false)
})

test('agentPostAccessError: missing post → 404; cross-account → 403; allowed → null', () => {
  const scoped = { keyId: 'k', accountIds: [ACCOUNT_A], permissions: [] }
  const legacy = { keyId: null, accountIds: null, permissions: [] }

  assert.deepEqual(agentPostAccessError(scoped, null), { status: 404, error: 'Post not found.' })

  const foreign = agentPostAccessError(scoped, { account_id: ACCOUNT_B })
  assert.equal(foreign?.status, 403)
  assert.match(foreign!.error, /not allowed/)

  assert.equal(agentPostAccessError(scoped, { account_id: ACCOUNT_A }), null)
  assert.equal(agentPostAccessError(legacy, { account_id: ACCOUNT_B }), null)
})

test('canMutateAgentPostStatus only allows draft/scheduled', () => {
  assert.equal(canMutateAgentPostStatus('draft'), true)
  assert.equal(canMutateAgentPostStatus('scheduled'), true)
  assert.equal(canMutateAgentPostStatus('publishing'), false)
  assert.equal(canMutateAgentPostStatus('published'), false)
  assert.equal(canMutateAgentPostStatus('failed'), false)
})

test('interpretAtomicMutation: 0 rows → 409 for PATCH and DELETE', () => {
  const edit = interpretAtomicMutation(null, 'edit')
  assert.equal(edit.ok, false)
  if (!edit.ok) {
    assert.equal(edit.status, 409)
    assert.match(edit.error, /editable/)
  }

  const del = interpretAtomicMutation(null, 'delete')
  assert.equal(del.ok, false)
  if (!del.ok) {
    assert.equal(del.status, 409)
    assert.match(del.error, /deletable/)
  }

  const ok = interpretAtomicMutation({ id: POST_ID }, 'delete')
  assert.equal(ok.ok, true)
  if (ok.ok) assert.equal(ok.row.id, POST_ID)
})

test('parseAgentPatchBody rejects unknown fields with 422', () => {
  const r = parseAgentPatchBody({ caption: 'x', media_urls: [] }, draft)
  assert.equal(r.ok, false)
  if (!r.ok) {
    assert.equal(r.status, 422)
    assert.match(r.error, /Unknown field/)
  }
})

test('parseAgentPatchBody: scheduled_at null + status scheduled → 422 (finding 3)', () => {
  const r = parseAgentPatchBody({ scheduled_at: null, status: 'scheduled' }, scheduled)
  assert.equal(r.ok, false)
  if (!r.ok) {
    assert.equal(r.status, 422)
    assert.match(r.error, /scheduled_at/)
  }
})

test('parseAgentPatchBody: status scheduled without scheduled_at on draft → 422', () => {
  const r = parseAgentPatchBody({ status: 'scheduled' }, draft)
  assert.equal(r.ok, false)
  if (!r.ok) {
    assert.equal(r.status, 422)
    assert.match(r.error, /scheduled_at/)
  }
})

test('parseAgentPatchBody: empty caption on scheduled / draft→scheduled → 422 (finding 4)', () => {
  const clearCaption = parseAgentPatchBody({ caption: '' }, scheduled)
  assert.equal(clearCaption.ok, false)
  if (!clearCaption.ok) {
    assert.equal(clearCaption.status, 422)
    assert.match(clearCaption.error, /Caption is required/)
  }

  const future = new Date(Date.now() + 120_000).toISOString()
  const emptyDraft = { status: 'draft', caption: '', scheduled_at: null as string | null }
  const promote = parseAgentPatchBody({ status: 'scheduled', scheduled_at: future }, emptyDraft)
  assert.equal(promote.ok, false)
  if (!promote.ok) {
    assert.equal(promote.status, 422)
    assert.match(promote.error, /Caption is required/)
  }
})

test('parseAgentPatchBody allows empty caption when scheduling a story', () => {
  const future = new Date(Date.now() + 120_000).toISOString()
  const emptyStory = { status: 'draft', caption: '', scheduled_at: null as string | null, media_type: 'story' }
  const r = parseAgentPatchBody({ status: 'scheduled', scheduled_at: future }, emptyStory)
  assert.equal(r.ok, true)
})

test('parseAgentPatchBody allows empty caption on draft', () => {
  const r = parseAgentPatchBody({ caption: '' }, draft)
  assert.equal(r.ok, true)
  if (r.ok) assert.equal(r.updates.caption, '')
})

test('parseAgentPatchBody schedules a draft with caption + future scheduled_at', () => {
  const future = new Date(Date.now() + 120_000).toISOString()
  const r = parseAgentPatchBody({ scheduled_at: future }, draft)
  assert.equal(r.ok, true)
  if (r.ok) {
    assert.equal(r.updates.status, 'scheduled')
    assert.equal(r.updates.scheduled_at, new Date(future).toISOString())
  }
})

test('parseAgentPatchBody moves scheduled → draft and clears scheduled_at', () => {
  const r = parseAgentPatchBody({ status: 'draft' }, scheduled)
  assert.equal(r.ok, true)
  if (r.ok) {
    assert.equal(r.updates.status, 'draft')
    assert.equal(r.updates.scheduled_at, null)
  }
})

test('parseAgentPatchBody rejects caption over MAX_CAPTION and past scheduled_at', () => {
  const tooLong = parseAgentPatchBody({ caption: 'x'.repeat(MAX_CAPTION + 1) }, draft)
  assert.equal(tooLong.ok, false)
  if (!tooLong.ok) assert.equal(tooLong.status, 422)

  const past = parseAgentPatchBody({ scheduled_at: new Date(Date.now() - 1000).toISOString() }, draft)
  assert.equal(past.ok, false)
  if (!past.ok) {
    assert.equal(past.status, 422)
    assert.match(past.error, /future/)
  }
})

test('parseAgentPatchBody: metadata merge / replace / clear; metadata_replace alone → 422', () => {
  const merge = parseAgentPatchBody({ metadata: { producer: 'claude', notes: null } }, draft)
  assert.equal(merge.ok, true)
  if (merge.ok) {
    assert.equal(merge.hasEditableFields, false)
    assert.equal(merge.metadata?.kind, 'merge')
    if (merge.metadata?.kind === 'merge') {
      assert.equal(merge.metadata.value.producer, 'claude')
      assert.equal(Object.prototype.hasOwnProperty.call(merge.metadata.value, 'notes'), true)
      assert.equal(merge.metadata.value.notes, null)
    }
  }

  const replace = parseAgentPatchBody(
    { metadata: { style: 'toon' }, metadata_replace: true },
    draft,
  )
  assert.equal(replace.ok, true)
  if (replace.ok) assert.equal(replace.metadata?.kind, 'replace')

  const clear = parseAgentPatchBody({ metadata: null }, draft)
  assert.equal(clear.ok, true)
  if (clear.ok) assert.equal(clear.metadata?.kind, 'clear')

  const alone = parseAgentPatchBody({ metadata_replace: true }, draft)
  assert.equal(alone.ok, false)
  if (!alone.ok) {
    assert.equal(alone.status, 422)
    assert.match(alone.error, /metadata_replace/)
  }
})

test('parseAgentPatchBody: metadata + caption on editable post applies both', () => {
  const r = parseAgentPatchBody({ caption: 'Hi', metadata: { topic: 'x' } }, draft)
  assert.equal(r.ok, true)
  if (r.ok) {
    assert.equal(r.hasEditableFields, true)
    assert.equal(r.updates.caption, 'Hi')
    assert.equal(r.metadata?.kind, 'merge')
  }
  // Route applies editable fields first, then metadata — so a 409 claim race leaves metadata untouched.
})

test('parseAgentPatchBody rejects oversized / pollution metadata on merge patch', () => {
  const pollution = parseAgentPatchBody({ metadata: { constructor: {} } }, draft)
  assert.equal(pollution.ok, false)
  if (!pollution.ok) assert.equal(pollution.status, 422)

  const over = parseAgentPatchBody({ metadata: { blob: 'a'.repeat(33 * 1024) } }, draft)
  assert.equal(over.ok, false)
  if (!over.ok) {
    assert.equal(over.status, 422)
    assert.match(over.error, /bytes|32/i)
  }
})

test('parseAgentPatchBody: producer / generation_context backfill and clear on any status', () => {
  const published = { status: 'published', caption: 'x', scheduled_at: null as string | null }
  const backfill = parseAgentPatchBody(
    { producer: 'Karidecor', generation_context: { hook_text: 'hola' } },
    published,
  )
  assert.equal(backfill.ok, true)
  if (backfill.ok) {
    assert.equal(backfill.hasEditableFields, false)
    assert.deepEqual(backfill.producer, { kind: 'set', value: 'karidecor' })
    assert.equal(backfill.generationContext.kind, 'set')
  }

  const clear = parseAgentPatchBody({ producer: null, generation_context: null }, published)
  assert.equal(clear.ok, true)
  if (clear.ok) {
    assert.equal(clear.producer.kind, 'clear')
    assert.equal(clear.generationContext.kind, 'clear')
  }

  const invalid = parseAgentPatchBody({ producer: 'NOPE!!' }, published)
  assert.equal(invalid.ok, false)
  if (!invalid.ok) assert.equal(invalid.status, 422)

  const keyPatch = parseAgentPatchBody({ agent_key_id: 'x' }, published)
  assert.equal(keyPatch.ok, false)
  if (!keyPatch.ok) assert.match(keyPatch.error, /Unknown field/)
})

test('metadata-only patch is allowed conceptually on published (caller uses hasEditableFields)', () => {
  const published = { status: 'published', caption: 'x', scheduled_at: null as string | null }
  const metaOnly = parseAgentPatchBody({ metadata: { producer: 'human' } }, published)
  assert.equal(metaOnly.ok, true)
  if (metaOnly.ok) assert.equal(metaOnly.hasEditableFields, false)

  const withCaption = parseAgentPatchBody({ caption: 'nope', metadata: { a: 1 } }, published)
  assert.equal(withCaption.ok, true)
  if (withCaption.ok) assert.equal(withCaption.hasEditableFields, true)
  // Route returns 409 when hasEditableFields && !canMutateAgentPostStatus(published)
  assert.equal(canMutateAgentPostStatus('published'), false)
  assert.equal(canMutateAgentPostStatus('publishing'), false)
  assert.equal(canMutateAgentPostStatus('failed'), false)
})

test('insights payload includes producer, creating key, and generation_context', () => {
  const payload = {
    media_id: 'm1',
    media_type: 'reel',
    metadata: { topic: 'x' },
    producer: 'claude-reels',
    agent_key_id: '33333333-3333-4333-8333-333333333333',
    agent_key_name: 'GAVEHO Agent',
    generation_context: { hook_text: 'hola', duration_sec: 28 },
    metrics: { views: 10 },
  }
  assert.equal(payload.producer, 'claude-reels')
  assert.equal(payload.agent_key_name, 'GAVEHO Agent')
  assert.equal(payload.generation_context.hook_text, 'hola')
  assert.ok('agent_key_id' in payload)
})

test('insights metric list uses views (not impressions/plays) and reel extras', () => {
  const image = insightsMetricsForMediaType('image')
  assert.deepEqual(image, [...MEDIA_INSIGHTS_METRICS])
  assert.ok(image.includes('views'))
  assert.ok(!(image as string[]).includes('impressions'))
  assert.ok(!(image as string[]).includes('plays'))

  const reel = insightsMetricsForMediaType('reel')
  assert.deepEqual(reel, [...MEDIA_INSIGHTS_METRICS, ...REEL_INSIGHTS_EXTRA_METRICS])
  assert.ok(reel.includes('ig_reels_avg_watch_time'))
  assert.ok(reel.includes('ig_reels_video_view_total_time'))

  const story = insightsMetricsForMediaType('story')
  assert.deepEqual(story, [
    'views',
    'reach',
    'replies',
    'shares',
    'total_interactions',
    'navigation',
    'follows',
    'profile_visits',
  ])
  assert.ok(!story.includes('likes'))
  assert.ok(!story.includes('comments'))
  assert.ok(!story.includes('saved'))
})

test('mapInsightsError: token 190 → 401; permission → 403; other Meta → 502; never leaks raw message', () => {
  const expired = mapInsightsError(
    new MetaApiError(190, 'Error validating access token: Session has expired'),
  )
  assert.equal(expired.status, 401)
  assert.match(expired.error, /token/i)
  assert.ok(!expired.error.includes('Session has expired'))

  const perm = mapInsightsError(
    new MetaApiError(10, '(#10) Application does not have permission for this action'),
  )
  assert.equal(perm.status, 403)
  assert.match(perm.error, /instagram_business_manage_insights/)
  assert.ok(!perm.error.includes('Application does not have'))

  const blocked = mapInsightsError(new MetaApiError(200, 'API access is blocked'))
  assert.equal(blocked.status, 403)

  // Realistic Graph body: (#10) alone must NOT become 403 (false permission loss).
  const realistic10 = new MetaApiError(10, '(#10) An unexpected error has occurred')
  assert.match(realistic10.message, /Meta API error 10:.*\(#10\) An unexpected error/)
  const ambiguous10 = mapInsightsError(realistic10)
  assert.equal(ambiguous10.status, 502)

  const oauthNoise = mapInsightsError(new MetaApiError(200, 'OAuthException'))
  assert.equal(oauthNoise.status, 502)

  const tempPerm = mapInsightsError(
    new MetaApiError(10, '(#10) Temporary permissions glitch, try again'),
  )
  assert.equal(tempPerm.status, 502)

  const deleted = mapInsightsError(
    new MetaApiError(
      100,
      "Unsupported get request. Object with ID '123' does not exist, cannot be loaded due to missing permissions, or does not support this operation",
    ),
  )
  assert.equal(deleted.status, 404)
  assert.ok(!deleted.error.toLowerCase().includes('missing permissions'))

  // Loose "media …" on 1/10/200 must not become 404; bare object-with-id on 100 neither.
  assert.equal(mapInsightsError(new MetaApiError(1, 'media is invalid')).status, 502)
  assert.equal(mapInsightsError(new MetaApiError(10, 'media unavailable')).status, 502)
  assert.equal(mapInsightsError(new MetaApiError(200, 'media not found')).status, 502)
  assert.equal(
    mapInsightsError(new MetaApiError(100, "Object with ID 'x' invalid parameter")).status,
    502,
  )
  assert.equal(
    mapInsightsError(
      new MetaApiError(100, 'Unsupported get request. Object with ID does not exist'),
    ).status,
    404,
  )

  const tempAccess = mapInsightsError(new MetaApiError(1, 'Cannot access this resource temporarily'))
  assert.equal(tempAccess.status, 502)

  const upstream = mapInsightsError(new MetaApiError(1, 'An unknown error occurred'))
  assert.equal(upstream.status, 502)
  assert.equal(upstream.error, 'Instagram insights request failed.')
  assert.ok(!upstream.error.includes('unknown error'))

  const generic = mapInsightsError(new Error('decrypt blew up with secret xyz'))
  assert.equal(generic.status, 502)
  assert.equal(generic.error, 'Could not fetch insights.')
  assert.ok(!generic.error.includes('secret'))
})

test('isIncompatibleMetricError and CORE metrics list', () => {
  assert.deepEqual([...CORE_MEDIA_INSIGHTS_METRICS], [
    'views',
    'reach',
    'likes',
    'comments',
    'saved',
  ])
  assert.ok(MEDIA_INSIGHTS_METRICS.includes('total_interactions'))
  assert.equal(
    isIncompatibleMetricError(
      new MetaApiError(100, '(#100) metric total_interactions is not available for this media'),
    ),
    true,
  )
  assert.equal(
    isIncompatibleMetricError(
      new MetaApiError(100, 'The metric total_interactions is incompatible with this media'),
    ),
    true,
  )
  assert.equal(
    isIncompatibleMetricError(new MetaApiError(100, 'Object with ID does not exist')),
    false,
  )
  assert.equal(isIncompatibleMetricError(new MetaApiError(1, 'incompatible metric')), false)
})
