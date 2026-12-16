import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { newPassword, setPassword } from '../tools/set-password.mjs'
import { verifyPassword } from '../directory.js'

test('set-password: resets an account, or creates an admin, keeping everything else in the file', async () => {
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'comms-pw-')), 'directory.json')
  fs.writeFileSync(file, JSON.stringify({ users: [{ id: 'u1', username: 'Admin', admin: false, disabled: true, passwordHash: 'x', groups: ['g'] }], channels: [{ id: 'c1' }] }))
  const pw = newPassword()
  assert.match(pw, /^[abcdefhjkmnprstuvwx2-8]{4}(-[abcdefhjkmnprstuvwx2-8]{4}){3}$/)
  assert.equal(setPassword(file, 'admin', pw), 'Admin')
  let d = JSON.parse(fs.readFileSync(file, 'utf8'))
  assert.equal(await verifyPassword(pw, d.users[0].passwordHash), true)
  assert.deepEqual([d.users[0].admin, d.users[0].disabled, d.users[0].groups, d.channels], [true, false, ['g'], [{ id: 'c1' }]])
  setPassword(file, 'rescue', 'other-password')
  d = JSON.parse(fs.readFileSync(file, 'utf8'))
  assert.equal(d.users.length, 2); assert.equal(d.users[1].admin, true)
})
