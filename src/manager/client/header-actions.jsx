/**
 * Current-conversation header controls (`conversation.session.header.actions` + title anchors):
 * - Pin button docked to the left of the session title (accent highlight when pinned)
 * - Inline click-to-rename control on the session title breadcrumb element (icon-only trigger with zero hover layout shift)
 * - Compact metadata & action toolbar grouped by functional affinity:
 *   1) Identity & Footprint: interactive Session ID prefix pill (hover shows full ID, click copies w/ floating toast) + storage size badge
 *   2) State & Navigation: Read / Unread toggle + GPS locate button
 *   3) Organization: Move Workspace popover + Archive / Unarchive toggle
 *   4) Destructive: red Delete button requiring two clicks (1st click arms `?` state, 2nd click moves to recycle bin)
 */

import React, { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import {
  computeRevealScrollTop,
  formatStorageBytes,
  isActiveSessionArchiveRefusal,
  pathTail,
  resolveWorkspaceChainForSession,
  sameWorkspacePath,
  splitSessionIdPrefix,
} from './logic.js'
import { openSessionImageExport } from '../../session-export/client.jsx'

const HEADER_SLOT = Object.freeze({
  NAME: 'conversation.session.header.actions',
  ID: 'dsm-session-header-actions',
  ORDER: 20,
  STYLE_KEY: 'header-actions',
})

const HEADER_ATTRS = Object.freeze({
  REVEAL: 'data-dsm-reveal',
  PIN_HOST: 'data-dsm-hdr-pin-host',
  RENAME_HOST: 'data-dsm-hdr-rename-host',
  RENAME_EDITING: 'data-dsm-editing',
  TITLE_CLUSTER: 'data-dsm-hdr-cluster',
  TITLE_CLUSTER_ANCESTOR: 'data-dsm-hdr-cluster-ancestor',
  TITLE_NAV: 'data-dsm-hdr-nav',
  TITLE_SLOT_HOST: 'data-dsm-hdr-slot-host',
  TITLE_SCOPE: 'data-dsm-title-scope',
  TITLE_TEXT: 'data-dsm-hdr-title',
  TITLE_TIP_OWNED: 'data-dsm-hdr-title-tip',
  TITLE_EDITABLE: 'data-dsm-title-editable',
  TITLE_HIDDEN: 'data-dsm-title-hidden',
  SIDEBAR_COLLAPSED: 'data-sidebar-collapsed',
  SIDEBAR_SCROLLPORT: '[data-sidebar-scrollport]',
  SIDEBAR_LIST_AREA: '[data-sidebar-list-area]',
  SIDEBAR_HEADER: '[data-sidebar-workspace-header]',
  SIDEBAR_OPENER: '[data-sidebar-opener]',
  SIDEBAR_TOGGLE: '[data-sidebar-toggle]',
  WORKSPACES_TAB: '#dswb-tab-workspaces',
  VIEW_ATTR: 'data-dswb-view',
  VIEW_MESSAGES: 'messages',
  HIDDEN_ATTR: 'data-dsm-hidden',
  ENSURE_WORKSPACES_EVENT: 'dswb:ensure-workspaces-view',
})

const MENU_IDS = Object.freeze({
  RENAME: 'session.rename/rename',
})

const POPOVER_KIND = Object.freeze({
  MOVE: 'move',
})

const TIMING = Object.freeze({
  SIDEBAR_OPEN_MAX_FRAMES: 24,
  MAX_OVERFLOW_STEPS: 40,
  STALL_LIMIT: 2,
  HIGHLIGHT_MS: 1600,
  STICKY_CLEARANCE_PX: 44,
  COPIED_FEEDBACK_MS: 2200,
  DELETE_ARM_TIMEOUT_MS: 4500,
  POPOVER_MARGIN_PX: 8,
  POPOVER_GAP_PX: 6,
})

const COPY = Object.freeze({
  zh: {
    groupLabel: '当前会话快捷操作',
    unreadLabel: '标为未读 (Ctrl+Shift+U)',
    readLabel: '标为已读 (Ctrl+Shift+U)',
    unreadManualLabel: '标记未读',
    readManualLabel: '标记已读',
    unreadUnavailable: '当前环境暂不支持切换未读状态',
    unreadFailed: '切换未读状态失败',
    pinLabel: '置顶会话',
    unpinLabel: '取消置顶会话',
    pinArchivedDisabled: '已归档会话无法置顶，取消归档后可置顶',
    pinUnavailable: '当前环境暂不支持置顶会话',
    pinNoAccess: '当前权限不允许置顶或取消置顶此会话',
    pinFailed: '置顶失败，请稍后重试',
    unpinFailed: '取消置顶失败，请稍后重试',
    renameButtonTooltip: '重命名会话 (Ctrl+Alt+G)',
    renameSaveTooltip: '保存重命名 (Enter)',
    renameSaveDisabledTooltip: '修改标题后保存',
    renameCancelTooltip: '取消重命名 (Esc)',
    renameInputLabel: '会话标题',
    renamePlaceholder: '输入会话名称',
    renameNoAccess: '当前权限不允许重命名此会话',
    renameUnavailable: '当前环境暂不支持重命名会话',
    renameFailed: '重命名失败，请稍后重试',
    refreshTitleLabel: '重新生成会话标题',
    refreshTitleUnavailable: '当前环境暂不支持自动生成会话标题',
    refreshTitleSuccess: '已重新生成会话标题',
    refreshTitleFailed: '重新生成标题失败，请稍后重试',
    sessionIdHoverHint: '点击复制 Session ID',
    copiedToast: '已复制 Session ID',
    copyIdFailed: '复制 Session ID 失败',
    storageTitlePrefix: '会话日志占用存储空间：',
    revealLabel: '在侧栏中定位当前会话',
    revealTrashed: '该会话已移入回收站，未在侧栏显示',
    revealSubagent: '子智能体对话不在常规侧栏列表中',
    revealArchivedHidden: '当前会话已归档且侧栏未显示已归档项，可在侧栏视图选项中开启显示',
    revealMissing: '未在当前侧栏列表中找到该会话',
    revealSidebarClosed: '无法展开侧栏，请手动打开左侧栏查看',
    archiveLabel: '归档会话 (Ctrl+Shift+A)',
    unarchiveLabel: '取消归档会话',
    archiveUnavailable: '当前环境暂不支持归档会话',
    archiveNoAccess: '当前权限不允许修改此会话的归档状态',
    archivedToast: '会话已归档',
    stoppedArchivedToast: '已停止运行并归档会话',
    undoArchive: '撤销',
    unarchivedToast: '已取消归档',
    archiveActivePrompt: '当前会话仍有运行中的任务，需先停止后才能归档',
    stopAndArchive: '停止并归档',
    archiveFailed: '归档失败',
    unarchiveFailed: '取消归档失败',
    moveLabel: '移动会话',
    moveMenuLabel: '选择目标工作区',
    moveLoading: '正在加载工作区…',
    moveEmpty: '暂无可用工作区',
    moveCurrentBadge: '当前',
    moveCurrentTitle: '会话已在该工作区中',
    moveUnavailable: '当前环境暂不支持移动会话',
    moveLoadFailed: '加载工作区失败',
    deleteLabel: '删除会话',
    deleteArmLabel: '再次点击确认删除（移入回收站）',
    deleteUnavailable: '当前环境暂不支持删除会话',
    exportImageLabel: '将会话导出为图片',
  },
  en: {
    groupLabel: 'Session actions',
    unreadLabel: 'Mark as unread (Ctrl+Shift+U)',
    readLabel: 'Mark as read (Ctrl+Shift+U)',
    unreadManualLabel: 'Mark unread',
    readManualLabel: 'Mark read',
    unreadUnavailable: 'Unread toggle is unavailable in this environment',
    unreadFailed: 'Could not update read state',
    pinLabel: 'Pin session',
    unpinLabel: 'Unpin session',
    pinArchivedDisabled: 'Archived sessions cannot be pinned',
    pinUnavailable: 'Pinning is unavailable in this environment',
    pinNoAccess: 'Permission denied to pin or unpin this session',
    pinFailed: 'Could not pin session. Try again later.',
    unpinFailed: 'Could not unpin session. Try again later.',
    renameButtonTooltip: 'Rename session (Ctrl+Alt+G)',
    renameSaveTooltip: 'Save rename (Enter)',
    renameSaveDisabledTooltip: 'Edit title to save',
    renameCancelTooltip: 'Cancel rename (Esc)',
    renameInputLabel: 'Session title',
    renamePlaceholder: 'Session name',
    renameNoAccess: 'Permission denied to rename this session',
    renameUnavailable: 'Renaming is unavailable in this environment',
    renameFailed: 'Could not rename session',
    refreshTitleLabel: 'Regenerate session title',
    refreshTitleUnavailable: 'Automatic title regeneration is unavailable in this environment',
    refreshTitleSuccess: 'Session title regenerated',
    refreshTitleFailed: 'Could not regenerate session title',
    sessionIdHoverHint: 'Click to copy Session ID',
    copiedToast: 'Session ID copied',
    copyIdFailed: 'Could not copy Session ID',
    storageTitlePrefix: 'Session storage size: ',
    revealLabel: 'Locate session in sidebar',
    exportImageLabel: 'Export session as image',
    revealTrashed: 'This session is in Trash and hidden from the sidebar',
    revealSubagent: 'Subagent conversations are omitted from the standard sidebar list',
    revealArchivedHidden: 'Session is archived and hidden by the sidebar filter. Enable "Show archived" in sidebar options.',
    revealMissing: 'Could not find this session in the sidebar',
    revealSidebarClosed: 'Could not open the sidebar automatically',
    archiveLabel: 'Archive session (Ctrl+Shift+A)',
    unarchiveLabel: 'Unarchive session',
    archiveUnavailable: 'Archiving is unavailable in this environment',
    archiveNoAccess: 'Permission denied to archive or unarchive this session',
    archivedToast: 'Session archived',
    stoppedArchivedToast: 'Stopped activity and archived session',
    undoArchive: 'Undo',
    unarchivedToast: 'Session unarchived',
    archiveActivePrompt: 'This session still has active work running. Stop it to archive.',
    stopAndArchive: 'Stop & archive',
    archiveFailed: 'Could not archive session',
    unarchiveFailed: 'Could not unarchive session',
    moveLabel: 'Move session',
    moveMenuLabel: 'Select target workspace',
    moveLoading: 'Loading workspaces…',
    moveEmpty: 'No workspaces available',
    moveCurrentBadge: 'Current',
    moveCurrentTitle: 'Session is already in this workspace',
    moveUnavailable: 'Moving sessions is unavailable in this environment',
    moveLoadFailed: 'Could not load workspaces',
    deleteLabel: 'Delete session',
    deleteArmLabel: 'Click again to confirm deletion (moves to Trash)',
    deleteUnavailable: 'Deleting sessions is unavailable in this environment',
  },
})

function activeLanguage() {
  if (typeof document !== 'undefined') {
    const lang = document.documentElement?.lang
    if (typeof lang === 'string' && lang) return /^zh/i.test(lang) ? 'zh' : 'en'
  }
  if (typeof navigator !== 'undefined' && typeof navigator.language === 'string') {
    return /^zh/i.test(navigator.language) ? 'zh' : 'en'
  }
  return 'zh'
}

const HEADER_ACTIONS_CSS = `
[${HEADER_ATTRS.TITLE_HIDDEN}="true"]{display:none!important}
[${HEADER_ATTRS.TITLE_CLUSTER_ANCESTOR}="true"]{min-width:0!important;max-width:none!important}
[${HEADER_ATTRS.TITLE_CLUSTER}="true"]{min-width:0!important;max-width:none!important}
[${HEADER_ATTRS.TITLE_NAV}="true"]{flex:0 1 auto!important;min-width:0!important;max-width:none!important}
[${HEADER_ATTRS.TITLE_SLOT_HOST}="true"]{flex:none!important}
[${HEADER_ATTRS.TITLE_SCOPE}="true"]:not([${HEADER_ATTRS.TITLE_NAV}="true"]){display:inline-flex!important;align-items:center;flex:0 1 auto!important;min-width:0!important;max-width:none!important}
[${HEADER_ATTRS.TITLE_SCOPE}="true"] :has(>[${HEADER_ATTRS.TITLE_TEXT}="true"]){display:inline-flex!important;align-items:center;flex:0 1 auto!important;min-width:0!important;max-width:none!important}
[${HEADER_ATTRS.TITLE_TEXT}="true"]{flex:0 1 auto!important;min-width:0!important;max-width:none!important;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
[${HEADER_ATTRS.PIN_HOST}]{display:inline-flex;align-items:center;flex:none;margin-right:-4px;-webkit-app-region:no-drag}
[${HEADER_ATTRS.RENAME_HOST}]{display:inline-flex;align-items:center;flex:0 0 auto;min-width:0;max-width:100%;margin-left:4px;vertical-align:middle;-webkit-app-region:no-drag}
[${HEADER_ATTRS.RENAME_HOST}][${HEADER_ATTRS.RENAME_EDITING}="true"]{flex:0 1 auto;margin-left:0}
[${HEADER_ATTRS.TITLE_EDITABLE}="true"]{-webkit-app-region:no-drag;cursor:text}
.dsm-hdr-pin,.dsm-hdr-rename-trigger,.dsm-hdr-rename-btn,.dsm-hdr-rename-cancel,.dsm-hdr-act{appearance:none;box-sizing:border-box;display:inline-flex;align-items:center;justify-content:center;padding:0;border:0;background:transparent;font:inherit;line-height:1;cursor:pointer;flex:none;transition:background-color 140ms ease,color 140ms ease,box-shadow 140ms ease,opacity 140ms ease,transform 80ms ease}
@media (hover:hover){.dsm-hdr-pin:hover:not(:disabled),.dsm-hdr-rename-trigger:hover:not(:disabled),.dsm-hdr-rename-btn:hover:not(:disabled),.dsm-hdr-rename-cancel:hover:not(:disabled),.dsm-hdr-act:hover:not(:disabled){background:var(--dsw-alias-interactive-bg-hover);color:var(--dsw-alias-label-primary)}.dsm-hdr-rename-trigger:hover:not(:disabled){opacity:1}}
.dsm-hdr-pin:active:not(:disabled),.dsm-hdr-rename-trigger:active:not(:disabled),.dsm-hdr-rename-btn:active:not(:disabled),.dsm-hdr-rename-cancel:active:not(:disabled),.dsm-hdr-act:active:not(:disabled){background:var(--dsw-alias-interactive-bg-active,var(--dsw-alias-interactive-bg-hover));transform:scale(.95)}
.dsm-hdr-pin:focus-visible,.dsm-hdr-rename-trigger:focus-visible,.dsm-hdr-rename-btn:focus-visible,.dsm-hdr-rename-cancel:focus-visible,.dsm-hdr-act:focus-visible{outline:var(--dsw-focus-ring-width,2px) solid var(--dsw-focus-ring-color,var(--dsw-alias-state-business-primary,#4f6ef7));outline-offset:1px}
.dsm-hdr-pin:disabled,.dsm-hdr-rename-trigger:disabled,.dsm-hdr-rename-btn:disabled,.dsm-hdr-rename-cancel:disabled,.dsm-hdr-act:disabled{opacity:.4;cursor:not-allowed}
.dsm-hdr-rename-trigger svg,.dsm-hdr-rename-btn svg,.dsm-hdr-rename-cancel svg,.dsm-hdr-act svg{flex:none;display:block}
.dsm-hdr-pin{width:28px;height:28px;border-radius:var(--dsw-radius-sm,8px);color:var(--dsw-alias-label-tertiary,var(--dsw-alias-label-secondary));-webkit-app-region:no-drag}
.dsm-hdr-pin--active{color:var(--dsw-alias-state-business-primary,var(--dsw-static-deepseek-450,#4f6ef7));background:color-mix(in srgb,var(--dsw-alias-state-business-primary,var(--dsw-static-deepseek-450,#4f6ef7)) 15%,transparent);box-shadow:inset 0 0 0 var(--dsh-hairline-width,.5px) color-mix(in srgb,var(--dsw-alias-state-business-primary,var(--dsw-static-deepseek-450,#4f6ef7)) 38%,transparent)}
@media (hover:hover){.dsm-hdr-pin--active:hover:not(:disabled){color:var(--dsw-alias-state-business-primary,var(--dsw-static-deepseek-450,#4f6ef7));background:color-mix(in srgb,var(--dsw-alias-state-business-primary,var(--dsw-static-deepseek-450,#4f6ef7)) 23%,transparent);box-shadow:inset 0 0 0 var(--dsh-hairline-width,.5px) color-mix(in srgb,var(--dsw-alias-state-business-primary,var(--dsw-static-deepseek-450,#4f6ef7)) 52%,transparent)}}
.dsm-hdr-rename-trigger{width:28px;height:28px;border-radius:var(--dsw-radius-sm,8px);color:var(--dsw-alias-label-tertiary,var(--dsw-alias-label-secondary));opacity:.72;-webkit-app-region:no-drag}
.dsm-hdr-rename-trigger--hover{opacity:1;color:var(--dsw-alias-label-secondary)}
.dsm-hdr-rename-trigger:focus-visible{opacity:1}
.dsm-hdr-rename-bar{display:inline-flex;align-items:center;gap:2px;height:32px;max-width:min(760px,62vw,100%);padding:0 3px 0 9px;box-sizing:border-box;border-radius:var(--dsw-radius-sm,8px);border:0;background:var(--dsw-alias-bg-layer-1);box-shadow:inset 0 0 0 var(--dsh-hairline-width,.5px) var(--dsw-alias-border-l3),0 1px 4px rgb(0 0 0/.08);-webkit-app-region:no-drag;transition:box-shadow 140ms ease,background-color 140ms ease}
.dsm-hdr-rename-bar--focus{box-shadow:inset 0 0 0 1.5px var(--dsw-alias-state-business-primary,#4f6ef7),0 0 0 2px color-mix(in srgb,var(--dsw-alias-state-business-primary,#4f6ef7) 16%,transparent)}
.dsm-hdr-rename-input{appearance:none;min-width:56px;max-width:min(680px,56vw);height:24px;padding:0 4px 0 0;margin:0;border:0;outline:none;background:transparent;color:var(--dsw-alias-label-primary);font:inherit;font-size:14px;font-weight:500;line-height:22px;flex:1 1 auto}
.dsm-hdr-rename-input::placeholder{color:var(--dsw-alias-label-tertiary);font-weight:400}
.dsm-hdr-rename-btn{width:26px;height:26px;border-radius:6px;color:var(--dsw-alias-label-secondary)}
.dsm-hdr-rename-btn--save{background:var(--dsw-alias-state-business-primary,#4f6ef7);color:var(--dsw-alias-label-on-color,#fff)}
@media (hover:hover){.dsm-hdr-rename-btn--save:hover:not(:disabled){background:color-mix(in srgb,var(--dsw-alias-state-business-primary,#4f6ef7) 90%,black);color:var(--dsw-alias-label-on-color,#fff)}}
.dsm-hdr-rename-cancel{width:26px;height:26px;border-radius:6px;color:var(--dsw-alias-label-tertiary)}
.dsm-hdr-shell{display:inline-flex;align-items:center;gap:6px;flex:none;-webkit-app-region:no-drag}
.dsm-hdr-meta{display:inline-flex;align-items:center;gap:4px;flex:none;-webkit-app-region:no-drag}
.dsm-hdr-acts{display:inline-flex;align-items:center;height:32px;padding:0;gap:2px;box-sizing:border-box;flex:none;border:0;background:transparent;-webkit-app-region:no-drag}
.dsm-hdr-idchip{appearance:none;box-sizing:border-box;position:relative;display:inline-flex;align-items:center;gap:3.5px;height:28px;max-width:104px;padding:0 6px;border:0;border-radius:var(--dsw-radius-sm,8px);background:transparent;color:var(--dsw-alias-label-secondary);font-family:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;font-size:11.5px;font-weight:500;line-height:1;white-space:nowrap;overflow:hidden;cursor:pointer;flex:none;transition:background-color 140ms ease,color 140ms ease,transform 80ms ease}
.dsm-hdr-idchip:hover,.dsm-hdr-idchip:focus-visible{background:var(--dsw-alias-interactive-bg-hover);color:var(--dsw-alias-label-primary)}
.dsm-hdr-idchip:focus-visible{outline:var(--dsw-focus-ring-width,2px) solid var(--dsw-focus-ring-color,var(--dsw-alias-state-business-primary,#4f6ef7));outline-offset:-1px}
.dsm-hdr-idchip:active{background:var(--dsw-alias-interactive-bg-active,var(--dsw-alias-interactive-bg-hover));transform:scale(.97)}
.dsm-hdr-idchip--copied{color:var(--dsw-alias-state-success-primary,#16a34a);background:color-mix(in srgb,var(--dsw-alias-state-success-primary,#16a34a) 12%,transparent)}
.dsm-hdr-idchip-txt{overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.dsm-hdr-size{display:inline-flex;align-items:center;gap:4px;height:28px;padding:0 4px;border:0;border-radius:var(--dsw-radius-sm,8px);background:transparent;color:var(--dsw-alias-label-tertiary);font-size:11.5px;font-weight:500;font-variant-numeric:tabular-nums;line-height:1;white-space:nowrap;flex:none;cursor:default}
.dsm-hdr-act{position:relative;gap:3px;width:28px;height:28px;border-radius:var(--dsw-radius-sm,8px);color:var(--dsw-alias-label-secondary);font-size:12px;font-weight:500;white-space:nowrap}
.dsm-hdr-act--menu{width:auto;padding:0 6px 0 7px}
.dsm-hdr-act:focus-visible{outline-offset:-1px;z-index:1}
.dsm-hdr-chev{opacity:.68;transition:transform 140ms ease,opacity 140ms ease}
.dsm-hdr-act--open{background:var(--dsw-alias-interactive-bg-active,var(--dsw-alias-interactive-bg-hover));color:var(--dsw-alias-label-primary)}
.dsm-hdr-act--open .dsm-hdr-chev{transform:rotate(180deg);opacity:1}
.dsm-hdr-sep{width:var(--dsh-hairline-width,.5px);height:14px;margin:0 4px;background:var(--dsw-alias-border-l2);flex:none;pointer-events:none}
.dsm-hdr-act--unread{color:var(--dsw-alias-state-business-primary,var(--dsw-static-deepseek-450,#4f6ef7));background:color-mix(in srgb,var(--dsw-alias-state-business-primary,var(--dsw-static-deepseek-450,#4f6ef7)) 12%,transparent)}
@media (hover:hover){.dsm-hdr-act--unread:hover:not(:disabled){background:color-mix(in srgb,var(--dsw-alias-state-business-primary,var(--dsw-static-deepseek-450,#4f6ef7)) 19%,transparent);color:var(--dsw-alias-state-business-primary,var(--dsw-static-deepseek-450,#4f6ef7))}}
.dsm-hdr-act--archived{color:color-mix(in srgb,var(--dsw-alias-state-warn-primary,#eab308) 68%,var(--dsw-alias-label-primary));background:color-mix(in srgb,var(--dsw-alias-state-warn-primary,#eab308) 14%,transparent)}
@media (hover:hover){.dsm-hdr-act--archived:hover:not(:disabled){background:color-mix(in srgb,var(--dsw-alias-state-warn-primary,#eab308) 22%,transparent);color:color-mix(in srgb,var(--dsw-alias-state-warn-primary,#eab308) 76%,var(--dsw-alias-label-primary))}}
.dsm-hdr-act--danger{color:var(--dsw-alias-state-error-primary,#ef4444)}
@media (hover:hover){.dsm-hdr-act--danger:hover:not(:disabled){background:color-mix(in srgb,var(--dsw-alias-state-error-primary,#ef4444) 13%,transparent);color:var(--dsw-alias-state-error-primary,#ef4444)}}
.dsm-hdr-act--danger:focus-visible{color:var(--dsw-alias-state-error-primary,#ef4444)}
.dsm-hdr-act--danger-armed{color:var(--dsw-alias-state-error-primary,#ef4444);background:color-mix(in srgb,var(--dsw-alias-state-error-primary,#ef4444) 18%,transparent);box-shadow:inset 0 0 0 var(--dsh-hairline-width,.5px) color-mix(in srgb,var(--dsw-alias-state-error-primary,#ef4444) 55%,transparent)}
@media (hover:hover){.dsm-hdr-act--danger-armed:hover:not(:disabled){background:color-mix(in srgb,var(--dsw-alias-state-error-primary,#ef4444) 26%,transparent);color:var(--dsw-alias-state-error-primary,#ef4444)}}
.dsm-hdr-spin{animation:dsm-hdr-spin .9s linear infinite}
@keyframes dsm-hdr-spin{to{transform:rotate(360deg)}}
.dsm-hdr-float{position:fixed;z-index:2147483602;display:inline-flex;align-items:center;gap:5px;max-width:min(440px,calc(100vw - 16px));padding:5px 9px;border-radius:var(--dsw-radius-sm,8px);border:0;background:var(--dsw-alias-bg-layer-2,var(--dsw-alias-bg-layer-1));color:var(--dsw-alias-label-primary);font-size:11.5px;font-weight:500;line-height:1.35;box-shadow:var(--dsw-elevation-panel,0 8px 22px rgb(0 0 0/.24)),inset 0 0 0 var(--dsh-hairline-width,.5px) var(--dsw-alias-border-l3);pointer-events:none;animation:dsm-hdr-pop-in 120ms cubic-bezier(.16,1,.3,1)}
.dsm-hdr-float--id{font-family:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;font-size:11px;color:var(--dsw-alias-label-primary);word-break:break-all}
.dsm-hdr-float--copied{box-shadow:var(--dsw-elevation-panel,0 8px 22px rgb(0 0 0/.24)),inset 0 0 0 var(--dsh-hairline-width,.5px) color-mix(in srgb,var(--dsw-alias-state-success-primary,#16a34a) 45%,var(--dsw-alias-border-l3));color:var(--dsw-alias-state-success-primary,#16a34a);white-space:nowrap}
.dsm-hdr-pop{position:fixed;z-index:2147483600;min-width:184px;max-width:272px;max-height:300px;overflow-y:auto;padding:4px;box-sizing:border-box;border-radius:var(--dsw-radius-md,10px);border:0;background:var(--dsw-menu-surface-fill,var(--dsw-alias-bg-layer-2,var(--dsw-alias-bg-layer-1)));backdrop-filter:var(--dsw-menu-backdrop-filter,blur(20px) saturate(140%));color:var(--dsw-alias-label-primary);--dsw-elevation-stroke-color:var(--dsw-alias-border-l1);box-shadow:var(--dsw-elevation-prominent,var(--dsw-elevation-panel,0 8px 24px #0002));display:flex;flex-direction:column;gap:1px;scrollbar-width:thin;animation:dsm-hdr-pop-in 120ms cubic-bezier(.16,1,.3,1)}
@keyframes dsm-hdr-pop-in{from{opacity:0;transform:translateY(-4px) scale(.98)}}
.dsm-hdr-pop-item{appearance:none;box-sizing:border-box;display:flex;align-items:center;gap:8px;width:100%;min-height:30px;padding:5px 9px;border:0;border-radius:var(--dsw-radius-sm,8px);background:transparent;color:var(--dsw-alias-label-primary);font:inherit;font-size:12.5px;line-height:1.35;text-align:left;cursor:pointer;transition:background-color 110ms ease,color 110ms ease}
@media (hover:hover){.dsm-hdr-pop-item:hover:not(:disabled){background:var(--dsw-alias-interactive-bg-hover)}}
.dsm-hdr-pop-item:active:not(:disabled){background:var(--dsw-alias-interactive-bg-active,var(--dsw-alias-interactive-bg-hover))}
.dsm-hdr-pop-item:focus-visible{outline:var(--dsw-focus-ring-width,2px) solid var(--dsw-focus-ring-color,var(--dsw-alias-state-business-primary,#4f6ef7));outline-offset:-2px}
.dsm-hdr-pop-item:disabled{opacity:.4;cursor:default}
.dsm-hdr-pop-ico{flex:none;width:15px;height:15px;display:inline-flex;align-items:center;justify-content:center;color:var(--dsw-alias-label-secondary)}
.dsm-hdr-pop-name{flex:1 1 auto;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.dsm-hdr-pop-badge{flex:none;font-size:10.5px;font-weight:500;color:var(--dsw-alias-label-tertiary);background:var(--dsw-alias-bg-layer-1);border:1px solid var(--dsw-alias-border-l2);border-radius:999px;padding:1px 6px}
.dsm-hdr-pop-note{padding:9px 10px;font-size:12px;color:var(--dsw-alias-label-tertiary);line-height:1.45;display:flex;align-items:center;gap:7px}
.dsm-hdr-pop-err{color:var(--dsw-alias-state-error-primary,#ef4444)}
.dsm-hdr-toggle{display:none}
.dsm-hdr-quick{padding:8px;max-width:calc(100vw - 16px)}
.dsm-hdr-quick .dsm-hdr-shell{display:flex;flex-direction:column;gap:4px}
.dsm-hdr-quick .dsm-hdr-acts{max-width:100%;height:auto;flex-wrap:wrap;justify-content:center}
.dsm-hdr-quick .dsm-hdr-act,.dsm-hdr-quick .dsm-hdr-idchip{height:32px}
.dsm-hdr-quick .dsm-hdr-act{min-width:32px}
.dsm-hdr-quick .dsm-hdr-pin{width:32px;height:32px}
@container (max-width:740px){
  .dsm-hdr-toggle{display:inline-flex;margin-right:12px}
  .dsm-hdr-toggle + .dsm-hdr-shell,[${HEADER_ATTRS.PIN_HOST}]{display:none}
  [${HEADER_ATTRS.TITLE_CLUSTER}]:has([${HEADER_ATTRS.RENAME_EDITING}="true"]) .dsm-hdr-toggle{display:none}
  .dsm-hdr-rename-bar{max-width:100%}
  .dsm-hdr-rename-input{min-width:0}
}
@container (max-width:340px){
  [${HEADER_ATTRS.TITLE_CLUSTER}]{gap:2px}
  [${HEADER_ATTRS.RENAME_HOST}]{margin-left:0}
}
@keyframes dsm-reveal-flash{
  0%{background-color:color-mix(in srgb,var(--dsw-alias-state-business-primary,#4f6ef7) 20%,transparent);box-shadow:inset 0 0 0 1.5px var(--dsw-alias-state-business-primary,#4f6ef7)}
  55%{background-color:color-mix(in srgb,var(--dsw-alias-state-business-primary,#4f6ef7) 12%,transparent);box-shadow:inset 0 0 0 1.5px color-mix(in srgb,var(--dsw-alias-state-business-primary,#4f6ef7) 72%,transparent)}
  100%{background-color:transparent;box-shadow:inset 0 0 0 1.5px transparent}
}
[role="treeitem"][${HEADER_ATTRS.REVEAL}="true"]{animation:dsm-reveal-flash ${TIMING.HIGHLIGHT_MS}ms cubic-bezier(.16,1,.3,1) forwards}
@media (prefers-reduced-motion:reduce){
  .dsm-hdr-pin,.dsm-hdr-rename-trigger,.dsm-hdr-rename-bar,.dsm-hdr-rename-btn,.dsm-hdr-rename-cancel,.dsm-hdr-idchip,.dsm-hdr-act,.dsm-hdr-chev,.dsm-hdr-pop-item{transition:none}
  .dsm-hdr-pin:active:not(:disabled),.dsm-hdr-rename-trigger:active:not(:disabled),.dsm-hdr-rename-btn:active:not(:disabled),.dsm-hdr-rename-cancel:active:not(:disabled),.dsm-hdr-idchip:active,.dsm-hdr-act:active:not(:disabled){transform:none}
  .dsm-hdr-spin,.dsm-hdr-pop,.dsm-hdr-float{animation:none}
  [role="treeitem"][${HEADER_ATTRS.REVEAL}="true"]{animation:none;box-shadow:inset 0 0 0 1.5px var(--dsw-alias-state-business-primary,#4f6ef7);background-color:color-mix(in srgb,var(--dsw-alias-state-business-primary,#4f6ef7) 12%,transparent)}
}
`

function PinIcon({ pinned }) {
  return (
    <svg width="15.5" height="15.5" viewBox="0 0 16 16" fill="none" aria-hidden="true" focusable="false">
      <path
        d="M9.7 2.4l3.9 3.9-.9.9c-.55.55-1.3.7-1.95.44l-2.3 2.3.3 1.9-.75.75L5.8 10.4 2.7 13.5l-.4-.4 3.1-3.1L3.2 7.8l.75-.75 1.9.3 2.3-2.3c-.26-.65-.11-1.4.44-1.95l.91-.7z"
        fill={pinned ? 'currentColor' : 'none'}
        stroke="currentColor"
        strokeWidth="1.35"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  )
}

function RenameIcon() {
  return (
    <svg width="14" height="14" viewBox="0 0 16 16" fill="none" aria-hidden="true" focusable="false">
      <path d="M8.6 2.8H3.8c-.83 0-1.5.67-1.5 1.5v7.9c0 .83.67 1.5 1.5 1.5h7.9c.83 0 1.5-.67 1.5-1.5V7.4" stroke="currentColor" strokeWidth="1.35" strokeLinecap="round" strokeLinejoin="round" />
      <path d="M11.6 2.4l2 2-5.4 5.4-2.4.4.4-2.4 5.4-5.4z" stroke="currentColor" strokeWidth="1.35" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  )
}

function CheckIcon({ size = 14 }) {
  return (
    <svg width={size} height={size} viewBox="0 0 16 16" fill="none" aria-hidden="true" focusable="false">
      <path d="M3.2 8.4l3.1 3.1 6.5-6.6" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  )
}

function CloseIcon({ size = 14 }) {
  return (
    <svg width={size} height={size} viewBox="0 0 16 16" fill="none" aria-hidden="true" focusable="false">
      <path d="M4.2 4.2l7.6 7.6M11.8 4.2l-7.6 7.6" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" />
    </svg>
  )
}

function HashIdIcon() {
  return (
    <svg width="12" height="12" viewBox="0 0 16 16" fill="none" aria-hidden="true" focusable="false">
      <path d="M6.2 2.6L4.6 13.4M11.4 2.6L9.8 13.4M2.8 5.8h10.8M2.4 10.2h10.8" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" />
    </svg>
  )
}

function StorageDiskIcon() {
  return (
    <svg width="12.5" height="12.5" viewBox="0 0 16 16" fill="none" aria-hidden="true" focusable="false">
      <ellipse cx="8" cy="4" rx="5.2" ry="1.8" stroke="currentColor" strokeWidth="1.3" />
      <path d="M2.8 4v8c0 1 2.33 1.8 5.2 1.8s5.2-.8 5.2-1.8V4" stroke="currentColor" strokeWidth="1.3" />
      <path d="M2.8 8c0 1 2.33 1.8 5.2 1.8s5.2-.8 5.2-1.8" stroke="currentColor" strokeWidth="1.2" />
    </svg>
  )
}

function UnreadIcon({ unread }) {
  return (
    <svg width="15.5" height="15.5" viewBox="0 0 16 16" fill="none" aria-hidden="true" focusable="false">
      <path d="M9.6 3.2H3.6c-.83 0-1.5.67-1.5 1.5v6.6c0 .83.67 1.5 1.5 1.5h8.8c.83 0 1.5-.67 1.5-1.5V7.1" stroke="currentColor" strokeWidth="1.35" strokeLinecap="round" strokeLinejoin="round" />
      <path d="M2.5 4.8l5.1 3.7c.24.17.56.17.8 0l2.1-1.52" stroke="currentColor" strokeWidth="1.35" strokeLinecap="round" strokeLinejoin="round" />
      <circle cx="12.7" cy="3.8" r="2.1" fill={unread ? 'currentColor' : 'none'} stroke="currentColor" strokeWidth={unread ? '0' : '1.3'} />
    </svg>
  )
}

function GpsLocateIcon() {
  return (
    <svg width="16" height="16" viewBox="0 0 16 16" fill="none" aria-hidden="true" focusable="false">
      <circle cx="8" cy="8" r="4.5" stroke="currentColor" strokeWidth="1.35" />
      <circle cx="8" cy="8" r="1.5" fill="currentColor" />
      <path d="M8 1.5v2M8 12.5v2M1.5 8h2M12.5 8h2" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" />
    </svg>
  )
}

function ArchiveIcon({ archived }) {
  if (archived) {
    return (
      <svg width="15.5" height="15.5" viewBox="0 0 16 16" fill="none" aria-hidden="true" focusable="false">
        <rect x="2" y="2.5" width="12" height="2.8" rx="0.9" stroke="currentColor" strokeWidth="1.35" />
        <path d="M3.2 5.3v7.2c0 .66.54 1.2 1.2 1.2h7.2c.66 0 1.2-.54 1.2-1.2V5.3" stroke="currentColor" strokeWidth="1.35" strokeLinecap="round" strokeLinejoin="round" />
        <path d="M8 11.4V7.6M6.3 9.2L8 7.5l1.7 1.7" stroke="currentColor" strokeWidth="1.35" strokeLinecap="round" strokeLinejoin="round" />
      </svg>
    )
  }
  return (
    <svg width="15.5" height="15.5" viewBox="0 0 16 16" fill="none" aria-hidden="true" focusable="false">
      <rect x="2" y="2.5" width="12" height="2.8" rx="0.9" stroke="currentColor" strokeWidth="1.35" />
      <path d="M3.2 5.3v7.2c0 .66.54 1.2 1.2 1.2h7.2c.66 0 1.2-.54 1.2-1.2V5.3" stroke="currentColor" strokeWidth="1.35" strokeLinecap="round" strokeLinejoin="round" />
      <path d="M6.4 8.7h3.2" stroke="currentColor" strokeWidth="1.35" strokeLinecap="round" />
    </svg>
  )
}

function MoveSessionIcon() {
  return (
    <svg width="15.5" height="15.5" viewBox="0 0 16 16" fill="none" aria-hidden="true" focusable="false">
      <path d="M2.2 4.6c0-.83.67-1.5 1.5-1.5h2.7l1.3 1.3h4.6c.83 0 1.5.67 1.5 1.5v5.6c0 .83-.67 1.5-1.5 1.5H3.7c-.83 0-1.5-.67-1.5-1.5V4.6z" stroke="currentColor" strokeWidth="1.35" strokeLinecap="round" strokeLinejoin="round" />
      <path d="M6.1 8.8h3.8M8.4 7.3L10 8.8l-1.6 1.5" stroke="currentColor" strokeWidth="1.35" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  )
}

function TrashIcon() {
  return (
    <svg width="15.5" height="15.5" viewBox="0 0 16 16" fill="none" aria-hidden="true" focusable="false">
      <path d="M2.8 4.4h10.4M6 4.4V3.1c0-.44.36-.8.8-.8h2.4c.44 0 .8.36.8.8v1.3" stroke="currentColor" strokeWidth="1.35" strokeLinecap="round" strokeLinejoin="round" />
      <path d="M4.2 4.4l.65 8.1c.05.68.62 1.2 1.3 1.2h3.7c.68 0 1.25-.52 1.3-1.2l.65-8.1" stroke="currentColor" strokeWidth="1.35" strokeLinecap="round" strokeLinejoin="round" />
      <path d="M6.7 7.1v3.8M9.3 7.1v3.8" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round" />
    </svg>
  )
}

function QuestionIcon() {
  return (
    <svg width="15.5" height="15.5" viewBox="0 0 16 16" fill="none" aria-hidden="true" focusable="false">
      <path d="M5.7 5.7a2.35 2.35 0 1 1 3.7 1.93c-.76.53-1.3.98-1.3 1.97v.4" stroke="currentColor" strokeWidth="1.65" strokeLinecap="round" strokeLinejoin="round" />
      <circle cx="8.1" cy="12.6" r="1.05" fill="currentColor" />
    </svg>
  )
}

function ChevronDownIcon() {
  return (
    <svg className="dsm-hdr-chev" width="10.5" height="10.5" viewBox="0 0 12 12" fill="none" aria-hidden="true" focusable="false">
      <path d="M2.8 4.4L6 7.6l3.2-3.2" stroke="currentColor" strokeWidth="1.45" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  )
}

function SpinnerIcon({ size = 15 }) {
  return (
    <svg className="dsm-hdr-spin" width={size} height={size} viewBox="0 0 16 16" fill="none" aria-hidden="true" focusable="false">
      <circle cx="8" cy="8" r="5.5" stroke="currentColor" strokeOpacity="0.24" strokeWidth="1.5" />
      <path d="M8 2.5A5.5 5.5 0 0 1 13.5 8" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" />
    </svg>
  )
}

function ExportImageIcon() {
  return (
    <svg width="15.5" height="15.5" viewBox="0 0 16 16" fill="none" aria-hidden="true" focusable="false">
      <rect x="2.2" y="2.8" width="11.6" height="10.4" rx="2" stroke="currentColor" strokeWidth="1.35" />
      <circle cx="5.7" cy="6.1" r="1.1" fill="currentColor" />
      <path d="M3.2 11.4l2.9-3.1a.8.8 0 0 1 1.15-.02l1.8 1.85 1.55-1.6a.8.8 0 0 1 1.16.02l1.24 1.35" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  )
}

function RefreshTitleIcon() {
  return (
    <svg width="15.5" height="15.5" viewBox="0 0 16 16" fill="none" aria-hidden="true" focusable="false">
      <path d="M8.5 2.2l.85 2.65a2 2 0 0 0 1.3 1.3l2.65.85-2.65.85a2 2 0 0 0-1.3 1.3L8.5 11.8l-.85-2.65a2 2 0 0 0-1.3-1.3L3.7 7l2.65-.85a2 2 0 0 0 1.3-1.3L8.5 2.2Z" stroke="currentColor" strokeWidth="1.3" strokeLinejoin="round" />
      <path d="M3.3 11.4l.4 1.15 1.15.4-1.15.4-.4 1.15-.4-1.15-1.15-.4 1.15-.4.4-1.15Z" fill="currentColor" />
    </svg>
  )
}

function estimateInputCh(text) {
  const s = String(text || '')
  let units = 0
  for (const ch of s) {
    units += ch.charCodeAt(0) > 255 ? 1.85 : 1
  }
  return Math.max(7, Math.min(72, Math.ceil(units + 1)))
}

function escapeAttrVal(value) {
  if (typeof CSS !== 'undefined' && typeof CSS.escape === 'function') return CSS.escape(String(value))
  return String(value).replace(/["\\]/g, '\\$&')
}

function nextFrame() {
  return new Promise((resolve) => {
    if (typeof requestAnimationFrame === 'function') requestAnimationFrame(() => resolve())
    else setTimeout(resolve, 16)
  })
}

function prefersReducedMotion() {
  try {
    return typeof window !== 'undefined' && typeof window.matchMedia === 'function'
      && window.matchMedia('(prefers-reduced-motion: reduce)').matches
  } catch (e) {
    return false
  }
}

function findVisibleSessionRow(listArea, sessionId) {
  if (!listArea || !sessionId) return null
  try {
    const sel = `[role="treeitem"][data-row-key="session:${escapeAttrVal(sessionId)}"]`
    const row = listArea.querySelector(sel)
    if (!row) return null
    if (row.style && row.style.display === 'none') return null
    if (row.hasAttribute(HEADER_ATTRS.HIDDEN_ATTR)) return null
    return row
  } catch (e) {
    return null
  }
}

async function copyTextToClipboard(text) {
  const str = String(text || '')
  if (!str) return false
  try {
    if (typeof navigator !== 'undefined' && navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
      await navigator.clipboard.writeText(str)
      return true
    }
  } catch (e) { /* fall through to textarea copy */ }
  if (typeof document === 'undefined' || !document.body) return false
  try {
    const ta = document.createElement('textarea')
    ta.value = str
    ta.setAttribute('readonly', '')
    ta.style.cssText = 'position:fixed;left:-9999px;top:-9999px;opacity:0'
    document.body.appendChild(ta)
    ta.select()
    const ok = typeof document.execCommand === 'function' && document.execCommand('copy')
    ta.remove()
    return Boolean(ok)
  } catch (e) {
    return false
  }
}

function findMenuAction(items, targetId) {
  if (!Array.isArray(items)) return null
  for (const item of items) {
    if (!item) continue
    if (item.id === targetId) return item
    if (Array.isArray(item.children)) {
      const hit = findMenuAction(item.children, targetId)
      if (hit) return hit
    }
  }
  return null
}

function computePopoverPosition(anchorRect, menuWidth, menuHeight, viewportWidth, viewportHeight, minWidth = 184) {
  const margin = TIMING.POPOVER_MARGIN_PX
  const gap = TIMING.POPOVER_GAP_PX
  const w = Math.max(minWidth, menuWidth || 200)
  const h = Math.max(28, menuHeight || 120)
  const spaceBelow = viewportHeight - anchorRect.bottom - gap - margin
  const spaceAbove = anchorRect.top - gap - margin
  const placeAbove = spaceBelow < h && spaceAbove > spaceBelow
  const rawTop = placeAbove ? (anchorRect.top - gap - h) : (anchorRect.bottom + gap)
  const top = Math.max(margin, Math.min(Math.round(rawTop), Math.max(margin, viewportHeight - h - margin)))
  const rawLeft = anchorRect.left
  const left = Math.max(margin, Math.min(Math.round(rawLeft), Math.max(margin, viewportWidth - w - margin)))
  return { top, left }
}

function findCurrentTitleTarget(navEl) {
  if (!navEl) return { scopeEl: null, titleSpan: null }
  const children = [...navEl.children].filter((el) => !el.hasAttribute(HEADER_ATTRS.RENAME_HOST))
  if (!children.length) return { scopeEl: null, titleSpan: null }
  const lastEl = children[children.length - 1]
  if (lastEl.children && lastEl.children.length > 0) {
    const isTitleSpan = (el) => (
      el
      && el.tagName === 'SPAN'
      && !el.hasAttribute(HEADER_ATTRS.RENAME_HOST)
      && !el.hasAttribute('data-slot')
      && (el.textContent || '').trim() !== '/'
    )
    const directSpan = [...lastEl.children].find(isTitleSpan) || null
    const nestedSpan = directSpan || [...lastEl.querySelectorAll('span')].find(
      (el) => isTitleSpan(el) && (typeof el.className === 'string' && el.className.includes('crumbCurrent') || el.children.length === 0),
    ) || null
    return { scopeEl: nestedSpan ? lastEl : null, titleSpan: nestedSpan }
  }
  if (lastEl.tagName === 'SPAN') {
    return { scopeEl: navEl, titleSpan: lastEl }
  }
  return { scopeEl: null, titleSpan: null }
}

function HeaderPopover({ open, anchorRef, label, onClose, children, toolbar = false, nestedOpen = false }) {
  const popRef = useRef(null)
  const [pos, setPos] = useState({ top: -9999, left: -9999 })

  const place = useCallback(() => {
    const anchor = anchorRef && anchorRef.current
    const pop = popRef.current
    if (!anchor || !pop || typeof window === 'undefined') return
    const rect = anchor.getBoundingClientRect()
    const next = computePopoverPosition(rect, pop.offsetWidth, pop.offsetHeight, window.innerWidth, window.innerHeight)
    setPos((prev) => (prev.top === next.top && prev.left === next.left ? prev : next))
  }, [anchorRef])

  useLayoutEffect(() => {
    if (!open) return undefined
    place()
    const raf = typeof requestAnimationFrame === 'function' ? requestAnimationFrame(place) : 0
    return () => {
      if (raf && typeof cancelAnimationFrame === 'function') cancelAnimationFrame(raf)
    }
  }, [open, place, children])

  useLayoutEffect(() => {
    if (!open || !toolbar) return undefined
    popRef.current?.querySelector('button:not(:disabled)')?.focus({ preventScroll: true })
    // The sidebar can change the available title width without a window resize.
    const anchor = anchorRef.current
    if (!anchor || typeof ResizeObserver === 'undefined') return undefined
    const observer = new ResizeObserver(() => {
      if (!anchor.getClientRects().length) onClose()
      else place()
    })
    observer.observe(anchor)
    return () => observer.disconnect()
  }, [open, toolbar, anchorRef, onClose, place])

  useEffect(() => {
    if (!open || typeof document === 'undefined') return undefined
    const onPointerDown = (e) => {
      const pop = popRef.current
      const anchor = anchorRef && anchorRef.current
      if (pop && pop.contains(e.target)) return
      if (nestedOpen && e.target.closest?.('.dsm-hdr-pop')) return
      if (anchor && anchor.contains(e.target)) return
      onClose()
    }
    const onKeyDown = (e) => {
      if (nestedOpen) return
      const pop = popRef.current
      if (e.key === 'Escape') {
        e.preventDefault()
        e.stopPropagation()
        onClose()
        const anchor = anchorRef && anchorRef.current
        if (anchor && typeof anchor.focus === 'function') anchor.focus({ preventScroll: true })
        return
      }
      if (!pop) return
      if (e.key === 'Tab') {
        if (toolbar) {
          const items = pop.querySelectorAll('button:not(:disabled)')
          if (document.activeElement !== items[e.shiftKey ? 0 : items.length - 1]) return
          anchorRef.current?.focus({ preventScroll: true })
        }
        onClose()
        return
      }
      if (e.key === 'ArrowDown' || e.key === 'ArrowUp' || e.key === 'Home' || e.key === 'End') {
        const items = [...pop.querySelectorAll('button:not(:disabled)')]
        if (!items.length) return
        e.preventDefault()
        e.stopPropagation()
        const idx = items.indexOf(document.activeElement)
        let nextIdx = 0
        if (e.key === 'ArrowDown') nextIdx = idx < 0 ? 0 : (idx + 1) % items.length
        else if (e.key === 'ArrowUp') nextIdx = idx <= 0 ? items.length - 1 : idx - 1
        else if (e.key === 'End') nextIdx = items.length - 1
        const target = items[nextIdx]
        if (target && typeof target.focus === 'function') target.focus()
      }
    }
    const onViewportChange = () => onClose()
    document.addEventListener('pointerdown', onPointerDown, true)
    document.addEventListener('keydown', onKeyDown, true)
    window.addEventListener('resize', onViewportChange)
    window.addEventListener('blur', onViewportChange)
    return () => {
      document.removeEventListener('pointerdown', onPointerDown, true)
      document.removeEventListener('keydown', onKeyDown, true)
      window.removeEventListener('resize', onViewportChange)
      window.removeEventListener('blur', onViewportChange)
    }
  }, [open, anchorRef, onClose, toolbar, nestedOpen])

  if (!open || typeof createPortal !== 'function' || typeof document === 'undefined' || !document.body) return null
  return createPortal(
    <div
      ref={popRef}
      className={toolbar ? 'dsm-hdr-pop dsm-hdr-quick' : 'dsm-hdr-pop'}
      role={toolbar ? 'group' : 'menu'}
      aria-label={label}
      style={{ top: pos.top + 'px', left: pos.left + 'px' }}
      onPointerDown={(e) => e.stopPropagation()}
      onClick={(e) => e.stopPropagation()}
    >
      {children}
    </div>,
    document.body,
  )
}

function AnchorFloatPill({ visible, anchorRef, role = 'status', variant = 'copied', marker = 'copy', children }) {
  const floatRef = useRef(null)
  const [pos, setPos] = useState({ top: -9999, left: -9999 })

  useLayoutEffect(() => {
    if (!visible) return undefined
    const update = () => {
      const anchor = anchorRef && anchorRef.current
      const el = floatRef.current
      if (!anchor || !el || typeof window === 'undefined') return
      const next = computePopoverPosition(
        anchor.getBoundingClientRect(),
        el.offsetWidth,
        el.offsetHeight,
        window.innerWidth,
        window.innerHeight,
        96,
      )
      setPos((prev) => (prev.top === next.top && prev.left === next.left ? prev : next))
    }
    update()
    const raf = typeof requestAnimationFrame === 'function' ? requestAnimationFrame(update) : 0
    return () => {
      if (raf && typeof cancelAnimationFrame === 'function') cancelAnimationFrame(raf)
    }
  }, [visible, anchorRef, children])

  if (!visible || typeof createPortal !== 'function' || typeof document === 'undefined' || !document.body) return null
  return createPortal(
    <div
      ref={floatRef}
      className={'dsm-hdr-float dsm-hdr-float--' + variant}
      role={role}
      aria-live={role === 'status' ? 'polite' : undefined}
      data-dsm-hdr-float={marker}
      style={{ top: pos.top + 'px', left: pos.left + 'px' }}
    >
      {children}
    </div>,
    document.body,
  )
}

export function installHeaderActionsIntegration(ctx, {
  postJSON,
  notify,
  isTrashedOrPurged,
  getLineage,
  recognizeGroupQuiet,
  moveSession,
  getMoveCapability,
  deleteSession,
  openDeleteConfirm,
  isManualUnread,
  setManualUnread,
  subscribeManualUnread,
  getSessionCwd,
  getSessionSizeBytes,
  setSessionSizeBytes,
  getAuthoritativeTitle,
  setAuthoritativeTitle,
} = {}) {
  let activeRevealSeq = 0
  let activeRevealTimer = null
  let activeRevealRow = null

  const clearRevealHighlight = () => {
    if (activeRevealTimer) {
      clearTimeout(activeRevealTimer)
      activeRevealTimer = null
    }
    if (activeRevealRow && activeRevealRow.isConnected) {
      activeRevealRow.removeAttribute(HEADER_ATTRS.REVEAL)
    }
    activeRevealRow = null
  }

  const getWorkspacesSnapshotFallback = () => {
    try {
      const wsSvc = ctx.get('workspaces')
      if (wsSvc && wsSvc.list && typeof wsSvc.list.getSnapshot === 'function') {
        return wsSvc.list.getSnapshot()
      }
    } catch (e) { /* optional */ }
    return null
  }

  const getSessionSummaryFallback = (sid) => {
    try {
      const sessionsSvc = ctx.get('sessions')
      if (sessionsSvc && sessionsSvc.list && typeof sessionsSvc.list.getSnapshot === 'function') {
        return sessionsSvc.list.getSnapshot()?.byId?.[sid] || null
      }
    } catch (e) { /* optional */ }
    return null
  }

  const resolveCommands = () => {
    let uiWorkspace = null
    let workspaces = null
    let sessions = null
    let layout = null
    let contextMenus = null
    let sessionStatus = null
    try { uiWorkspace = ctx.get('uiWorkspace') || null } catch (e) { uiWorkspace = null }
    try { workspaces = ctx.get('workspaces') || null } catch (e) { workspaces = null }
    try { sessions = ctx.get('sessions') || null } catch (e) { sessions = null }
    try { layout = ctx.get('layout') || null } catch (e) { layout = null }
    try { contextMenus = ctx.get('contextMenus') || null } catch (e) { contextMenus = null }
    try {
      const direct = ctx.get('uiSession.sessionStatus')
      if (direct && typeof direct.getSnapshot === 'function') sessionStatus = direct
      else {
        const uiSession = ctx.get('uiSession')
        if (uiSession && uiSession.sessionStatus && typeof uiSession.sessionStatus.getSnapshot === 'function') {
          sessionStatus = uiSession.sessionStatus
        }
      }
    } catch (e) { sessionStatus = null }
    return { uiWorkspace, workspaces, sessions, layout, contextMenus, sessionStatus }
  }

  const invokeSessionMenuAction = async (sid, displayTitle, targetActionId) => {
    const { contextMenus } = resolveCommands()
    if (!contextMenus || typeof contextMenus.resolve !== 'function') return 'unavailable'
    let resolution = null
    try {
      resolution = contextMenus.resolve({
        kind: 'session',
        value: { sessionId: sid, displayTitle: displayTitle || '' },
      })
      if (resolution && resolution.ready) await resolution.ready
      const items = resolution && resolution.source && typeof resolution.source.getSnapshot === 'function'
        ? resolution.source.getSnapshot()
        : []
      const hit = findMenuAction(items, targetActionId)
      if (!hit) {
        resolution?.dispose?.()
        return 'missing'
      }
      if (hit.disabled) {
        resolution?.dispose?.()
        return 'disabled'
      }
      resolution.select(hit.id)
      return 'ok'
    } catch (e) {
      resolution?.dispose?.()
      throw e
    }
  }

  const flashSessionRow = (row) => {
    clearRevealHighlight()
    activeRevealRow = row
    row.setAttribute(HEADER_ATTRS.REVEAL, 'true')
    activeRevealTimer = setTimeout(() => {
      activeRevealTimer = null
      if (activeRevealRow === row && row.isConnected) {
        row.removeAttribute(HEADER_ATTRS.REVEAL)
      }
      if (activeRevealRow === row) activeRevealRow = null
    }, TIMING.HIGHLIGHT_MS)
  }

  const ensureSidebarExpanded = async (seq, layout) => {
    const isSidebarOpen = () => {
      const listArea = document.querySelector(HEADER_ATTRS.SIDEBAR_LIST_AREA)
      if (!listArea || listArea.closest('[inert]')) return false
      if (document.querySelector(`[${HEADER_ATTRS.SIDEBAR_COLLAPSED}="true"]`)) return false
      return true
    }
    if (isSidebarOpen()) return true

    let triggered = false
    if (layout && typeof layout.toggleSidebar === 'function') {
      try {
        layout.toggleSidebar()
        triggered = true
      } catch (e) { /* fall through to opener button */ }
    }
    if (!triggered) {
      const opener = document.querySelector(HEADER_ATTRS.SIDEBAR_OPENER)
        || document.querySelector(HEADER_ATTRS.SIDEBAR_TOGGLE)
      if (opener && typeof opener.click === 'function') {
        opener.click()
        triggered = true
      }
    }
    if (!triggered) return false

    for (let frame = 0; frame < TIMING.SIDEBAR_OPEN_MAX_FRAMES; frame++) {
      await nextFrame()
      if (seq !== activeRevealSeq) return false
      if (isSidebarOpen()) {
        await nextFrame()
        return seq === activeRevealSeq
      }
    }
    return isSidebarOpen()
  }

  const findGroupKeyFromRenderedTrees = (listArea, sid) => {
    if (typeof recognizeGroupQuiet !== 'function') return null
    const wsRows = listArea.querySelectorAll('[role="treeitem"][data-row-key^="workspace:"]')
    for (const row of wsRows) {
      const group = recognizeGroupQuiet(row)
      if (!group || !Array.isArray(group.sessions)) continue
      if (group.sessions.some((s) => s && String(s.id) === sid)) {
        const raw = row.getAttribute('data-row-key') || ''
        return raw.startsWith('workspace:') ? raw.slice('workspace:'.length) : String(group.key ?? '')
      }
    }
    return null
  }

  function HeaderActionsSeat(props) {
    const sid = props && props.sessionId != null ? String(props.sessionId) : ''
    const useWorkspaces = props && typeof props.useWorkspaces === 'function' ? props.useWorkspaces : null
    const useSession = props && typeof props.useSession === 'function' ? props.useSession : null
    const useSessions = props && typeof props.useSessions === 'function' ? props.useSessions : null
    const useAccess = props && typeof props.useAccess === 'function' ? props.useAccess : null
    const useSessionAccess = props && typeof props.useSessionAccess === 'function' ? props.useSessionAccess : null

    const copy = COPY[activeLanguage()]

    const wsSnapHook = useWorkspaces ? useWorkspaces((s) => s) : null
    const sessionSnap = useSession ? useSession((s) => s) : null
    const summaryHook = useSessions ? useSessions((s) => (s && s.byId ? s.byId[sid] : null)) : null

    const [wsSnapFallback, setWsSnapFallback] = useState(() => (useWorkspaces ? null : getWorkspacesSnapshotFallback()))
    const [fallbackArchived, setFallbackArchived] = useState(null)
    const [statusTick, setStatusTick] = useState(0)
    const [manualTick, setManualTick] = useState(0)
    const [unreadBusy, setUnreadBusy] = useState(false)
    const [pinBusy, setPinBusy] = useState(false)
    const [archiveBusy, setArchiveBusy] = useState(false)
    const [revealBusy, setRevealBusy] = useState(false)
    const [moveBusy, setMoveBusy] = useState(false)
    const [deleteArmed, setDeleteArmed] = useState(false)
    const [deleteBusy, setDeleteBusy] = useState(false)
    const [idHovered, setIdHovered] = useState(false)
    const [copied, setCopied] = useState(false)
    const [sizeBytes, setSizeBytes] = useState(() => (typeof getSessionSizeBytes === 'function' && sid ? getSessionSizeBytes(sid) : null))
    const [openPopover, setOpenPopover] = useState(null)
    const [moveState, setMoveState] = useState({ loading: false, items: [], curPath: null, error: null })

    const [pinHostEl, setPinHostEl] = useState(null)
    const [renameHostEl, setRenameHostEl] = useState(null)
    const [titleHovered, setTitleHovered] = useState(false)
    const [titleEditing, setTitleEditing] = useState(false)
    const [titleSaving, setTitleSaving] = useState(false)
    const [titleRefreshing, setTitleRefreshing] = useState(false)
    const [titleDraft, setTitleDraft] = useState('')
    const [editBaseWidthPx, setEditBaseWidthPx] = useState(null)

    const mountedRef = useRef(true)
    const toggleRef = useRef(null)
    const [quickOpen, setQuickOpen] = useState(false)
    const moveBtnRef = useRef(null)
    const deleteBtnRef = useRef(null)
    const idChipRef = useRef(null)
    const renameInputRef = useRef(null)
    const composingRef = useRef(false)
    const titleSpanRef = useRef(null)
    const titleClickHandlerRef = useRef(null)
    const copiedTimerRef = useRef(null)
    const deleteArmTimerRef = useRef(null)

    const closePopover = useCallback(() => {
      setOpenPopover(null)
    }, [])

    const clearDeleteArm = useCallback(() => {
      if (deleteArmTimerRef.current) {
        clearTimeout(deleteArmTimerRef.current)
        deleteArmTimerRef.current = null
      }
      setDeleteArmed(false)
    }, [])

    const closeQuickActions = useCallback(() => {
      setQuickOpen(false)
      setIdHovered(false)
      clearDeleteArm()
      closePopover()
    }, [clearDeleteArm, closePopover])

    useEffect(() => {
      mountedRef.current = true
      return () => {
        mountedRef.current = false
        if (copiedTimerRef.current) clearTimeout(copiedTimerRef.current)
        if (deleteArmTimerRef.current) clearTimeout(deleteArmTimerRef.current)
      }
    }, [])

    useEffect(() => {
      setQuickOpen(false)
      setFallbackArchived(null)
      setUnreadBusy(false)
      setPinBusy(false)
      setArchiveBusy(false)
      setRevealBusy(false)
      setMoveBusy(false)
      setDeleteBusy(false)
      clearDeleteArm()
      setCopied(false)
      setIdHovered(false)
      setTitleHovered(false)
      setTitleEditing(false)
      setTitleSaving(false)
      setTitleRefreshing(false)
      setEditBaseWidthPx(null)
      if (copiedTimerRef.current) {
        clearTimeout(copiedTimerRef.current)
        copiedTimerRef.current = null
      }
      setSizeBytes(typeof getSessionSizeBytes === 'function' && sid ? getSessionSizeBytes(sid) : null)
      closePopover()
      activeRevealSeq += 1
    }, [sid, closePopover, clearDeleteArm])

    useEffect(() => {
      if (useWorkspaces) return undefined
      const wsSvc = resolveCommands().workspaces
      if (!wsSvc || !wsSvc.list || typeof wsSvc.list.subscribe !== 'function') return undefined
      setWsSnapFallback(wsSvc.list.getSnapshot())
      return wsSvc.list.subscribe(() => {
        if (mountedRef.current) setWsSnapFallback(wsSvc.list.getSnapshot())
      })
    }, [useWorkspaces])

    useEffect(() => {
      const { sessionStatus } = resolveCommands()
      const unsubs = []
      if (sessionStatus && typeof sessionStatus.subscribe === 'function') {
        unsubs.push(sessionStatus.subscribe(() => {
          if (mountedRef.current) setStatusTick((n) => n + 1)
        }))
      }
      if (sessionStatus && sessionStatus.readingReady && typeof sessionStatus.readingReady.subscribe === 'function') {
        unsubs.push(sessionStatus.readingReady.subscribe(() => {
          if (mountedRef.current) setStatusTick((n) => n + 1)
        }))
      }
      return () => {
        for (const u of unsubs) {
          try { u() } catch (e) { /* ignore */ }
        }
      }
    }, [])

    useEffect(() => {
      if (typeof subscribeManualUnread !== 'function') return undefined
      return subscribeManualUnread(() => {
        if (mountedRef.current) setManualTick((n) => n + 1)
      })
    }, [])

    void statusTick
    void manualTick

    const wsSnap = wsSnapHook || wsSnapFallback || getWorkspacesSnapshotFallback()
    const hasNativeWorkspaceState = Boolean(wsSnap && Array.isArray(wsSnap.archivedSessionIds))
    const archived = hasNativeWorkspaceState
      ? wsSnap.archivedSessionIds.includes(sid)
      : Boolean(fallbackArchived)
    const hasNativePinState = Boolean(wsSnap && Array.isArray(wsSnap.pinnedSessionIds))
    const pinned = hasNativePinState && wsSnap.pinnedSessionIds.includes(sid)

    const { uiWorkspace, workspaces, sessions, layout, contextMenus, sessionStatus } = resolveCommands()

    const hasNativeReadState = Boolean(sessionStatus && typeof sessionStatus.mark === 'function')
    const nativeReadingReady = hasNativeReadState
      ? (sessionStatus.readingReady && typeof sessionStatus.readingReady.getSnapshot === 'function'
        ? Boolean(sessionStatus.readingReady.getSnapshot())
        : true)
      : false
    const nativeUnread = hasNativeReadState
      && Boolean(sessionStatus.getSnapshot?.()?.get?.(sid)?.completionUnread === true)
    const manualUnread = typeof isManualUnread === 'function' && Boolean(isManualUnread(sid))
    const isUnread = nativeUnread || manualUnread

    const canNativePin = Boolean(
      (uiWorkspace && typeof uiWorkspace.pinSession === 'function' && typeof uiWorkspace.unpinSession === 'function')
      || (workspaces && typeof workspaces.pinSession === 'function' && typeof workspaces.unpinSession === 'function'),
    )
    const canNativeArchive = Boolean(
      (uiWorkspace && typeof uiWorkspace.archiveSession === 'function' && typeof uiWorkspace.unarchiveSession === 'function')
      || (workspaces && typeof workspaces.archiveSession === 'function' && typeof workspaces.unarchiveSession === 'function'),
    )
    const canFallbackArchive = typeof postJSON === 'function'
    const canInlineRename = Boolean(
      (sessions && typeof sessions.using === 'function')
      || (sessions && typeof sessions.binding === 'function' && typeof sessions.binding(sid)?.session?.rename === 'function'),
    )
    const canDialogRename = Boolean(contextMenus && typeof contextMenus.resolve === 'function')
    const canRename = canInlineRename || canDialogRename
    const moveCapability = typeof getMoveCapability === 'function' ? getMoveCapability() : { available: typeof moveSession === 'function' }
    const canMove = Boolean(typeof moveSession === 'function' && typeof postJSON === 'function' && (!moveCapability || moveCapability.available))
    const canDelete = typeof deleteSession === 'function' || typeof openDeleteConfirm === 'function'

    const checkAccess = (endpoint) => {
      if (typeof useAccess === 'function') return Boolean(useAccess(endpoint))
      if (typeof useSessionAccess === 'function') return Boolean(useSessionAccess(sid, endpoint))
      return true
    }

    const pinEndpoint = pinned ? 'workspace/unpinSession' : 'workspace/pinSession'
    const archiveEndpoint = archived ? 'workspace/unarchiveSession' : 'workspace/archiveSession'

    const hasMarkAccess = checkAccess('sessionStatus/mark')
    const hasPinAccess = checkAccess(pinEndpoint)
    const hasRenameAccess = checkAccess('session/rename')
    const hasArchiveAccess = checkAccess(archiveEndpoint)

    const canNativeMarkNow = hasNativeReadState && nativeReadingReady && !archived && hasMarkAccess
    const canToggleUnread = canNativeMarkNow || typeof setManualUnread === 'function'

    const summary = summaryHook || getSessionSummaryFallback(sid)
    const displayTitle = String(
      summary?.title
      || sessionSnap?.title
      || (typeof getAuthoritativeTitle === 'function' && getAuthoritativeTitle(sid))
      || '',
    )
    const isBlank = Boolean(sessionSnap?.blank || summary?.blank)
    const isSubagent = Boolean(
      sessionSnap?.subagent
      || summary?.origin === 'subagent'
      || (typeof getLineage === 'function' && getLineage(sid)?.origin === 'subagent'),
    )

    // Keep draft synced with external title changes while user is not actively typing.
    useEffect(() => {
      if (!titleEditing && !titleSaving) setTitleDraft(displayTitle)
    }, [displayTitle, titleEditing, titleSaving])

    // Fetch & refresh session disk usage when switching sessions or after turns settle.
    const opening = sessionSnap?.openState === 'cold' || sessionSnap?.openState === 'loading'
    const sizeRefreshKey = `${summary?.updatedAt ?? ''}:${sessionSnap?.updatedAt ?? ''}:${sessionSnap?.running ? 1 : 0}`
    useEffect(() => {
      if (!sid || opening || isBlank || typeof postJSON !== 'function') return undefined
      let cancelled = false
      const fetchSize = async () => {
        try {
          const res = await postJSON('/archived-sessions/session-size', { sessionId: sid })
          if (cancelled || !mountedRef.current) return
          if (res && Number.isFinite(res.sizeBytes)) {
            const val = Number(res.sizeBytes)
            setSizeBytes(val)
            if (typeof setSessionSizeBytes === 'function') setSessionSizeBytes(sid, val)
            return
          }
        } catch (err) {
          // Fallback to /archived-sessions/sessions if host hasn't been restarted onto /session-size yet.
          try {
            const all = await postJSON('/archived-sessions/sessions', {})
            if (cancelled || !mountedRef.current) return
            const hit = ((all && Array.isArray(all.items)) ? all.items : []).find((x) => x && String(x.sessionId) === sid)
            if (hit && Number.isFinite(hit.sizeBytes)) {
              const val = Number(hit.sizeBytes)
              setSizeBytes(val)
              if (typeof setSessionSizeBytes === 'function') setSessionSizeBytes(sid, val)
            }
          } catch (e2) { /* optional metadata */ }
        }
      }
      fetchSize()
      return () => { cancelled = true }
    }, [sid, opening, isBlank, sizeRefreshKey])

    // Dismiss armed delete state on Escape or pointerdown outside the delete button.
    useEffect(() => {
      if (!deleteArmed || typeof document === 'undefined') return undefined
      const onPointerDown = (e) => {
        const btn = deleteBtnRef.current
        if (btn && btn.contains(e.target)) return
        clearDeleteArm()
      }
      const onKeyDown = (e) => {
        if (e.key === 'Escape') {
          e.preventDefault()
          e.stopPropagation()
          clearDeleteArm()
        }
      }
      document.addEventListener('pointerdown', onPointerDown, true)
      document.addEventListener('keydown', onKeyDown, true)
      return () => {
        document.removeEventListener('pointerdown', onPointerDown, true)
        document.removeEventListener('keydown', onKeyDown, true)
      }
    }, [deleteArmed, clearDeleteArm])

    // Dock Pin button to the left of <nav> and inline Rename host onto the active title crumb.
    useLayoutEffect(() => {
      if (typeof document === 'undefined' || !sid || isBlank) {
        setPinHostEl(null)
        setRenameHostEl(null)
        titleSpanRef.current = null
        return undefined
      }
      const toolbar = toggleRef.current
      if (!toolbar) return undefined
      // Real DSH SlotOutlet wraps slot output in `[data-slot="..."]` (and optional boundary wrappers),
      // so walk upward from the inline toggle until finding the `.titleCluster` row holding `<nav>`.
      let titleCluster = null
      let navEl = null
      let cursor = toolbar.parentElement
      while (cursor && cursor !== document.body && cursor !== document.documentElement) {
        const directNav = [...cursor.children].find((el) => el.tagName === 'NAV')
        if (directNav) {
          titleCluster = cursor
          navEl = directNav
          break
        }
        cursor = cursor.parentElement
      }
      if (!titleCluster || !navEl) {
        setPinHostEl(null)
        setRenameHostEl(null)
        titleSpanRef.current = null
        return undefined
      }

      let slotHost = toolbar
      while (slotHost.parentElement && slotHost.parentElement !== titleCluster) {
        slotHost = slotHost.parentElement
      }
      if (slotHost.parentElement !== titleCluster) slotHost = null

      const clusterAncestors = []
      const pendingAncestors = []
      let anc = titleCluster.parentElement
      let ancDepth = 0
      while (anc && anc !== document.body && anc !== document.documentElement && ancDepth < 4) {
        const isHeaderRoot = anc.tagName === 'HEADER' || (typeof anc.getAttribute === 'function' && anc.getAttribute('role') === 'banner')
        if (isHeaderRoot) {
          clusterAncestors.push(...pendingAncestors)
          break
        }
        pendingAncestors.push(anc)
        anc = anc.parentElement
        ancDepth += 1
      }

      titleCluster.setAttribute(HEADER_ATTRS.TITLE_CLUSTER, 'true')
      navEl.setAttribute(HEADER_ATTRS.TITLE_NAV, 'true')
      if (slotHost) slotHost.setAttribute(HEADER_ATTRS.TITLE_SLOT_HOST, 'true')
      for (const el of clusterAncestors) el.setAttribute(HEADER_ATTRS.TITLE_CLUSTER_ANCESTOR, 'true')

      const pinHost = document.createElement('span')
      pinHost.setAttribute(HEADER_ATTRS.PIN_HOST, 'true')
      titleCluster.insertBefore(pinHost, navEl)
      setPinHostEl(pinHost)

      const renameHost = document.createElement('span')
      renameHost.setAttribute(HEADER_ATTRS.RENAME_HOST, 'true')

      let currentScope = null
      let currentTitleSpan = null
      const onEnter = () => {
        if (mountedRef.current) setTitleHovered(true)
      }
      const onLeave = () => {
        if (mountedRef.current) setTitleHovered(false)
      }
      const onTitleClick = (e) => {
        titleClickHandlerRef.current?.(e)
      }

      const detachScope = () => {
        if (currentScope) {
          currentScope.removeEventListener('mouseenter', onEnter)
          currentScope.removeEventListener('mouseleave', onLeave)
          currentScope.removeAttribute(HEADER_ATTRS.TITLE_SCOPE)
        }
        if (currentTitleSpan) {
          currentTitleSpan.removeEventListener('click', onTitleClick)
          currentTitleSpan.removeAttribute(HEADER_ATTRS.TITLE_TEXT)
          currentTitleSpan.removeAttribute(HEADER_ATTRS.TITLE_HIDDEN)
          currentTitleSpan.removeAttribute(HEADER_ATTRS.TITLE_EDITABLE)
          if (currentTitleSpan.getAttribute(HEADER_ATTRS.TITLE_TIP_OWNED) === 'true') {
            currentTitleSpan.removeAttribute('title')
            currentTitleSpan.removeAttribute(HEADER_ATTRS.TITLE_TIP_OWNED)
          }
        }
        if (renameHost.parentNode) renameHost.remove()
        currentScope = null
        currentTitleSpan = null
        titleSpanRef.current = null
      }

      const syncTargets = () => {
        if (pinHost.parentElement !== titleCluster || pinHost.nextSibling !== navEl) {
          titleCluster.insertBefore(pinHost, navEl)
        }
        const { scopeEl, titleSpan } = findCurrentTitleTarget(navEl)
        if (!scopeEl || !titleSpan) {
          detachScope()
          setRenameHostEl(null)
          return
        }
        if (currentScope !== scopeEl || currentTitleSpan !== titleSpan) {
          detachScope()
          currentScope = scopeEl
          currentTitleSpan = titleSpan
          titleSpanRef.current = titleSpan
          currentScope.setAttribute(HEADER_ATTRS.TITLE_SCOPE, 'true')
          currentTitleSpan.setAttribute(HEADER_ATTRS.TITLE_TEXT, 'true')
          const hostParent = titleSpan.parentElement || currentScope
          hostParent.insertBefore(renameHost, titleSpan.nextSibling)
          currentScope.addEventListener('mouseenter', onEnter)
          currentScope.addEventListener('mouseleave', onLeave)
          currentTitleSpan.addEventListener('click', onTitleClick)
          setRenameHostEl(renameHost)
        } else {
          const hostParent = currentTitleSpan.parentElement || currentScope
          if (renameHost.parentNode !== hostParent || currentTitleSpan.nextElementSibling !== renameHost) {
            hostParent.insertBefore(renameHost, currentTitleSpan.nextSibling)
          }
        }
      }

      syncTargets()
      const obs = typeof MutationObserver === 'function' ? new MutationObserver(syncTargets) : null
      if (obs) obs.observe(navEl, { childList: true, subtree: true })

      return () => {
        if (obs) obs.disconnect()
        detachScope()
        if (pinHost.parentNode) pinHost.remove()
        titleCluster.removeAttribute(HEADER_ATTRS.TITLE_CLUSTER)
        navEl.removeAttribute(HEADER_ATTRS.TITLE_NAV)
        if (slotHost) slotHost.removeAttribute(HEADER_ATTRS.TITLE_SLOT_HOST)
        for (const el of clusterAncestors) el.removeAttribute(HEADER_ATTRS.TITLE_CLUSTER_ANCESTOR)
        setPinHostEl(null)
        setRenameHostEl(null)
      }
    }, [sid, isBlank])

    const showTitleRenameBar = Boolean(renameHostEl && (titleEditing || titleSaving))

    useLayoutEffect(() => {
      const span = titleSpanRef.current
      if (!span) return undefined
      if (showTitleRenameBar) span.setAttribute(HEADER_ATTRS.TITLE_HIDDEN, 'true')
      else span.removeAttribute(HEADER_ATTRS.TITLE_HIDDEN)
      return () => {
        span.removeAttribute(HEADER_ATTRS.TITLE_HIDDEN)
      }
    }, [showTitleRenameBar])

    useLayoutEffect(() => {
      if (!renameHostEl) return undefined
      if (showTitleRenameBar) renameHostEl.setAttribute(HEADER_ATTRS.RENAME_EDITING, 'true')
      else renameHostEl.removeAttribute(HEADER_ATTRS.RENAME_EDITING)
      return () => {
        renameHostEl.removeAttribute(HEADER_ATTRS.RENAME_EDITING)
      }
    }, [renameHostEl, showTitleRenameBar])

    useLayoutEffect(() => {
      const span = titleSpanRef.current
      if (!span) return undefined
      if (canInlineRename && hasRenameAccess) span.setAttribute(HEADER_ATTRS.TITLE_EDITABLE, 'true')
      else span.removeAttribute(HEADER_ATTRS.TITLE_EDITABLE)
      return () => {
        span.removeAttribute(HEADER_ATTRS.TITLE_EDITABLE)
      }
    }, [renameHostEl, canInlineRename, hasRenameAccess])

    useLayoutEffect(() => {
      const span = titleSpanRef.current
      if (!span) return undefined
      const owned = span.getAttribute(HEADER_ATTRS.TITLE_TIP_OWNED) === 'true'
      const existing = span.getAttribute('title')
      const tipText = displayTitle || String(span.textContent || '').trim()
      if (tipText && (!existing || owned)) {
        span.setAttribute('title', tipText)
        span.setAttribute(HEADER_ATTRS.TITLE_TIP_OWNED, 'true')
      } else if (!tipText && owned) {
        span.removeAttribute('title')
        span.removeAttribute(HEADER_ATTRS.TITLE_TIP_OWNED)
      }
      return () => {
        if (span.getAttribute(HEADER_ATTRS.TITLE_TIP_OWNED) === 'true') {
          span.removeAttribute('title')
          span.removeAttribute(HEADER_ATTRS.TITLE_TIP_OWNED)
        }
      }
    }, [renameHostEl, displayTitle])

    const notifyUser = useCallback((msg, kind = 'ok', action) => {
      if (typeof notify === 'function') notify(msg, kind, action)
    }, [])

    const handleUnreadClick = async (e) => {
      e.stopPropagation()
      if (!sid || unreadBusy) return
      clearDeleteArm()
      if (!canToggleUnread) {
        notifyUser(copy.unreadUnavailable, 'err')
        return
      }
      setUnreadBusy(true)
      try {
        if (canNativeMarkNow) {
          if (isUnread) {
            if (nativeUnread) await sessionStatus.mark(sid, false)
            if (manualUnread && typeof setManualUnread === 'function') setManualUnread(sid, false)
          } else {
            await sessionStatus.mark(sid, true)
            if (manualUnread && typeof setManualUnread === 'function') setManualUnread(sid, false)
          }
        } else if (typeof setManualUnread === 'function') {
          setManualUnread(sid, !manualUnread)
        }
      } catch (err) {
        notifyUser(copy.unreadFailed, 'err')
      } finally {
        if (mountedRef.current) setUnreadBusy(false)
      }
    }

    const handlePinClick = async (e) => {
      e.stopPropagation()
      if (!sid || pinBusy || archived) return
      clearDeleteArm()
      if (!hasPinAccess) {
        notifyUser(copy.pinNoAccess, 'warn')
        return
      }
      const cmds = resolveCommands()
      const targetSvc = cmds.uiWorkspace && typeof cmds.uiWorkspace.pinSession === 'function' && typeof cmds.uiWorkspace.unpinSession === 'function'
        ? cmds.uiWorkspace
        : (cmds.workspaces && typeof cmds.workspaces.pinSession === 'function' && typeof cmds.workspaces.unpinSession === 'function' ? cmds.workspaces : null)
      const fn = targetSvc ? (pinned ? targetSvc.unpinSession : targetSvc.pinSession) : null
      if (typeof fn !== 'function') {
        notifyUser(copy.pinUnavailable, 'err')
        return
      }
      setPinBusy(true)
      try {
        await fn.call(targetSvc, sid)
      } catch (err) {
        notifyUser(pinned ? copy.unpinFailed : copy.pinFailed, 'err')
      } finally {
        if (mountedRef.current) setPinBusy(false)
      }
    }

    const focusRenameInput = (selectAll = true) => {
      const measured = titleSpanRef.current?.getBoundingClientRect?.()?.width
      setEditBaseWidthPx(Number.isFinite(measured) && measured > 0 ? Math.ceil(measured) : null)
      setTitleEditing(true)
      requestAnimationFrame(() => {
        const input = renameInputRef.current
        if (!input) return
        input.focus({ preventScroll: true })
        if (selectAll && typeof input.select === 'function') input.select()
      })
    }

    titleClickHandlerRef.current = (e) => {
      if (!sid || titleSaving || titleEditing) return
      if (!canInlineRename || !hasRenameAccess) return
      e.stopPropagation()
      clearDeleteArm()
      focusRenameInput(true)
    }

    const cancelInlineRename = () => {
      setTitleEditing(false)
      setEditBaseWidthPx(null)
      setTitleDraft(displayTitle)
      if (renameInputRef.current && typeof renameInputRef.current.blur === 'function') {
        renameInputRef.current.blur()
      }
    }

    const submitInlineRename = async (nextRawTitle) => {
      const nextTitle = String(nextRawTitle ?? titleDraft).trim()
      if (!nextTitle || nextTitle === displayTitle) {
        cancelInlineRename()
        return
      }
      if (!hasRenameAccess) {
        notifyUser(copy.renameNoAccess, 'warn')
        return
      }
      setTitleSaving(true)
      try {
        const cmds = resolveCommands()
        let accepted = nextTitle
        let executed = false
        if (cmds.sessions && typeof cmds.sessions.using === 'function') {
          const result = await cmds.sessions.using(
            sid,
            { source: 'workspaceOperation' },
            (ref) => ref.binding.session.rename(nextTitle),
          )
          if (result && result.ok === false) {
            throw new Error((result.error && result.error.message) || copy.renameFailed)
          }
          if (result && result.value && result.value.title) accepted = result.value.title
          executed = true
        } else if (cmds.sessions && typeof cmds.sessions.binding === 'function') {
          const session = cmds.sessions.binding(sid)?.session
          if (session && typeof session.rename === 'function') {
            const result = await session.rename(nextTitle)
            if (result && result.ok === false) {
              throw new Error((result.error && result.error.message) || copy.renameFailed)
            }
            if (result && result.value && result.value.title) accepted = result.value.title
            executed = true
          }
        }
        if (!executed) {
          const outcome = await invokeSessionMenuAction(sid, displayTitle, MENU_IDS.RENAME)
          if (outcome !== 'ok') notifyUser(copy.renameUnavailable, 'warn')
          if (mountedRef.current) {
            setTitleEditing(false)
            setEditBaseWidthPx(null)
          }
          return
        }
        if (typeof setAuthoritativeTitle === 'function') setAuthoritativeTitle(sid, accepted)
        if (mountedRef.current) {
          setTitleDraft(accepted)
          setTitleEditing(false)
          setEditBaseWidthPx(null)
          if (renameInputRef.current && typeof renameInputRef.current.blur === 'function') {
            renameInputRef.current.blur()
          }
        }
      } catch (err) {
        notifyUser(`${copy.renameFailed}：${String((err && err.message) || err)}`, 'err')
        requestAnimationFrame(() => renameInputRef.current?.focus?.({ preventScroll: true }))
      } finally {
        if (mountedRef.current) setTitleSaving(false)
      }
    }

    const handleRenameActionBtn = async (e) => {
      e.stopPropagation()
      if (!sid || titleSaving) return
      clearDeleteArm()
      if (!hasRenameAccess) {
        notifyUser(copy.renameNoAccess, 'warn')
        return
      }
      if (!canInlineRename) {
        try {
          const outcome = await invokeSessionMenuAction(sid, displayTitle, MENU_IDS.RENAME)
          if (outcome !== 'ok') notifyUser(copy.renameUnavailable, 'warn')
        } catch (err) {
          notifyUser(copy.renameFailed, 'err')
        }
        return
      }
      const trimmed = titleDraft.trim()
      if (titleEditing && trimmed && trimmed !== displayTitle) {
        await submitInlineRename(trimmed)
        return
      }
      focusRenameInput(true)
    }

    const handleSessionIdClick = async (e) => {
      e.stopPropagation()
      if (!sid) return
      clearDeleteArm()
      const ok = await copyTextToClipboard(sid)
      if (!mountedRef.current) return
      if (!ok) {
        notifyUser(copy.copyIdFailed, 'err')
        return
      }
      setCopied(true)
      if (copiedTimerRef.current) clearTimeout(copiedTimerRef.current)
      copiedTimerRef.current = setTimeout(() => {
        copiedTimerRef.current = null
        if (mountedRef.current) setCopied(false)
      }, TIMING.COPIED_FEEDBACK_MS)
    }

    const handleMoveToggle = async (e) => {
      e.stopPropagation()
      if (!sid || moveBusy) return
      clearDeleteArm()
      if (openPopover === POPOVER_KIND.MOVE) {
        closePopover()
        return
      }
      if (!canMove) {
        notifyUser((moveCapability && moveCapability.reason) || copy.moveUnavailable, 'warn')
        return
      }
      setOpenPopover(POPOVER_KIND.MOVE)
      setMoveState({ loading: true, items: [], curPath: null, error: null })
      try {
        const [ws, sess] = await Promise.all([
          postJSON('/archived-sessions/workspaces', {}),
          postJSON('/archived-sessions/sessions', {}),
        ])
        if (!mountedRef.current) return
        const items = (ws && Array.isArray(ws.items)) ? ws.items : []
        const cur = ((sess && Array.isArray(sess.items)) ? sess.items : []).find((x) => x && String(x.sessionId) === sid)
        const curPath = cur?.hasWorkspace === false ? null : (cur && cur.workspacePath)
          || (typeof getSessionCwd === 'function' ? getSessionCwd(sid) : null)
          || summary?.cwd
          || null
        setMoveState({ loading: false, items, curPath, currentId: cur?.workspaceId, error: null })
      } catch (err) {
        if (mountedRef.current) {
          setMoveState({ loading: false, items: [], curPath: null, error: String((err && err.message) || err) || copy.moveLoadFailed })
        }
      }
    }

    const handleSelectWorkspace = async (w) => {
      if (!w || moveBusy) return
      const isCur = moveState.currentId ? moveState.currentId === w.workspaceId : Boolean(moveState.curPath && sameWorkspacePath(w.path, moveState.curPath))
      if (isCur) return
      closePopover()
      setMoveBusy(true)
      try {
        const targetLabel = w.title || pathTail(w.path) || w.workspaceId || ''
        await moveSession({ sessionId: sid, targetPath: w.path, targetWorkspaceId: w.workspaceId, targetLabel })
      } finally {
        if (mountedRef.current) setMoveBusy(false)
      }
    }

    const handleDeleteClick = async (e) => {
      e.stopPropagation()
      if (!sid || deleteBusy) return
      closePopover()
      if (!canDelete) {
        notifyUser(copy.deleteUnavailable, 'err')
        return
      }
      if (!deleteArmed) {
        setDeleteArmed(true)
        if (deleteArmTimerRef.current) clearTimeout(deleteArmTimerRef.current)
        deleteArmTimerRef.current = setTimeout(() => {
          deleteArmTimerRef.current = null
          if (mountedRef.current) setDeleteArmed(false)
        }, TIMING.DELETE_ARM_TIMEOUT_MS)
        return
      }
      clearDeleteArm()
      if (typeof deleteSession === 'function') {
        setDeleteBusy(true)
        try {
          await deleteSession(sid)
        } finally {
          if (mountedRef.current) setDeleteBusy(false)
        }
      } else if (typeof openDeleteConfirm === 'function') {
        openDeleteConfirm(sid)
      }
    }

    const runUnarchive = useCallback(async (targetSid) => {
      const cmds = resolveCommands()
      const unarchiveFn = (cmds.uiWorkspace && typeof cmds.uiWorkspace.unarchiveSession === 'function')
        ? (id) => cmds.uiWorkspace.unarchiveSession(id)
        : (cmds.workspaces && typeof cmds.workspaces.unarchiveSession === 'function')
          ? (id) => cmds.workspaces.unarchiveSession(id)
          : canFallbackArchive
            ? (id) => postJSON('/archived-sessions/restore', { sessionId: id })
            : null
      if (!unarchiveFn) {
        notifyUser(copy.archiveUnavailable, 'err')
        return
      }
      await unarchiveFn(targetSid)
      if (!hasNativeWorkspaceState && mountedRef.current && targetSid === sid) setFallbackArchived(false)
      notifyUser(copy.unarchivedToast, 'ok')
    }, [canFallbackArchive, copy, hasNativeWorkspaceState, notifyUser, sid])

    const runArchive = useCallback(async (targetSid, stopActivity = false) => {
      const cmds = resolveCommands()
      const archiveFn = (cmds.uiWorkspace && typeof cmds.uiWorkspace.archiveSession === 'function')
        ? (id, opts) => cmds.uiWorkspace.archiveSession(id, opts)
        : (cmds.workspaces && typeof cmds.workspaces.archiveSession === 'function')
          ? (id, opts) => cmds.workspaces.archiveSession(id, opts)
          : (!stopActivity && canFallbackArchive)
            ? (id) => postJSON('/archived-sessions/archive', { sessionId: id })
            : null

      if (!archiveFn) {
        notifyUser(copy.archiveUnavailable, 'err')
        return
      }
      try {
        await archiveFn(targetSid, stopActivity ? { stopActivity: true } : undefined)
        if (!hasNativeWorkspaceState && mountedRef.current && targetSid === sid) setFallbackArchived(true)
        notifyUser(
          stopActivity ? copy.stoppedArchivedToast : copy.archivedToast,
          'ok',
          {
            label: copy.undoArchive,
            busyLabel: '…',
            onAction: () => runUnarchive(targetSid).catch((err) => {
              notifyUser(`${copy.unarchiveFailed}：${String((err && err.message) || err)}`, 'err')
            }),
          },
        )
      } catch (err) {
        const activeRefusal = isActiveSessionArchiveRefusal(err)
        if (!stopActivity && activeRefusal !== null) {
          notifyUser(copy.archiveActivePrompt, 'warn', {
            label: copy.stopAndArchive,
            busyLabel: '…',
            onAction: () => runArchive(targetSid, true),
          })
          return
        }
        notifyUser(`${copy.archiveFailed}：${String((err && err.message) || err)}`, 'err')
      }
    }, [canFallbackArchive, copy, hasNativeWorkspaceState, notifyUser, runUnarchive, sid])

    const handleArchiveClick = async (e) => {
      e.stopPropagation()
      if (!sid || archiveBusy) return
      clearDeleteArm()
      closePopover()
      if (!hasArchiveAccess) {
        notifyUser(copy.archiveNoAccess, 'warn')
        return
      }
      if (!canNativeArchive && !canFallbackArchive) {
        notifyUser(copy.archiveUnavailable, 'err')
        return
      }
      setArchiveBusy(true)
      try {
        if (archived) {
          await runUnarchive(sid)
        } else {
          await runArchive(sid, false)
        }
      } catch (err) {
        notifyUser(`${archived ? copy.unarchiveFailed : copy.archiveFailed}：${String((err && err.message) || err)}`, 'err')
      } finally {
        if (mountedRef.current) setArchiveBusy(false)
      }
    }

    const handleRevealClick = async (e) => {
      e.stopPropagation()
      if (!sid || revealBusy || typeof document === 'undefined') return
      clearDeleteArm()
      closePopover()
      if (typeof isTrashedOrPurged === 'function' && isTrashedOrPurged(sid)) {
        notifyUser(copy.revealTrashed, 'warn')
        return
      }
      if (isSubagent) {
        notifyUser(copy.revealSubagent, 'warn')
        return
      }

      const seq = ++activeRevealSeq
      setRevealBusy(true)
      try {
        const opened = await ensureSidebarExpanded(seq, layout)
        if (seq !== activeRevealSeq || !mountedRef.current) return
        if (!opened) {
          notifyUser(copy.revealSidebarClosed, 'warn')
          return
        }

        let listArea = document.querySelector(HEADER_ATTRS.SIDEBAR_LIST_AREA)
        if (!listArea) {
          notifyUser(copy.revealMissing, 'warn')
          return
        }

        if (listArea.getAttribute(HEADER_ATTRS.VIEW_ATTR) === HEADER_ATTRS.VIEW_MESSAGES) {
          window.dispatchEvent(new CustomEvent(HEADER_ATTRS.ENSURE_WORKSPACES_EVENT))
          await nextFrame()
          if (seq !== activeRevealSeq || !mountedRef.current) return
          listArea = document.querySelector(HEADER_ATTRS.SIDEBAR_LIST_AREA) || listArea
          if (listArea.getAttribute(HEADER_ATTRS.VIEW_ATTR) === HEADER_ATTRS.VIEW_MESSAGES) {
            const tab = document.querySelector(HEADER_ATTRS.WORKSPACES_TAB)
            if (tab && typeof tab.click === 'function') {
              tab.click()
              await nextFrame()
              if (seq !== activeRevealSeq || !mountedRef.current) return
            }
          }
        }

        const sidebarHeader = document.querySelector(HEADER_ATTRS.SIDEBAR_HEADER)
        const searchInput = sidebarHeader ? sidebarHeader.querySelector('input') : null
        if (searchInput && searchInput.value) {
          const clearBtn = searchInput.parentElement
            ? searchInput.parentElement.querySelector('button:not([aria-expanded])')
            : null
          if (clearBtn && typeof clearBtn.click === 'function') {
            clearBtn.click()
            await nextFrame()
            await nextFrame()
            if (seq !== activeRevealSeq || !mountedRef.current) return
            listArea = document.querySelector(HEADER_ATTRS.SIDEBAR_LIST_AREA) || listArea
          }
        }

        let targetRow = findVisibleSessionRow(listArea, sid)

        if (!targetRow) {
          const hasWorkspacesTree = listArea.querySelector('[role="treeitem"][data-row-key^="workspace:"]') !== null
          if (hasWorkspacesTree) {
            const wsItems = (wsSnap && Array.isArray(wsSnap.items)) ? wsSnap.items : []
            const chain = resolveWorkspaceChainForSession(wsItems, sid)
            let targetGroupKey = chain.groupKey
            let ancestorKeys = chain.ancestorKeys
            if (!chain.found) {
              const inferredKey = findGroupKeyFromRenderedTrees(listArea, sid)
              if (inferredKey !== null) {
                targetGroupKey = inferredKey
                ancestorKeys = [inferredKey]
              }
            }

            for (const key of ancestorKeys) {
              if (seq !== activeRevealSeq) return
              const wsRow = listArea.querySelector(
                `[role="treeitem"][data-row-key="workspace:${escapeAttrVal(key)}"]`,
              )
              if (wsRow && wsRow.getAttribute('aria-expanded') === 'false') {
                wsRow.click()
                await nextFrame()
                await nextFrame()
                if (seq !== activeRevealSeq || !mountedRef.current) return
              }
            }

            targetRow = findVisibleSessionRow(listArea, sid)
            if (!targetRow) {
              let stalls = 0
              let prevGroupCount = -1
              for (let step = 0; step < TIMING.MAX_OVERFLOW_STEPS; step++) {
                if (seq !== activeRevealSeq || !mountedRef.current) return
                targetRow = findVisibleSessionRow(listArea, sid)
                if (targetRow) break
                const overflowBtn = listArea.querySelector(
                  `[data-row-key="overflow:${escapeAttrVal(targetGroupKey)}"]`,
                )
                if (!overflowBtn || overflowBtn.getAttribute('aria-expanded') === 'true') break
                if (overflowBtn.style && overflowBtn.style.display === 'none') break
                const scope = overflowBtn.parentElement
                const curCount = scope
                  ? scope.querySelectorAll('[role="treeitem"][data-row-key^="session:"]').length
                  : 0
                const prevText = overflowBtn.textContent || ''
                overflowBtn.click()
                await nextFrame()
                await nextFrame()
                if (seq !== activeRevealSeq || !mountedRef.current) return
                targetRow = findVisibleSessionRow(listArea, sid)
                if (targetRow) break
                const nextBtn = listArea.querySelector(
                  `[data-row-key="overflow:${escapeAttrVal(targetGroupKey)}"]`,
                )
                const nextCount = scope && scope.isConnected
                  ? scope.querySelectorAll('[role="treeitem"][data-row-key^="session:"]').length
                  : curCount
                const textChanged = Boolean(nextBtn && (nextBtn.textContent || '') !== prevText)
                if (nextCount <= curCount && !textChanged && prevGroupCount === curCount) {
                  if (++stalls >= TIMING.STALL_LIMIT) break
                } else {
                  stalls = 0
                }
                prevGroupCount = curCount
              }
            }
          }
        }

        if (seq !== activeRevealSeq || !mountedRef.current) return
        if (!targetRow) {
          notifyUser(archived ? copy.revealArchivedHidden : copy.revealMissing, 'warn')
          return
        }

        const scrollport = document.querySelector(HEADER_ATTRS.SIDEBAR_SCROLLPORT)
        if (scrollport && scrollport.scrollHeight - scrollport.clientHeight - scrollport.scrollTop > 1) {
          scrollport.scrollTop = scrollport.scrollHeight - scrollport.clientHeight
          await nextFrame()
          if (seq !== activeRevealSeq || !mountedRef.current) return
        }

        const reduced = prefersReducedMotion()
        if (listArea.scrollHeight > listArea.clientHeight + 1) {
          const listRect = listArea.getBoundingClientRect()
          const rowRect = targetRow.getBoundingClientRect()
          const nextTop = computeRevealScrollTop({
            rowTop: rowRect.top,
            rowHeight: rowRect.height || 32,
            listTop: listRect.top,
            listHeight: listRect.height,
            currentScrollTop: listArea.scrollTop,
            scrollHeight: listArea.scrollHeight,
            stickyClearance: TIMING.STICKY_CLEARANCE_PX,
          })
          if (typeof listArea.scrollTo === 'function') {
            listArea.scrollTo({ top: nextTop, behavior: reduced ? 'auto' : 'smooth' })
          } else {
            listArea.scrollTop = nextTop
          }
        } else if (typeof targetRow.scrollIntoView === 'function') {
          targetRow.scrollIntoView({ block: 'center', behavior: reduced ? 'auto' : 'smooth' })
        }

        if (typeof targetRow.focus === 'function') {
          targetRow.focus({ preventScroll: true })
        }
        flashSessionRow(targetRow)
      } finally {
        if (mountedRef.current && seq === activeRevealSeq) setRevealBusy(false)
      }
    }

    if (!sid || isBlank) return null

    const unreadDisabled = unreadBusy || !canToggleUnread
    const unreadTitle = !canToggleUnread
      ? copy.unreadUnavailable
      : canNativeMarkNow
        ? (isUnread ? copy.readLabel : copy.unreadLabel)
        : (isUnread ? copy.readManualLabel : copy.unreadManualLabel)

    const pinDisabled = pinBusy || archived || !canNativePin || !hasPinAccess
    const pinTitle = archived
      ? copy.pinArchivedDisabled
      : !canNativePin
        ? copy.pinUnavailable
        : !hasPinAccess
          ? copy.pinNoAccess
          : (pinned ? copy.unpinLabel : copy.pinLabel)

    const archiveDisabled = archiveBusy || (!canNativeArchive && !canFallbackArchive) || !hasArchiveAccess
    const archiveTitle = !canNativeArchive && !canFallbackArchive
      ? copy.archiveUnavailable
      : !hasArchiveAccess
        ? copy.archiveNoAccess
        : (archived ? copy.unarchiveLabel : copy.archiveLabel)

    const canRefreshTitle = typeof postJSON === 'function'

    const handleRefreshTitleClick = async () => {
      if (!sid || titleRefreshing || !canRefreshTitle) return
      setTitleRefreshing(true)
      try {
        const res = await postJSON('/archived-sessions/refresh-title', { sessionId: sid })
        if (!mountedRef.current) return
        if (res && res.ok && res.title) {
          setAuthoritativeTitle?.(sid, String(res.title))
          setTitleDraft(String(res.title))
          notifyUser(copy.refreshTitleSuccess, 'ok')
        } else {
          notifyUser((res && res.error) || copy.refreshTitleFailed, 'warn')
        }
      } catch (err) {
        if (!mountedRef.current) return
        notifyUser((err && err.message) || copy.refreshTitleFailed, 'warn')
      } finally {
        if (mountedRef.current) setTitleRefreshing(false)
      }
    }

    const moveDisabled = moveBusy || !canMove
    const moveTitle = !canMove
      ? ((moveCapability && moveCapability.reason) || copy.moveUnavailable)
      : copy.moveLabel

    const moveOpen = openPopover === POPOVER_KIND.MOVE
    const idParts = splitSessionIdPrefix(sid, 8)
    const sizeLabel = formatStorageBytes(sizeBytes)
    const renameDirty = titleDraft.trim() !== '' && titleDraft.trim() !== displayTitle
    const renameDisabled = titleSaving || !canRename || !hasRenameAccess
    const renameTriggerTooltip = !canRename
      ? copy.renameUnavailable
      : !hasRenameAccess
        ? copy.renameNoAccess
        : copy.renameButtonTooltip
    const renameSaveTooltip = renameDirty ? copy.renameSaveTooltip : copy.renameSaveDisabledTooltip
    const renameInputWidth = editBaseWidthPx && !renameDirty
      ? `${Math.max(56, Math.min(680, editBaseWidthPx + 4))}px`
      : `${estimateInputCh(titleDraft || displayTitle)}ch`

    const pinButtonNode = (
      <button
        type="button"
        data-dsm-hdr-act="pin"
        className={(pinHostEl ? 'dsm-hdr-pin' : 'dsm-hdr-act') + (pinned ? (pinHostEl ? ' dsm-hdr-pin--active' : ' dsm-hdr-act--unread') : '')}
        disabled={pinDisabled}
        aria-pressed={pinned}
        aria-label={pinTitle}
        title={pinTitle}
        onClick={handlePinClick}
      >
        {pinBusy ? <SpinnerIcon /> : <PinIcon pinned={pinned} />}
      </button>
    )

    const inlineRenameBarNode = showTitleRenameBar ? (
      <span
        className={'dsm-hdr-rename-bar' + (titleEditing ? ' dsm-hdr-rename-bar--focus' : '')}
        data-dsm-hdr-rename-bar=""
        onClick={(e) => e.stopPropagation()}
        onPointerDown={(e) => e.stopPropagation()}
      >
        <input
          ref={renameInputRef}
          type="text"
          className="dsm-hdr-rename-input"
          value={titleDraft}
          disabled={!canInlineRename || !hasRenameAccess || titleSaving}
          readOnly={!canInlineRename || !hasRenameAccess}
          placeholder={copy.renamePlaceholder}
          aria-label={copy.renameInputLabel}
          style={{ width: renameInputWidth }}
          onFocus={() => setTitleEditing(true)}
          onBlur={(e) => {
            if (e.currentTarget.parentElement && e.relatedTarget && e.currentTarget.parentElement.contains(e.relatedTarget)) {
              return
            }
            if (!titleSaving) {
              setTitleEditing(false)
              setEditBaseWidthPx(null)
              setTitleDraft(displayTitle)
            }
          }}
          onCompositionStart={() => { composingRef.current = true }}
          onCompositionEnd={() => { composingRef.current = false }}
          onChange={(e) => setTitleDraft(e.target.value)}
          onKeyDown={(e) => {
            if (e.nativeEvent.isComposing || e.keyCode === 229 || composingRef.current) return
            if (e.key === 'Enter') {
              e.preventDefault()
              e.stopPropagation()
              submitInlineRename()
            } else if (e.key === 'Escape') {
              e.preventDefault()
              e.stopPropagation()
              cancelInlineRename()
            }
          }}
        />
        <button
          type="button"
          data-dsm-hdr-act="rename"
          className={'dsm-hdr-rename-btn' + (renameDirty ? ' dsm-hdr-rename-btn--save' : '')}
          disabled={renameDisabled || !renameDirty}
          aria-label={copy.renameSaveTooltip}
          title={renameSaveTooltip}
          onMouseDown={(e) => e.preventDefault()}
          onClick={handleRenameActionBtn}
        >
          {titleSaving ? <SpinnerIcon size={13} /> : <CheckIcon size={14} />}
        </button>
        <button
          type="button"
          data-dsm-hdr-act="rename-cancel"
          className="dsm-hdr-rename-cancel"
          disabled={titleSaving}
          aria-label={copy.renameCancelTooltip}
          title={copy.renameCancelTooltip}
          onMouseDown={(e) => e.preventDefault()}
          onClick={(e) => {
            e.stopPropagation()
            cancelInlineRename()
          }}
        >
          <CloseIcon size={14} />
        </button>
      </span>
    ) : (
      <button
        type="button"
        data-dsm-hdr-act="rename"
        className={'dsm-hdr-rename-trigger' + (titleHovered ? ' dsm-hdr-rename-trigger--hover' : '')}
        disabled={renameDisabled}
        aria-label={renameTriggerTooltip}
        title={renameTriggerTooltip}
        onMouseDown={(e) => e.preventDefault()}
        onClick={handleRenameActionBtn}
      >
        <RenameIcon />
      </button>
    )

    const actions = (
      <div className="dsm-hdr-shell">
        <div className="dsm-hdr-acts" role="group" aria-label={copy.groupLabel}>
          {!pinHostEl && pinButtonNode}

          {/* Group 1: State & Navigation */}
          <button
            type="button"
            data-dsm-hdr-act="unread"
            className={'dsm-hdr-act' + (isUnread ? ' dsm-hdr-act--unread' : '')}
            disabled={unreadDisabled}
            aria-pressed={isUnread}
            aria-label={unreadTitle}
            title={unreadTitle}
            onClick={handleUnreadClick}
          >
            {unreadBusy ? <SpinnerIcon /> : <UnreadIcon unread={isUnread} />}
          </button>
          <button
            type="button"
            data-dsm-hdr-act="reveal"
            className="dsm-hdr-act"
            disabled={revealBusy}
            aria-busy={revealBusy || undefined}
            aria-label={copy.revealLabel}
            title={copy.revealLabel}
            onClick={handleRevealClick}
          >
            {revealBusy ? <SpinnerIcon /> : <GpsLocateIcon />}
          </button>
          <button
            type="button"
            data-dsm-hdr-act="export-image"
            className="dsm-hdr-act"
            aria-label={copy.exportImageLabel}
            title={copy.exportImageLabel}
            onClick={() => {
              closeQuickActions()
              openSessionImageExport(sid)
            }}
          >
            <ExportImageIcon />
          </button>

          <span className="dsm-hdr-sep" aria-hidden="true" />

          {/* Group 3: Title & Filing / Lifecycle */}
          <button
            type="button"
            data-dsm-hdr-act="refresh-title"
            className="dsm-hdr-act"
            disabled={!canRefreshTitle || titleRefreshing}
            aria-busy={titleRefreshing || undefined}
            aria-label={canRefreshTitle ? copy.refreshTitleLabel : copy.refreshTitleUnavailable}
            title={canRefreshTitle ? copy.refreshTitleLabel : copy.refreshTitleUnavailable}
            onClick={handleRefreshTitleClick}
          >
            {titleRefreshing ? <SpinnerIcon /> : <RefreshTitleIcon />}
          </button>
          <button
            ref={moveBtnRef}
            type="button"
            data-dsm-hdr-act="move"
            className={'dsm-hdr-act dsm-hdr-act--menu' + (moveOpen ? ' dsm-hdr-act--open' : '')}
            disabled={moveDisabled}
            aria-busy={moveBusy || undefined}
            aria-haspopup="menu"
            aria-expanded={moveOpen}
            aria-label={moveTitle}
            title={moveTitle}
            onClick={handleMoveToggle}
          >
            {moveBusy ? <SpinnerIcon /> : <MoveSessionIcon />}
            <ChevronDownIcon />
          </button>
          <button
            type="button"
            data-dsm-hdr-act="archive"
            className={'dsm-hdr-act' + (archived ? ' dsm-hdr-act--archived' : '')}
            disabled={archiveDisabled}
            aria-pressed={archived}
            aria-label={archiveTitle}
            title={archiveTitle}
            onClick={handleArchiveClick}
          >
            {archiveBusy ? <SpinnerIcon /> : <ArchiveIcon archived={archived} />}
          </button>

          <span className="dsm-hdr-sep" aria-hidden="true" />

          {/* Group 4: Destructive (red, 2-click arm with '?') */}
          <button
            ref={deleteBtnRef}
            type="button"
            data-dsm-hdr-act="delete"
            data-armed={deleteArmed ? 'true' : 'false'}
            className={'dsm-hdr-act dsm-hdr-act--danger' + (deleteArmed ? ' dsm-hdr-act--danger-armed' : '')}
            disabled={!canDelete || deleteBusy}
            aria-busy={deleteBusy || undefined}
            aria-label={!canDelete ? copy.deleteUnavailable : (deleteArmed ? copy.deleteArmLabel : copy.deleteLabel)}
            title={!canDelete ? copy.deleteUnavailable : (deleteArmed ? copy.deleteArmLabel : copy.deleteLabel)}
            onClick={handleDeleteClick}
          >
            {deleteBusy ? <SpinnerIcon /> : (deleteArmed ? <QuestionIcon /> : <TrashIcon />)}
          </button>
        </div>

        {/* Standalone Identity & Disk Footprint outside action toolbar frame */}
        <div className="dsm-hdr-meta">
          {quickOpen && pinHostEl && pinButtonNode}
          <button
            ref={idChipRef}
            type="button"
            data-dsm-hdr-act="session-id"
            className={'dsm-hdr-idchip' + (copied ? ' dsm-hdr-idchip--copied' : '')}
            aria-label={`${sid} - ${copy.sessionIdHoverHint}`}
            onMouseEnter={() => setIdHovered(true)}
            onMouseLeave={() => setIdHovered(false)}
            onFocus={() => setIdHovered(true)}
            onBlur={() => setIdHovered(false)}
            onClick={handleSessionIdClick}
          >
            {copied ? <CheckIcon size={12} /> : <HashIdIcon />}
            <span className="dsm-hdr-idchip-txt">{idParts.prefix}</span>
          </button>

          {sizeLabel && (
            <span
              data-dsm-hdr-meta="size"
              className="dsm-hdr-size"
              title={`${copy.storageTitlePrefix}${sizeLabel} (${Number(sizeBytes).toLocaleString()} B)`}
            >
              <StorageDiskIcon />
              <span>{sizeLabel}</span>
            </span>
          )}
        </div>
      </div>
    )

    return (
      <>
        {pinHostEl && !quickOpen && typeof createPortal === 'function' ? createPortal(pinButtonNode, pinHostEl) : null}
        {renameHostEl && inlineRenameBarNode && typeof createPortal === 'function'
          ? createPortal(inlineRenameBarNode, renameHostEl)
          : null}

        <button
          ref={toggleRef}
          className={'dsm-hdr-act dsm-hdr-toggle' + (quickOpen ? ' dsm-hdr-act--open' : '')}
          type="button"
          title={copy.groupLabel}
          aria-label={copy.groupLabel}
          aria-expanded={quickOpen}
          onClick={() => quickOpen ? closeQuickActions() : setQuickOpen(true)}
        >
          <svg aria-hidden="true" width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.35">
            <rect x="2" y="2" width="4.5" height="4.5" rx="1" />
            <rect x="9.5" y="2" width="4.5" height="4.5" rx="1" />
            <rect x="2" y="9.5" width="4.5" height="4.5" rx="1" />
            <rect x="9.5" y="9.5" width="4.5" height="4.5" rx="1" />
          </svg>
        </button>
        {quickOpen ? (
          <HeaderPopover
            open
            toolbar
            nestedOpen={moveOpen}
            anchorRef={toggleRef}
            label={copy.groupLabel}
            onClose={closeQuickActions}
          >
            {actions}
          </HeaderPopover>
        ) : actions}

        <AnchorFloatPill
          visible={idHovered && !copied}
          anchorRef={idChipRef}
          role="tooltip"
          variant="id"
          marker="id-tooltip"
        >
          <span>{sid}</span>
        </AnchorFloatPill>

        <AnchorFloatPill
          visible={copied}
          anchorRef={idChipRef}
          role="status"
          variant="copied"
          marker="copy"
        >
          <CheckIcon size={12} />
          <span>{copy.copiedToast}</span>
        </AnchorFloatPill>

        <HeaderPopover
          open={moveOpen}
          anchorRef={moveBtnRef}
          label={copy.moveMenuLabel}
          onClose={closePopover}
        >
          {moveState.loading ? (
            <div className="dsm-hdr-pop-note"><SpinnerIcon /><span>{copy.moveLoading}</span></div>
          ) : moveState.error ? (
            <div className="dsm-hdr-pop-note dsm-hdr-pop-err">{moveState.error}</div>
          ) : !moveState.items.length ? (
            <div className="dsm-hdr-pop-note">{copy.moveEmpty}</div>
          ) : (
            moveState.items.map((w) => {
              const isCur = moveState.currentId ? moveState.currentId === w.workspaceId : Boolean(moveState.curPath && sameWorkspacePath(w.path, moveState.curPath))
              const name = w.title || pathTail(w.path) || w.workspaceId
              return (
                <button
                  key={w.workspaceId || w.path}
                  type="button"
                  role="menuitem"
                  className="dsm-hdr-pop-item"
                  disabled={isCur}
                  title={isCur ? copy.moveCurrentTitle : w.path}
                  onClick={() => handleSelectWorkspace(w)}
                >
                  <span className="dsm-hdr-pop-name">{name}</span>
                  {isCur && <span className="dsm-hdr-pop-badge">{copy.moveCurrentBadge}</span>}
                </button>
              )
            })
          )}
        </HeaderPopover>
      </>
    )
  }

  ctx.effect(() => {
    if (typeof document === 'undefined') return () => {}
    const tag = document.createElement('style')
    tag.dataset.dsm = HEADER_SLOT.STYLE_KEY
    tag.textContent = HEADER_ACTIONS_CSS
    document.head.appendChild(tag)
    return () => {
      activeRevealSeq += 1
      clearRevealHighlight()
      tag.remove()
    }
  }, 'dsm: header-actions styles')

  ctx.effect(
    () =>
      ctx.slots.inject(HEADER_SLOT.NAME, () =>
        ctx.slots.register(
          {
            name: HEADER_SLOT.NAME,
            id: HEADER_SLOT.ID,
            order: HEADER_SLOT.ORDER,
          },
          HeaderActionsSeat,
        ),
      ),
    'dsm: session header actions seat',
  )
}
