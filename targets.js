// Keep aliases round-trippable while protecting reminder tags and line boundaries.
function literal(value) {
  return JSON.stringify(value).replace(/[<>\u007f-\u009f\u061c\u200e\u200f\u2028-\u202e\u2066-\u2069]/gu,
    char => `\\u${char.charCodeAt(0).toString(16).padStart(4, '0')}`)
}

/** Describe only targets the session can name, without probing a transport. */
export function describeTargets(allowed, registered, localAlias) {
  const handles = new Set(registered.map(host => host.handle))
  // The policy rejects all explicit aliases on collision, even for unrelated sessions.
  if (handles.has(localAlias)) return 'Host alias collision found. Exec-host unavailable currently. If needed, please report it to user.'

  const local = allowed.some(host => host.kind === 'local')
  const remoteHandles = new Set(allowed.filter(host => host.kind === 'exec-host')
    .map(host => host.id))
  const remotes = registered.filter(({handle}) => remoteHandles.has(handle))
  if (!local && !remotes.length) return 'No available exec host found.'

  const machines = [
    ...(local ? [{handle: localAlias, displayName: "Local host"}] : []),
    ...remotes
  ]

  return "Exec hosts(full list):\n" + 
          machines.map(({handle, displayName}) => `${literal(handle)}: ${literal(displayName)}`).join("\n") 
}
