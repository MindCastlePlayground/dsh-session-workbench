import { applyCompaction, compactionServices } from './compaction/host.js'
import { apply as applyManager, inject as managerServices } from './manager/index.js'
import { apply as applySearch, inject as searchServices, registerSearchTools } from './search/host.js'
import { applyCoordination, coordinationServices } from './coordination/index.js'
import { applyProjects, projectServices } from './projects/index.js'
import { applyMessageEdit, messageEditServices } from './message-edit/host.js'
import { applyDiagrams, diagramsServices } from './diagrams/host.js'
import { applyUpdater, updaterServices } from './updater/host.js'
import { registerTimestampsProjection } from './workspace-status/timestamps-projection.js'

import { registerManagerAgentTools } from './manager/agent-tools.js'
import { requestApproval } from './projects/approval.js'

export const name = 'dsh-session-workbench'
export const inject = [...new Set([...managerServices, ...searchServices])]

export function apply(ctx) {
  registerTimestampsProjection(ctx)
  const moves = applyManager(ctx)
  const search = applySearch(ctx, { deletedSessionIds: moves.deletedSessionIds, readMetadata: moves.searchMetadata })
  ctx.inject(['tools'], (scope) => {
    registerSearchTools(scope, search)
    scope.effect(() => registerManagerAgentTools(scope, moves.routeHandlers, {
      approve: (agent, details, signal) => requestApproval(scope, agent, {
        callId: details.callId, toolName: details.toolName, signal,
        reason: 'Session workbench action: ' + details.action,
        displayReason: { en: [details.action, ...details.sessionIds, details.request.targetPath].filter(Boolean).join(' · ') },
      }),
    }), 'session-workbench: manager tools')
  })
  ctx.inject(coordinationServices, applyCoordination)
  ctx.inject(projectServices, (services) => applyProjects(services, moves))
  // Both features project the same session history. Keep a single deriveMessages wrapper.
  const projection = {}
  ctx.inject(messageEditServices, scope => {
    projection.sync = applyMessageEdit(scope, projection).syncSessionState
    scope.effect(() => () => { delete projection.sync })
  })
  ctx.inject(compactionServices, scope => applyCompaction(scope, projection))
  ctx.inject(diagramsServices, applyDiagrams)
  ctx.inject(updaterServices, applyUpdater)
}
