import { installNavigation } from './navigation.jsx'
import { applySideTools } from './sidechat/client.jsx'
import { applyConversationLayout } from './sidechat/layout.js'
import { applyCompactionClient } from './compaction/client.jsx'
import React from 'react'
import { apply as applyManager, inject as managerServices } from './manager/client/index.jsx'
import { createSearchClient } from './search/client.js'
import { apply as applyWorkspaceStatus, inject as workspaceStatusServices } from './workspace-status/client.js'
import { apply as applyMessageEdit, inject as messageEditServices } from './message-edit/client.jsx'
import { apply as applyDiagrams, inject as diagramsServices } from './diagrams/client.jsx'
import { apply as applySessionImageExport, inject as sessionImageExportServices } from './session-export/client.jsx'
import { apply as applyInputHistory, inject as inputHistoryServices } from './input-history/client.jsx'
import { apply as applyPermissionControl, inject as permissionControlServices } from './permission-control/client.jsx'
import { apply as applyRequestTrace, inject as requestTraceServices } from './request-trace/client.jsx'
import { applyPerfClient } from './perf/client.js'

const search = createSearchClient(React)
export const inject = [...new Set([...managerServices, ...search.inject, ...workspaceStatusServices, ...messageEditServices, ...diagramsServices, ...sessionImageExportServices, ...inputHistoryServices, ...requestTraceServices])]

export function apply(ctx) {
  applyPerfClient(ctx)
  applyConversationLayout(ctx)
  applyManager(ctx, search)
  ctx.inject(['sessions', 'slots', 'conversation', 'uiWorkspace', 'sidebarRight', 'workspaces'], applySideTools)
  const navigation = installNavigation(ctx)
  search.apply(ctx, navigation)
  applyWorkspaceStatus(ctx)
  applyMessageEdit(ctx)
  applyDiagrams(ctx)
  applySessionImageExport(ctx)
  applyInputHistory(ctx)
  applyRequestTrace(ctx)
  ctx.inject(permissionControlServices, applyPermissionControl)
  ctx.inject(['slots', 'remote', 'remote.commands', 'sessions'], applyCompactionClient)
}
