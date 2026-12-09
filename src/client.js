import React from 'react'
import { apply as applyManager, inject as managerServices } from './manager/client/index.jsx'
import { createSearchClient } from './search/client.js'
import { apply as applyWorkspaceStatus, inject as workspaceStatusServices } from './workspace-status/client.js'
import { apply as applyMessageEdit, inject as messageEditServices } from './message-edit/client.jsx'
import { applyPerfClient } from './perf/client.js'

const search = createSearchClient(React)
export const inject = [...new Set([...managerServices, ...search.inject, ...workspaceStatusServices, ...messageEditServices])]

export function apply(ctx) {
  applyPerfClient(ctx)
  applyManager(ctx)
  search.apply(ctx)
  applyWorkspaceStatus(ctx)
  applyMessageEdit(ctx)
}
