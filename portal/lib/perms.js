'use strict'
// What a portal account may see and do. An account holds a list of these; the Access presets are just common lists.
// The owner password (and an account holding every permission) can do everything.

const PERMS = [
  // key                 section     label                                  what it covers
  ['video.view',        'Video',    'Watch streams and the wall',           'Streams, Wall, thumbnails and live previews'],
  ['video.links',       'Video',    'Share web links',                      'Create and end links that let people outside watch a stream'],
  ['video.recordings',  'Video',    'Recordings',                           'Play recordings, cut, download and delete clips'],
  ['video.decoders',    'Video',    'Route decoders',                       'See decoders and choose what each one plays'],
  ['comms.admin',       'Comms',    'Run Comms',                            'Channels, groups, Comms users, all-call and the backup server'],
  ['remote.use',        'Remote',   'Remote access',                        'The Remote access section'],
  ['admin.encoders',    'Admin',    'Encoder control and schedules',        'Start and stop encoders, change their settings, schedules'],
  ['admin.settings',    'Admin',    'Settings and monitoring',              'Portal settings, alerts and monitoring'],
  ['admin.updates',     'Admin',    'Software updates',                     'Publish, roll out and roll back app versions'],
  ['admin.servers',     'Admin',    'Servers',                              'Server health, restarts, capacity test, media server pairing'],
  ['admin.activity',    'Admin',    'Activity log',                         'The activity log and every web link'],
  ['admin.accounts',    'Admin',    'Accounts and permissions',             'Create accounts, set passwords and permissions, import accounts'],
].map(([key, section, label, hint]) => ({ key, section, label, hint }))

const ALL = PERMS.map(p => p.key)
const KNOWN = new Set(ALL)

const PRESETS = {
  viewer: ['video.view'],
  operator: ['video.view', 'video.links', 'video.recordings', 'video.decoders', 'admin.encoders'],
  comms: ['video.view', 'comms.admin'],
  admin: ALL,
}
const PRESET_LABELS = { viewer: 'Viewer', operator: 'Operator', comms: 'Comms operator', admin: 'Admin (everything)' }

// What an account could do before permissions existed: 'admin' everything; 'user' the video side (the Admin area
// needed the owner password). The shared portal password keeps that same video access.
const LEGACY_USER = ['video.view', 'video.links', 'video.recordings', 'video.decoders', 'remote.use']
const SHARED = LEGACY_USER

function clean(list) {
  if (!Array.isArray(list)) throw new Error('permissions must be a list')
  const out = [...new Set(list.map(String))].filter(k => KNOWN.has(k))
  if (out.some(k => k.startsWith('video.'))) out.push('video.view')   // links, recordings and decoders all start from seeing the streams
  return ALL.filter(k => out.includes(k))   // a stable order
}

function permsOf(u) {
  if (!u) return []
  if (Array.isArray(u.perms)) return u.perms.filter(k => KNOWN.has(k))
  return (u.role || 'admin') === 'admin' ? ALL.slice() : LEGACY_USER.slice()
}

// The preset a list matches exactly, or 'custom'.
function presetOf(list) {
  const s = [...list].sort().join(',')
  for (const [k, v] of Object.entries(PRESETS)) if ([...v].sort().join(',') === s) return k
  return 'custom'
}

module.exports = { PERMS, ALL, PRESETS, PRESET_LABELS, SHARED, LEGACY_USER, clean, permsOf, presetOf }
