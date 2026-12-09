import { test } from 'node:test'
import assert from 'node:assert/strict'
import { isSocialTabActive } from './social-tab'

test('isSocialTabActive: exact match only', () => {
  assert.equal(isSocialTabActive('/admin/social', '/admin/social'), true)
  assert.equal(isSocialTabActive('/admin/social/settings', '/admin/social'), false)
  assert.equal(isSocialTabActive('/admin/social/settings', '/admin/social/settings'), true)
  assert.equal(isSocialTabActive('/admin/rendimiento', '/admin/rendimiento'), true)
  assert.equal(isSocialTabActive('/admin/social', '/admin/rendimiento'), false)
  assert.equal(isSocialTabActive('/admin/social/', '/admin/social'), false)
})
