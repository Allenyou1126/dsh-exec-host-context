import { describeTargets } from './targets.js'

export const name = 'dsh-exec-host-context'
export const inject = ['systemPrompt', 'execHosts', 'execHostPolicy']

/** DSH owns this scoped registration, snapshot admission and replay. */
export function apply(ctx) {
  ctx.systemPrompt.context({
    name: 'exec-host-context:targets',
    order: ctx.systemPrompt.getContextOrder('WORKING_DIRECTORY') + 2,
    required: true,
    interpolate: false,
    text({ session }) {
      if (!session) return ''
      try {
        const policy = ctx.execHostPolicy
        return describeTargets(policy.allowedHosts(session), ctx.execHosts.list(), policy.localAlias)
      } catch {
        // Never leak connection details from errors or leave an earlier list authoritative.
        return 'Error occured getting exec-host lists. Report it to user.'
      }
    },
  })
}
