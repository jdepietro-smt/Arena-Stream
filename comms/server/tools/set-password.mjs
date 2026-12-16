// Sets a new password for a Comms account from the server console, for when nobody knows an admin password any more.
// Stop the server first (it keeps the accounts in memory and would write the old ones back):
//   systemctl stop arena-comms; node tools/set-password.mjs admin; systemctl start arena-comms
// It prints the new password: letters and digits that cannot be mistaken for each other and type the same on any
// keyboard. The account is also made an enabled administrator. A name that does not exist is created as one.
import fs from 'node:fs'
import path from 'node:path'
import { randomInt, randomBytes } from 'node:crypto'
import { fileURLToPath } from 'node:url'
import { hashPasswordSync } from '../directory.js'

const here = path.dirname(fileURLToPath(import.meta.url))

// Where the server keeps its accounts: COMMS_DATA, as set in the service's env file, or the default.
function dataFile() {
  if (process.env.COMMS_DATA) return process.env.COMMS_DATA
  try {
    const m = fs.readFileSync('/etc/arena-comms/env', 'utf8').match(/^COMMS_DATA=(.*)$/m)
    if (m) return m[1].trim()
  } catch { /* not installed there */ }
  return path.join(here, '..', 'data', 'directory.json')
}

export function newPassword() {
  const abc = 'abcdefhjkmnprstuvwx2345678'   // no i l o q g y z 0 1 9: nothing that looks or types like something else
  const groups = Array.from({ length: 4 }, () => Array.from({ length: 4 }, () => abc[randomInt(abc.length)]).join(''))
  return groups.join('-')
}

export function setPassword(file, username, password) {
  const data = JSON.parse(fs.readFileSync(file, 'utf8'))
  data.users = data.users || []
  let u = data.users.find(x => String(x.username).toLowerCase() === username.toLowerCase())
  if (!u) {
    u = { id: `u_${randomBytes(5).toString('hex')}`, username, name: username, title: 'Admin', groups: [], overrides: {}, admin: true, disabled: false }
    data.users.push(u)
  }
  u.passwordHash = hashPasswordSync(password)
  u.admin = true
  u.disabled = false
  const st = fs.statSync(file)
  const tmp = `${file}.tmp`
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2), { mode: st.mode & 0o777 })
  try { fs.chownSync(tmp, st.uid, st.gid) } catch { /* not root: same owner anyway */ }
  fs.renameSync(tmp, file)
  return u.username
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const name = process.argv[2]
  if (!name) { console.error('usage: node tools/set-password.mjs <username>'); process.exit(1) }
  const file = dataFile()
  if (!fs.existsSync(file)) { console.error(`no accounts file at ${file}`); process.exit(1) }
  const pw = newPassword()
  const who = setPassword(file, name, pw)
  console.log(`\n  Comms account:  ${who}  (administrator)\n  New password:   ${pw}\n\n  Start the server again:  systemctl start arena-comms\n`)
}
