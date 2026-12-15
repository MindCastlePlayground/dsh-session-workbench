/**
 * Turn / Selection / Session-to-Image export UI:
 * - Registers a native-matched icon button in `conversation.chat.assistant-actions`
 *   at the bottom of every assistant turn (next to Copy & Fork).
 * - Shares the chat selection toolbar with Quote, or shows a standalone
 *   export button for selections that don't have a native toolbar.
 * - Opens a streamlined, preview-first export modal with progressive disclosure
 *   for content and canvas options (userInput=off, tools=off, duration=off,
 *   mermaid=on, reasoning=off, plus format/theme/width).
 */

import React, { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import {
  copyImageBlobToClipboard,
  downloadBlob,
  fetchPlantUmlSvg,
  isDarkThemeActive,
  renderMermaidSvg,
} from '../diagrams/image-utils.js'
import {
  extractSessionDiagrams,
  filterItemsForTurn,
  rasterizeElementToImageBlob,
  renderSessionExportHtml,
} from './render.js'
import { serializeSelectionRangeToMarkdown } from './selection.js'

export const OPEN_SESSION_IMAGE_EXPORT_EVENT = 'dswb:open-session-image-export'

const EXPORT_ATTRS = Object.freeze({
  STYLE: 'data-dswb-session-export-style',
  TURN_BTN: 'data-dswb-turn-export',
  SEL_PILL: 'data-dswb-sel-export',
  DIAGRAM_IGNORE: 'data-dswb-diagram-ignore',
  TURN_TAIL: 'data-turn-tail',
  OPTS_TRIGGER: 'data-dswb-se-opts-trigger',
  OPTS_POPOVER: 'data-dswb-se-opts-popover',
})

const EXPORT_SCOPE = Object.freeze({
  TURN: 'turn',
  ALL: 'all',
  SELECTION: 'selection',
})

const EXPORT_FORMAT = Object.freeze({
  PNG: 'png',
  JPG: 'jpg',
})

const EXPORT_THEME = Object.freeze({
  AUTO: 'auto',
  LIGHT: 'light',
  DARK: 'dark',
})

const EXPORT_STATUS = Object.freeze({
  IDLE: 'idle',
  OK: 'ok',
  ERR: 'err',
})

const EXPORT_WIDTH_OPTIONS = Object.freeze([
  { value: 480, label: '480' },
  { value: 800, label: '800' },
  { value: 1080, label: '1080' },
])

const EXPORT_THEME_OPTIONS = Object.freeze([
  { id: EXPORT_THEME.AUTO, label: '跟随系统主题' },
  { id: EXPORT_THEME.LIGHT, label: '浅色主题' },
  { id: EXPORT_THEME.DARK, label: '深色主题' },
])

const COPY_FEEDBACK_MS = 2200

const EXPORT_MODAL_CSS = `
button.dswb-se-turn-btn[${EXPORT_ATTRS.TURN_BTN}="1"]{
  appearance:none;-webkit-appearance:none;box-sizing:border-box;
  display:inline-flex;align-items:center;justify-content:center;
  width:var(--dswb-se-btn-w,calc(28px + var(--dsh-content-font-delta,0px)));
  height:var(--dswb-se-btn-h,calc(28px + var(--dsh-content-font-delta,0px)));
  margin:0;padding:6px;border:none;outline:none;box-shadow:none;
  border-radius:var(--dswb-se-btn-r,var(--dsw-radius-sm,8px));
  background:transparent;background-color:transparent;
  color:var(--dswb-se-btn-color,var(--dsw-alias-label-tertiary,var(--dsw-alias-label-secondary,#8e939a)));
  font:inherit;line-height:1;cursor:pointer;flex:none;vertical-align:middle;
  transition:background-color .14s ease,color .14s ease,transform .1s ease;
}
button.dswb-se-turn-btn[${EXPORT_ATTRS.TURN_BTN}="1"] svg{
  width:var(--dswb-se-icon-size,calc(16px + var(--dsh-content-font-delta,0px)));
  height:var(--dswb-se-icon-size,calc(16px + var(--dsh-content-font-delta,0px)));
  display:block;flex:none;
}
@media (hover:hover){
  button.dswb-se-turn-btn[${EXPORT_ATTRS.TURN_BTN}="1"]:hover:not(:disabled){
    background:var(--dsw-alias-interactive-bg-hover,rgba(255,255,255,.08));
    color:var(--dsw-alias-label-secondary,var(--dsw-alias-label-primary,inherit));
  }
}
button.dswb-se-turn-btn[${EXPORT_ATTRS.TURN_BTN}="1"]:active:not(:disabled){
  background:var(--dsw-alias-interactive-bg-active,var(--dsw-alias-interactive-bg-hover,rgba(255,255,255,.12)));
  color:var(--dsw-alias-label-primary,inherit);
  transform:scale(.95);
}
button.dswb-se-turn-btn[${EXPORT_ATTRS.TURN_BTN}="1"]:disabled{
  opacity:.4;cursor:default;
}
button.dswb-se-turn-btn[${EXPORT_ATTRS.TURN_BTN}="1"]:focus-visible{
  outline:var(--dsw-focus-ring-width,2px) solid var(--dsw-focus-ring-color,var(--dsw-alias-state-business-primary,#4f6ef7));outline-offset:1px;
}

.dswb-se-sel-action,.dswb-se-sel-pill{
  appearance:none;-webkit-appearance:none;box-sizing:border-box;
  display:inline-flex;align-items:center;justify-content:center;
  margin:0;padding:5px 10px;border:0;border-radius:0;background:transparent;
  color:var(--dsw-alias-label-primary,inherit);
  font:var(--dsw-font-xs-13,13px/20px system-ui,sans-serif);
  white-space:nowrap;cursor:pointer;
}
.dswb-se-sel-action{align-self:stretch}
.dswb-se-sel-pill{position:fixed;z-index:2147483590}
.dswb-se-sel-pill,
[data-text-interaction-surface]:has(> .dswb-se-sel-action){
  border-radius:999px;corner-shape:round;overflow:hidden;
  background:var(--dsw-alias-button-floating-fill,var(--dsw-alias-bg-overlay,Canvas));
  --dsw-elevation-stroke-color:var(--dsw-alias-border-l3);
  box-shadow:var(--dsw-elevation-panel);
}
@media (hover:hover){
  .dswb-se-sel-action:hover,
  .dswb-se-sel-pill:hover{
    background:var(--dsw-alias-button-floating-hover,var(--dsw-alias-interactive-bg-hover-solid,rgba(128,128,128,.16)));
  }
}
.dswb-se-sel-action:focus-visible,
.dswb-se-sel-pill:focus-visible{
  background:var(--dsw-alias-button-floating-hover,var(--dsw-alias-interactive-bg-hover-solid,rgba(128,128,128,.16)));
}
[data-selection-action-bar]:has(> button) .dswb-se-sel-action,
[data-text-interaction-surface] > [data-slot="conversation.chat.text-interaction"]:has(> button) + .dswb-se-sel-action{
  box-shadow:inset 1px 0 var(--dsw-alias-border-l2,var(--dsw-alias-border-l3,rgba(128,128,128,.22)));
}
/* DSH 0.2 positions a single Quote button, without the selection-actions slot. */
[data-text-interaction-surface]:has(> .dswb-se-sel-action){
  display:inline-flex;align-items:center;gap:0;padding:0;
}
/* Keep specificity below the native :hover and :focus-visible rules. */
:where([data-text-interaction-surface]:has(> .dswb-se-sel-action)) > [data-slot="conversation.chat.text-interaction"] > button:where(:only-child){
  align-self:stretch;margin:0;border-radius:0;background:transparent;box-shadow:none;
}

.dswb-se-backdrop{
  position:fixed;inset:0;z-index:99998;display:flex;align-items:center;justify-content:center;
  padding:20px;background:rgba(8,10,14,.58);backdrop-filter:blur(4px);box-sizing:border-box;
  animation:dswb-se-fade .14s ease;
}
@keyframes dswb-se-fade{from{opacity:0}}
@keyframes dswb-se-pop{from{opacity:0;transform:translateY(6px) scale(.985)}}

.dswb-se-dialog{
  position:relative;display:flex;flex-direction:column;
  width:min(960px,94vw);height:min(84vh,840px);
  border-radius:14px;overflow:hidden;
  background:var(--dsw-alias-bg-layer-1,#18191d);
  color:var(--dsw-alias-label-primary,#eef1f6);
  border:1px solid var(--dsw-alias-border-l2,rgba(255,255,255,.1));
  box-shadow:0 24px 64px rgba(0,0,0,.42);
  animation:dswb-se-pop .16s cubic-bezier(.16,1,.3,1);
}

.dswb-se-head{
  display:flex;align-items:center;justify-content:space-between;gap:12px;
  height:48px;padding:0 14px 0 18px;flex:none;box-sizing:border-box;
  border-bottom:.5px solid var(--dsw-alias-border-l1,rgba(128,128,128,.16));
  background:var(--dsw-alias-bg-layer-1,transparent);
}
.dswb-se-head-left{display:flex;align-items:center;gap:10px;min-width:0}
.dswb-se-title{font-size:14px;font-weight:600;margin:0;letter-spacing:-.01em;white-space:nowrap}
.dswb-se-badge{
  display:inline-flex;align-items:center;height:22px;padding:0 8px;border-radius:999px;
  background:var(--dsw-alias-bg-layer-2,rgba(128,128,128,.14));
  color:var(--dsw-alias-label-secondary,#94a3b8);font-size:11.5px;font-weight:500;
  font-variant-numeric:tabular-nums;white-space:nowrap;
}

.dswb-se-seg{
  box-sizing:border-box;display:inline-flex;align-items:center;gap:2px;height:28px;padding:2px;
  border-radius:var(--dsw-radius-sm,8px);
  background:var(--dsw-alias-bg-layer-2,rgba(128,128,128,.12));
  border:none;box-shadow:inset 0 0 0 var(--dsh-hairline-width,.5px) var(--dsw-alias-border-l2,rgba(128,128,128,.18));
}
.dswb-se-seg-btn{
  box-sizing:border-box;appearance:none;-webkit-appearance:none;border:none;background:transparent;
  color:var(--dsw-alias-label-secondary,#94a3b8);font:inherit;font-size:12px;font-weight:500;line-height:18px;
  height:24px;padding:0 10px;border-radius:var(--dsw-radius-xs,6px);cursor:pointer;white-space:nowrap;
  display:inline-flex;align-items:center;justify-content:center;gap:4px;
  font-variant-numeric:tabular-nums;
  transition:background-color .12s ease,color .12s ease;
}
@media (hover:hover){
  .dswb-se-seg-btn:hover:not(.dswb-se-seg-btn--active):not(:disabled){color:var(--dsw-alias-label-primary,inherit)}
}
.dswb-se-seg-btn:disabled{opacity:.4;cursor:default}
.dswb-se-seg-btn--active{
  background:var(--dsw-alias-button-elevated-fill,var(--dsw-alias-bg-layer-3,rgba(128,128,128,.24)));
  color:var(--dsw-alias-label-primary,inherit);font-weight:600;
  box-shadow:0 1px 2px rgba(0,0,0,.1);
}
.dswb-se-seg-btn:focus-visible{outline:var(--dsw-focus-ring-width,2px) solid var(--dsw-focus-ring-color,var(--dsw-alias-state-business-primary,#4f6ef7));outline-offset:-1px}
.dswb-se-seg--icon .dswb-se-seg-btn{width:26px;padding:0}

.dswb-se-close{
  box-sizing:border-box;appearance:none;-webkit-appearance:none;display:inline-flex;align-items:center;justify-content:center;
  width:28px;height:28px;padding:0;border:none;border-radius:var(--dsw-radius-sm,8px);background:transparent;
  color:var(--dsw-alias-label-tertiary,var(--dsw-alias-label-secondary,#94a3b8));cursor:pointer;flex:none;
  transition:background-color .14s ease,color .14s ease;
}
@media (hover:hover){
  .dswb-se-close:hover:not(:disabled){background:var(--dsw-alias-interactive-bg-hover,rgba(128,128,128,.14));color:var(--dsw-alias-label-primary,inherit)}
}
.dswb-se-close:active:not(:disabled){background:var(--dsw-alias-interactive-bg-active,var(--dsw-alias-interactive-bg-hover,rgba(128,128,128,.18)))}
.dswb-se-close:focus-visible{outline:var(--dsw-focus-ring-width,2px) solid var(--dsw-focus-ring-color,var(--dsw-alias-state-business-primary,#4f6ef7));outline-offset:1px}

.dswb-se-body{
  flex:1;min-height:0;overflow:auto;padding:24px;
  display:flex;justify-content:center;align-items:flex-start;
  background:var(--dsw-alias-bg-layer-2,rgba(0,0,0,.22));
  scrollbar-width:thin;box-sizing:border-box;
}
.dswb-se-stage{position:relative;flex:none}
.dswb-se-preview-host{
  transform-origin:top left;
  border-radius:10px;overflow:hidden;
  box-shadow:0 10px 32px rgba(0,0,0,.2);
  border:.5px solid var(--dsw-alias-border-l2,rgba(128,128,128,.18));
}
.dswb-se-empty{padding:48px 20px;font-size:13px;color:var(--dsw-alias-label-secondary,#94a3b8)}
.dswb-se-empty--err{color:var(--dsw-alias-state-error-primary,#ef4444)}

.dswb-se-foot{
  position:relative;display:flex;align-items:center;justify-content:space-between;gap:12px;
  min-height:54px;padding:10px 16px;flex:none;box-sizing:border-box;
  border-top:.5px solid var(--dsw-alias-border-l1,rgba(128,128,128,.16));
  background:var(--dsw-alias-bg-layer-1,transparent);
}
.dswb-se-foot-left{position:relative;display:inline-flex;align-items:center;gap:8px;flex-wrap:wrap}
.dswb-se-foot-right{display:inline-flex;align-items:center;gap:8px;margin-left:auto}

.dswb-se-status{
  font-size:12px;color:var(--dsw-alias-label-secondary,#94a3b8);
  max-width:260px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;
  font-variant-numeric:tabular-nums;
}
.dswb-se-status--ok{color:var(--dsw-alias-state-success-secondary,var(--dsw-alias-state-success-primary,#16a34a));font-weight:500}
.dswb-se-status--err{color:var(--dsw-alias-state-error-primary,#ef4444);font-weight:500}

.dswb-se-btn{
  box-sizing:border-box;appearance:none;-webkit-appearance:none;display:inline-flex;align-items:center;justify-content:center;gap:4px;
  height:28px;padding:0 10px;border:none;
  box-shadow:inset 0 0 0 var(--dsh-hairline-width,.5px) var(--dsw-alias-border-l3,rgba(128,128,128,.24));
  border-radius:var(--dsw-radius-sm,8px);background:transparent;
  color:var(--dsw-alias-label-primary,inherit);font:inherit;font-size:12px;font-weight:500;line-height:18px;
  cursor:pointer;white-space:nowrap;
  transition:background-color .14s ease,box-shadow .14s ease,opacity .14s ease;
}
@media (hover:hover){
  .dswb-se-btn:hover:not(:disabled){background:var(--dsw-alias-interactive-bg-hover,rgba(128,128,128,.18))}
}
.dswb-se-btn:active:not(:disabled){background:var(--dsw-alias-interactive-bg-active,var(--dsw-alias-interactive-bg-hover,rgba(128,128,128,.22)))}
.dswb-se-btn:focus-visible{outline:var(--dsw-focus-ring-width,2px) solid var(--dsw-focus-ring-color,var(--dsw-alias-state-business-primary,#4f6ef7));outline-offset:1px}
.dswb-se-btn:disabled{opacity:.4;cursor:default}
.dswb-se-btn--active{
  box-shadow:inset 0 0 0 var(--dsh-hairline-width,.5px) color-mix(in srgb,var(--dsw-alias-state-business-primary,#4f6ef7) 48%,var(--dsw-alias-border-l3,rgba(128,128,128,.24)));
  background:color-mix(in srgb,var(--dsw-alias-state-business-primary,#4f6ef7) 12%,transparent);
}
.dswb-se-btn--primary{
  background:var(--dsw-alias-button-primary-fill,var(--dsw-alias-state-business-primary,#4f6ef7));
  box-shadow:none;color:var(--dsw-alias-label-primary-foreground,#ffffff);font-weight:600;
}
@media (hover:hover){
  .dswb-se-btn--primary:hover:not(:disabled){background:var(--dsw-alias-button-primary-hover,var(--dsw-alias-state-business-primary,#4f6ef7))}
}
.dswb-se-btn--primary:active:not(:disabled){background:var(--dsw-alias-button-primary-hover,var(--dsw-alias-state-business-primary,#4f6ef7));opacity:.92}
.dswb-se-btn--ok{
  color:var(--dsw-alias-state-success-secondary,var(--dsw-alias-state-success-primary,#16a34a));
  box-shadow:inset 0 0 0 var(--dsh-hairline-width,.5px) color-mix(in srgb,var(--dsw-alias-state-success-primary,#16a34a) 45%,transparent);
}

.dswb-se-count{
  display:inline-flex;align-items:center;justify-content:center;min-width:16px;height:16px;padding:0 4px;
  border-radius:999px;font-size:10.5px;font-weight:600;font-variant-numeric:tabular-nums;
  background:color-mix(in srgb,var(--dsw-alias-state-business-primary,#4f6ef7) 18%,transparent);
  color:var(--dsw-alias-state-business-primary,#4f6ef7);
}

.dswb-se-popover{
  position:absolute;left:0;bottom:calc(100% + 10px);z-index:20;
  width:264px;padding:12px;border-radius:var(--dsw-radius-lg,12px);box-sizing:border-box;
  --dsw-elevation-stroke-color:var(--dsw-alias-border-l1);
  background:var(--dsw-menu-surface-fill,var(--dsw-alias-bg-layer-1,#1f2128));
  backdrop-filter:var(--dsw-menu-backdrop-filter,blur(22px) saturate(140%));
  box-shadow:var(--dsw-elevation-prominent,var(--dsw-elevation-panel,0 8px 24px #0002));
  display:flex;flex-direction:column;gap:10px;
  animation:dswb-se-pop .14s cubic-bezier(.16,1,.3,1);
}
.dswb-se-pop-sec{display:flex;flex-direction:column;gap:6px}
.dswb-se-pop-row{display:flex;align-items:center;justify-content:space-between;gap:10px;min-height:28px;font-size:12.5px}
.dswb-se-pop-label{color:var(--dsw-alias-label-secondary,#94a3b8);font-size:12px}
.dswb-se-pop-sep{height:.5px;background:var(--dsw-alias-border-l1,rgba(128,128,128,.18));margin:2px 0}

.dswb-se-switch-row{
  appearance:none;-webkit-appearance:none;display:flex;align-items:center;justify-content:space-between;gap:10px;
  width:100%;height:30px;padding:0 6px;margin:0 -6px;box-sizing:content-box;
  border:none;border-radius:7px;background:transparent;color:var(--dsw-alias-label-primary,inherit);
  font:inherit;font-size:12.5px;text-align:left;cursor:pointer;
  transition:background-color .12s ease;
}
@media (hover:hover){
  .dswb-se-switch-row:hover{background:var(--dsw-alias-interactive-bg-hover,rgba(128,128,128,.12))}
}
.dswb-se-switch-row:focus-visible{outline:var(--dsw-focus-ring-width,2px) solid var(--dsw-focus-ring-color,var(--dsw-alias-state-business-primary,#4f6ef7));outline-offset:-1px}
.dswb-se-switch{
  position:relative;width:30px;height:17px;border-radius:999px;flex:none;
  background:var(--dsw-alias-bg-layer-3,rgba(128,128,128,.34));
  transition:background-color .15s ease;
}
.dswb-se-switch::after{
  content:'';position:absolute;top:2px;left:2px;width:13px;height:13px;border-radius:50%;
  background:#ffffff;box-shadow:0 1px 2px rgba(0,0,0,.22);
  transition:transform .15s cubic-bezier(.16,1,.3,1);
}
.dswb-se-switch--on{background:var(--dsw-alias-state-business-primary,#4f6ef7)}
.dswb-se-switch--on::after{transform:translateX(13px)}

@media (max-width:640px){
  .dswb-se-backdrop{padding:10px}
  .dswb-se-dialog{width:100%;height:92vh;border-radius:12px}
  .dswb-se-body{padding:14px}
  .dswb-se-foot{flex-wrap:wrap;gap:8px;padding:10px 12px}
  .dswb-se-status{display:none}
}
@media (prefers-reduced-motion:reduce){
  .dswb-se-backdrop,.dswb-se-dialog,.dswb-se-popover{animation:none}
  button.dswb-se-turn-btn[${EXPORT_ATTRS.TURN_BTN}="1"],.dswb-se-seg-btn,.dswb-se-close,.dswb-se-btn,.dswb-se-switch,.dswb-se-switch::after{transition:none}
}
`

export function ensureStyleInjected() {
  if (typeof document === 'undefined') return
  const existing = document.querySelector(`style[${EXPORT_ATTRS.STYLE}]`) || document.querySelector(`[${EXPORT_ATTRS.STYLE}]`)
  if (existing) {
    if (existing.textContent !== EXPORT_MODAL_CSS) {
      existing.textContent = EXPORT_MODAL_CSS
    }
    return
  }
  const style = document.createElement('style')
  style.setAttribute(EXPORT_ATTRS.STYLE, '1')
  style.textContent = EXPORT_MODAL_CSS
  ;(document.head || document.documentElement).appendChild(style)
}

function mirrorSiblingActionButton(btnEl) {
  if (!btnEl || typeof window === 'undefined' || typeof window.getComputedStyle !== 'function') return
  const containers = [btnEl.parentElement, btnEl.parentElement && btnEl.parentElement.parentElement].filter(Boolean)
  let sibling = null
  for (const container of containers) {
    if (typeof container.querySelectorAll !== 'function') continue
    const buttons = container.querySelectorAll('button')
    for (const candidate of buttons) {
      if (candidate === btnEl) continue
      if (candidate.hasAttribute && candidate.hasAttribute(EXPORT_ATTRS.TURN_BTN)) continue
      if (typeof candidate.querySelector === 'function' && candidate.querySelector('svg')) {
        sibling = candidate
        break
      }
    }
    if (sibling) break
  }
  if (!sibling) return
  try {
    const cs = window.getComputedStyle(sibling)
    const w = parseFloat(cs.width)
    const h = parseFloat(cs.height)
    const r = parseFloat(cs.borderRadius)
    if (Number.isFinite(w) && w >= 20 && w <= 36) {
      btnEl.style.setProperty('--dswb-se-btn-w', `${Math.round(w)}px`)
    }
    if (Number.isFinite(h) && h >= 20 && h <= 36) {
      btnEl.style.setProperty('--dswb-se-btn-h', `${Math.round(h)}px`)
    }
    if (Number.isFinite(r) && r >= 2 && r <= 14) {
      btnEl.style.setProperty('--dswb-se-btn-r', `${Math.round(r)}px`)
    }
    if (cs.color && cs.color !== 'rgba(0, 0, 0, 0)' && cs.color !== 'transparent') {
      btnEl.style.setProperty('--dswb-se-btn-color', cs.color)
    }
    const svg = sibling.querySelector('svg')
    if (svg) {
      const svgCs = window.getComputedStyle(svg)
      const sw = parseFloat(svgCs.width)
      if (Number.isFinite(sw) && sw >= 13 && sw <= 18) {
        btnEl.style.setProperty('--dswb-se-icon-size', `${Math.round(sw)}px`)
      }
    }
  } catch { /* ignore */ }
}

function ExportImageGlyph({ size = 16 }) {
  return (
    <svg width={size} height={size} viewBox="0 0 16 16" fill="none" aria-hidden="true" focusable="false">
      <rect x="2" y="2.5" width="12" height="11" rx="2.2" stroke="currentColor" strokeWidth="1.35" />
      <circle cx="5.6" cy="5.9" r="1" fill="currentColor" />
      <path d="M2.8 11.4l2.8-2.9a.8.8 0 0 1 1.14-.02l1.76 1.78 1.5-1.52a.8.8 0 0 1 1.14.02l2.06 2.14" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  )
}

function CloseGlyph() {
  return (
    <svg width="15" height="15" viewBox="0 0 16 16" fill="none" aria-hidden="true" focusable="false">
      <path d="M4.2 4.2l7.6 7.6M11.8 4.2l-7.6 7.6" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" />
    </svg>
  )
}

function SlidersGlyph() {
  return (
    <svg width="14" height="14" viewBox="0 0 16 16" fill="none" aria-hidden="true" focusable="false">
      <path d="M2.5 4.5h11M2.5 8h11M2.5 11.5h11" stroke="currentColor" strokeWidth="1.35" strokeLinecap="round" />
      <circle cx="5.5" cy="4.5" r="1.4" fill="var(--dsw-alias-bg-layer-1,#18191d)" stroke="currentColor" strokeWidth="1.3" />
      <circle cx="10.5" cy="8" r="1.4" fill="var(--dsw-alias-bg-layer-1,#18191d)" stroke="currentColor" strokeWidth="1.3" />
      <circle cx="6.8" cy="11.5" r="1.4" fill="var(--dsw-alias-bg-layer-1,#18191d)" stroke="currentColor" strokeWidth="1.3" />
    </svg>
  )
}

function ThemeGlyph({ kind }) {
  if (kind === EXPORT_THEME.LIGHT) {
    return (
      <svg width="13.5" height="13.5" viewBox="0 0 16 16" fill="none" aria-hidden="true" focusable="false">
        <circle cx="8" cy="8" r="3" stroke="currentColor" strokeWidth="1.35" />
        <path d="M8 1.8v1.6M8 12.6v1.6M1.8 8h1.6M12.6 8h1.6M3.6 3.6l1.1 1.1M11.3 11.3l1.1 1.1M12.4 3.6l-1.1 1.1M4.7 11.3l-1.1 1.1" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round" />
      </svg>
    )
  }
  if (kind === EXPORT_THEME.DARK) {
    return (
      <svg width="13.5" height="13.5" viewBox="0 0 16 16" fill="none" aria-hidden="true" focusable="false">
        <path d="M12.6 9.8A4.8 4.8 0 0 1 6.2 3.4a5.2 5.2 0 1 0 6.4 6.4Z" stroke="currentColor" strokeWidth="1.35" strokeLinecap="round" strokeLinejoin="round" />
      </svg>
    )
  }
  return (
    <svg width="13.5" height="13.5" viewBox="0 0 16 16" fill="none" aria-hidden="true" focusable="false">
      <circle cx="8" cy="8" r="5.4" stroke="currentColor" strokeWidth="1.35" />
      <path d="M8 2.6a5.4 5.4 0 0 1 0 10.8V2.6Z" fill="currentColor" />
    </svg>
  )
}

function CopyGlyph() {
  return (
    <svg width="13.5" height="13.5" viewBox="0 0 16 16" fill="none" aria-hidden="true" focusable="false">
      <rect x="5.3" y="5.3" width="8.2" height="8.2" rx="1.6" stroke="currentColor" strokeWidth="1.35" />
      <path d="M10.7 5.3V3.9A1.4 1.4 0 0 0 9.3 2.5H3.9A1.4 1.4 0 0 0 2.5 3.9v5.4a1.4 1.4 0 0 0 1.4 1.4h1.4" stroke="currentColor" strokeWidth="1.35" strokeLinecap="round" />
    </svg>
  )
}

function CheckGlyph() {
  return (
    <svg width="13.5" height="13.5" viewBox="0 0 16 16" fill="none" aria-hidden="true" focusable="false">
      <path d="M3.2 8.4l3 3.1 6.6-6.8" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  )
}

function DownloadGlyph() {
  return (
    <svg width="13.5" height="13.5" viewBox="0 0 16 16" fill="none" aria-hidden="true" focusable="false">
      <path d="M8 2.6v7.4M5 7.4l3 3 3-3M2.8 12.8h10.4" stroke="currentColor" strokeWidth="1.45" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  )
}

function SwitchRow({ label, checked, onToggle }) {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={checked}
      className="dswb-se-switch-row"
      onClick={() => onToggle(!checked)}
    >
      <span>{label}</span>
      <span className={`dswb-se-switch${checked ? ' dswb-se-switch--on' : ''}`} aria-hidden="true" />
    </button>
  )
}

export function openSessionImageExport(sessionId, extra = {}) {
  if (typeof window === 'undefined' || !sessionId) return false
  window.dispatchEvent(new CustomEvent(OPEN_SESSION_IMAGE_EXPORT_EVENT, {
    detail: { sessionId: String(sessionId), ...extra },
  }))
  return true
}

/**
 * Turn-bottom export button mounted inside `conversation.chat.assistant-actions`
 * right alongside the Copy and Fork buttons.
 */
export function TurnExportActionButton({ sessionId, messageId }) {
  const btnRef = useRef(null)
  const sid = sessionId ? String(sessionId) : ''

  useLayoutEffect(() => {
    ensureStyleInjected()
    mirrorSiblingActionButton(btnRef.current)
  }, [sid, messageId])

  const handleClick = useCallback((e) => {
    e.stopPropagation()
    if (!sid) return
    let turnNumber = null
    const el = btnRef.current
    if (el && typeof el.closest === 'function') {
      const tail = el.closest(`[${EXPORT_ATTRS.TURN_TAIL}]`)
      const raw = tail && tail.getAttribute(EXPORT_ATTRS.TURN_TAIL)
      if (raw != null && raw !== '' && Number.isFinite(Number(raw))) {
        turnNumber = Number(raw)
      }
    }
    openSessionImageExport(sid, { turnNumber, messageId: messageId || null })
  }, [sid, messageId])

  if (!sid) return null
  return (
    <button
      ref={btnRef}
      type="button"
      data-dswb-turn-export="1"
      className="dswb-se-turn-btn"
      title="导出本轮为图片"
      aria-label="导出本轮为图片"
      onClick={handleClick}
    >
      <ExportImageGlyph size={16} />
    </button>
  )
}

export function SessionImageExportModal({
  sessionId,
  initialTurnNumber = null,
  initialMessageId = null,
  initialSelectionText = null,
  onClose,
}) {
  const isSelectionMode = Boolean(initialSelectionText && initialSelectionText.trim())
  const hasTurnTarget = initialTurnNumber != null || Boolean(initialMessageId)
  const [loading, setLoading] = useState(!isSelectionMode)
  const [error, setError] = useState(null)
  const [data, setData] = useState(null)
  const [diagramSvgs, setDiagramSvgs] = useState(() => new Map())
  const [diagramPending, setDiagramPending] = useState(false)

  const [scope, setScope] = useState(
    isSelectionMode
      ? EXPORT_SCOPE.SELECTION
      : (hasTurnTarget ? EXPORT_SCOPE.TURN : EXPORT_SCOPE.ALL),
  )
  const [selectedTurn, setSelectedTurn] = useState(initialTurnNumber)

  // Defaults: userInput=off, tools=off, duration=off, mermaid=on, reasoning=off
  const [format, setFormat] = useState(EXPORT_FORMAT.PNG)
  const [themeChoice, setThemeChoice] = useState(EXPORT_THEME.AUTO)
  const [width, setWidth] = useState(800)
  const [includeUserInput, setIncludeUserInput] = useState(false)
  const [includeTools, setIncludeTools] = useState(false)
  const [includeDuration, setIncludeDuration] = useState(false)
  const [renderMermaid, setRenderMermaid] = useState(true)
  const [includeReasoning, setIncludeReasoning] = useState(false)

  const [optsOpen, setOptsOpen] = useState(false)
  const [exporting, setExporting] = useState(false)
  const [copiedRecently, setCopiedRecently] = useState(false)
  const [statusMsg, setStatusMsg] = useState({ kind: EXPORT_STATUS.IDLE, text: '' })
  const [fitScale, setFitScale] = useState(1)
  const [scaledHeight, setScaledHeight] = useState(null)

  const previewRef = useRef(null)
  const bodyRef = useRef(null)
  const optsWrapRef = useRef(null)
  const copiedTimerRef = useRef(null)

  const resolvedTheme = themeChoice === EXPORT_THEME.AUTO
    ? (isDarkThemeActive() ? EXPORT_THEME.DARK : EXPORT_THEME.LIGHT)
    : themeChoice

  useEffect(() => {
    ensureStyleInjected()
    return () => {
      if (copiedTimerRef.current) clearTimeout(copiedTimerRef.current)
    }
  }, [])

  // Esc closes popover first, then modal
  useEffect(() => {
    const onKey = (e) => {
      if (e.key === 'Escape') {
        e.preventDefault()
        if (optsOpen) setOptsOpen(false)
        else onClose()
      }
    }
    window.addEventListener('keydown', onKey, true)
    return () => window.removeEventListener('keydown', onKey, true)
  }, [onClose, optsOpen])

  // Close options popover on outside click
  useEffect(() => {
    if (!optsOpen) return undefined
    const onPointerDown = (e) => {
      const wrap = optsWrapRef.current
      if (wrap && e.target && typeof wrap.contains === 'function' && !wrap.contains(e.target)) {
        setOptsOpen(false)
      }
    }
    document.addEventListener('mousedown', onPointerDown)
    return () => document.removeEventListener('mousedown', onPointerDown)
  }, [optsOpen])

  // Load structured session data from host (skipped in pure selection mode)
  useEffect(() => {
    if (isSelectionMode) {
      setLoading(false)
      return undefined
    }
    let cancelled = false
    setLoading(true)
    setError(null)
    setData(null)
    fetch(`/archived-sessions/export-data?sessionId=${encodeURIComponent(sessionId)}`)
      .then(async (res) => {
        if (!res.ok) {
          let msg = `HTTP ${res.status}`
          try {
            const j = await res.json()
            if (j && j.error) msg = j.error
          } catch { /* ignore */ }
          throw new Error(msg)
        }
        return res.json()
      })
      .then((json) => {
        if (cancelled) return
        setData(json)
        const items = Array.isArray(json && json.items) ? json.items : []
        if (initialTurnNumber != null) {
          setSelectedTurn(initialTurnNumber)
        } else if (initialMessageId) {
          const hit = items.find((it) => it && it.messageId === initialMessageId)
          if (hit && Number.isFinite(Number(hit.turn))) setSelectedTurn(Number(hit.turn))
        } else {
          const turns = [...new Set(items.map((it) => it && it.turn).filter((t) => Number.isFinite(Number(t))))]
          if (turns.length > 0) setSelectedTurn(turns[turns.length - 1])
        }
        setLoading(false)
      })
      .catch((err) => {
        if (!cancelled) {
          setError(String((err && err.message) || err))
          setLoading(false)
        }
      })
    return () => { cancelled = true }
  }, [sessionId, isSelectionMode, initialTurnNumber, initialMessageId])

  const availableTurns = useMemo(() => {
    const items = Array.isArray(data && data.items) ? data.items : []
    return [...new Set(items.map((it) => it && it.turn).filter((t) => Number.isFinite(Number(t))))].sort((a, b) => a - b)
  }, [data])

  // Pre-render Mermaid / PlantUML blocks in the active scope when renderMermaid is enabled
  useEffect(() => {
    if (!renderMermaid) {
      setDiagramSvgs(new Map())
      setDiagramPending(false)
      return undefined
    }
    const itemsForDiagrams = isSelectionMode
      ? [{ text: initialSelectionText || '' }]
      : (data && Array.isArray(data.items)
        ? (scope === EXPORT_SCOPE.TURN && selectedTurn != null ? filterItemsForTurn(data.items, selectedTurn) : data.items)
        : [])
    const diagrams = extractSessionDiagrams(itemsForDiagrams)
    if (diagrams.length === 0) {
      setDiagramSvgs(new Map())
      setDiagramPending(false)
      return undefined
    }
    let cancelled = false
    setDiagramPending(true)
    const run = async () => {
      const next = new Map()
      for (const d of diagrams) {
        if (cancelled) return
        try {
          const svg = d.kind === 'mermaid'
            ? await renderMermaidSvg(d.code, { isDark: resolvedTheme === EXPORT_THEME.DARK })
            : await fetchPlantUmlSvg(d.code)
          if (svg) next.set(d.key, svg)
        } catch {
          // Keep source code block fallback if one diagram fails
        }
      }
      if (!cancelled) {
        setDiagramSvgs(next)
        setDiagramPending(false)
      }
    }
    run()
    return () => { cancelled = true }
  }, [data, resolvedTheme, renderMermaid, scope, selectedTurn, isSelectionMode, initialSelectionText])

  const previewHtml = useMemo(() => {
    if (isSelectionMode) {
      return renderSessionExportHtml(
        { meta: { id: sessionId }, items: [] },
        {
          theme: resolvedTheme,
          width,
          renderMermaid,
          diagramSvgs,
          selectionText: initialSelectionText,
        },
      )
    }
    if (!data) return ''
    return renderSessionExportHtml(data, {
      theme: resolvedTheme,
      width,
      turnNumber: scope === EXPORT_SCOPE.TURN ? selectedTurn : null,
      includeUserInput,
      includeTools,
      includeDuration,
      renderMermaid,
      includeReasoning,
      diagramSvgs,
    })
  }, [
    isSelectionMode,
    initialSelectionText,
    sessionId,
    data,
    resolvedTheme,
    width,
    scope,
    selectedTurn,
    includeUserInput,
    includeTools,
    includeDuration,
    renderMermaid,
    includeReasoning,
    diagramSvgs,
  ])

  // Auto-fit wide preview (e.g. 1080px) cleanly inside viewport without horizontal clipping
  useEffect(() => {
    const updateFit = () => {
      const bodyEl = bodyRef.current
      const hostEl = previewRef.current
      if (!bodyEl) return
      const avail = Math.max(240, (bodyEl.clientWidth || 0) - 48)
      const nextScale = width > avail ? Math.max(0.35, avail / width) : 1
      setFitScale(nextScale)
      if (hostEl && nextScale < 1) {
        const rawH = hostEl.scrollHeight || hostEl.offsetHeight || 0
        setScaledHeight(rawH > 0 ? Math.ceil(rawH * nextScale) : null)
      } else {
        setScaledHeight(null)
      }
    }
    updateFit()
    if (typeof ResizeObserver === 'function' && bodyRef.current) {
      const ro = new ResizeObserver(updateFit)
      ro.observe(bodyRef.current)
      return () => ro.disconnect()
    }
    window.addEventListener('resize', updateFit)
    return () => window.removeEventListener('resize', updateFit)
  }, [width, previewHtml, loading])

  const customOptionCount = useMemo(() => {
    let count = 0
    if (!isSelectionMode) {
      if (includeUserInput) count += 1
      if (includeReasoning) count += 1
      if (includeTools) count += 1
      if (includeDuration) count += 1
    }
    if (!renderMermaid) count += 1
    if (width !== 800) count += 1
    if (format !== EXPORT_FORMAT.PNG) count += 1
    return count
  }, [isSelectionMode, includeUserInput, includeReasoning, includeTools, includeDuration, renderMermaid, width, format])

  const buildFilename = useCallback(() => {
    const rawTitle = (data && data.meta && data.meta.title) || ''
    const safeTitle = rawTitle.replace(/[\\/:*?"<>|\s]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40)
    const suffix = isSelectionMode
      ? EXPORT_SCOPE.SELECTION
      : (scope === EXPORT_SCOPE.TURN && selectedTurn != null ? `turn-${selectedTurn}` : 'session')
    const base = safeTitle ? `${safeTitle}-${suffix}` : `dsh-${sessionId.slice(0, 10)}-${suffix}`
    return `${base}.${format}`
  }, [data, sessionId, format, scope, selectedTurn, isSelectionMode])

  const handleDownload = useCallback(async () => {
    if (!previewRef.current || !previewRef.current.firstElementChild || exporting) return
    setOptsOpen(false)
    setExporting(true)
    setStatusMsg({ kind: EXPORT_STATUS.IDLE, text: '正在生成图片…' })
    try {
      const { blob, width: pxW, height: pxH } = await rasterizeElementToImageBlob(
        previewRef.current.firstElementChild,
        { format, theme: resolvedTheme, scale: 2 },
      )
      downloadBlob(blob, buildFilename())
      setStatusMsg({ kind: EXPORT_STATUS.OK, text: `已保存 ${format.toUpperCase()} · ${pxW}×${pxH}` })
    } catch (err) {
      setStatusMsg({ kind: EXPORT_STATUS.ERR, text: `导出失败：${String((err && err.message) || err)}` })
    } finally {
      setExporting(false)
    }
  }, [exporting, format, resolvedTheme, buildFilename])

  const handleCopy = useCallback(async () => {
    if (!previewRef.current || !previewRef.current.firstElementChild || exporting) return
    setOptsOpen(false)
    setExporting(true)
    setStatusMsg({ kind: EXPORT_STATUS.IDLE, text: '正在复制…' })
    try {
      const { blob, clipboardPngBlob } = await rasterizeElementToImageBlob(
        previewRef.current.firstElementChild,
        { format, theme: resolvedTheme, scale: 2, includeClipboardPngFallback: format === EXPORT_FORMAT.JPG },
      )
      const res = await copyImageBlobToClipboard(blob, {
        format,
        filename: buildFilename(),
        clipboardPngBlob,
      })
      if (res.mode === 'clipboard' || res.mode === 'clipboard-jpg-compat') {
        setCopiedRecently(true)
        if (copiedTimerRef.current) clearTimeout(copiedTimerRef.current)
        copiedTimerRef.current = setTimeout(() => setCopiedRecently(false), COPY_FEEDBACK_MS)
        setStatusMsg({
          kind: EXPORT_STATUS.OK,
          text: res.mode === 'clipboard-jpg-compat' ? '已复制（JPG 兼容）' : '已复制到剪贴板',
        })
      } else if (res.mode === 'download-fallback') {
        setStatusMsg({ kind: EXPORT_STATUS.OK, text: '不支持剪贴板，已自动下载' })
      } else {
        setStatusMsg({ kind: EXPORT_STATUS.ERR, text: '复制图片失败' })
      }
    } catch (err) {
      setStatusMsg({ kind: EXPORT_STATUS.ERR, text: `复制失败：${String((err && err.message) || err)}` })
    } finally {
      setExporting(false)
    }
  }, [exporting, format, resolvedTheme, buildFilename])

  if (typeof document === 'undefined' || !document.body) return null

  const actionsDisabled = loading || Boolean(error) || exporting || diagramPending
  const statusText = diagramPending ? '正在渲染图表…' : statusMsg.text

  return createPortal(
    <div
      className="dswb-se-backdrop"
      role="dialog"
      aria-modal="true"
      aria-label="导出图片"
      data-dswb-diagram-ignore="1"
      onClick={(e) => { if (e.target === e.currentTarget) onClose() }}
    >
      <div className="dswb-se-dialog">
        <div className="dswb-se-head">
          <div className="dswb-se-head-left">
            <h3 className="dswb-se-title">导出图片</h3>
            {isSelectionMode ? (
              <span className="dswb-se-badge">划区选中</span>
            ) : availableTurns.length > 1 ? (
              <div className="dswb-se-seg" role="group" aria-label="导出范围">
                <button
                  type="button"
                  className={`dswb-se-seg-btn${scope === EXPORT_SCOPE.TURN ? ' dswb-se-seg-btn--active' : ''}`}
                  onClick={() => setScope(EXPORT_SCOPE.TURN)}
                >
                  {selectedTurn != null ? `第 ${selectedTurn} 轮` : '当前轮'}
                </button>
                <button
                  type="button"
                  className={`dswb-se-seg-btn${scope === EXPORT_SCOPE.ALL ? ' dswb-se-seg-btn--active' : ''}`}
                  onClick={() => setScope(EXPORT_SCOPE.ALL)}
                >
                  全部 {availableTurns.length} 轮
                </button>
              </div>
            ) : availableTurns.length === 1 ? (
              <span className="dswb-se-badge">第 {availableTurns[0]} 轮</span>
            ) : null}
          </div>

          <button
            type="button"
            className="dswb-se-close"
            aria-label="关闭"
            title="关闭 (Esc)"
            onClick={onClose}
          >
            <CloseGlyph />
          </button>
        </div>

        <div ref={bodyRef} className="dswb-se-body">
          {loading ? (
            <div className="dswb-se-empty">正在加载对话…</div>
          ) : error ? (
            <div className="dswb-se-empty dswb-se-empty--err">加载失败：{error}</div>
          ) : (
            <div
              className="dswb-se-stage"
              style={fitScale < 1 ? { width: `${Math.round(width * fitScale)}px`, height: scaledHeight ? `${scaledHeight}px` : undefined } : undefined}
            >
              <div
                ref={previewRef}
                className="dswb-se-preview-host"
                style={fitScale < 1 ? { width: `${width}px`, transform: `scale(${fitScale})` } : undefined}
                dangerouslySetInnerHTML={{ __html: previewHtml }}
              />
            </div>
          )}
        </div>

        <div className="dswb-se-foot">
          <div className="dswb-se-foot-left" ref={optsWrapRef}>
            <div className="dswb-se-seg dswb-se-seg--icon" role="group" aria-label="主题">
              {EXPORT_THEME_OPTIONS.map((item) => (
                <button
                  key={item.id}
                  type="button"
                  className={`dswb-se-seg-btn${themeChoice === item.id ? ' dswb-se-seg-btn--active' : ''}`}
                  title={item.label}
                  aria-label={item.label}
                  aria-pressed={themeChoice === item.id}
                  onClick={() => setThemeChoice(item.id)}
                >
                  <ThemeGlyph kind={item.id} />
                </button>
              ))}
            </div>

            <button
              type="button"
              data-dswb-se-opts-trigger="1"
              className={`dswb-se-btn${optsOpen ? ' dswb-se-btn--active' : ''}`}
              aria-expanded={optsOpen}
              aria-haspopup="dialog"
              onClick={() => setOptsOpen((v) => !v)}
            >
              <SlidersGlyph />
              <span>选项</span>
              {customOptionCount > 0 && <span className="dswb-se-count">{customOptionCount}</span>}
            </button>

            {optsOpen && (
              <div
                data-dswb-se-opts-popover="1"
                className="dswb-se-popover"
                role="dialog"
                aria-label="导出选项"
              >
                <div className="dswb-se-pop-sec">
                  <div className="dswb-se-pop-row">
                    <span className="dswb-se-pop-label">宽度</span>
                    <div className="dswb-se-seg" role="group" aria-label="画布宽度">
                      {EXPORT_WIDTH_OPTIONS.map((item) => (
                        <button
                          key={item.value}
                          type="button"
                          className={`dswb-se-seg-btn${width === item.value ? ' dswb-se-seg-btn--active' : ''}`}
                          onClick={() => setWidth(item.value)}
                        >
                          {item.label}
                        </button>
                      ))}
                    </div>
                  </div>

                  <div className="dswb-se-pop-row">
                    <span className="dswb-se-pop-label">格式</span>
                    <div className="dswb-se-seg" role="group" aria-label="图片格式">
                      {[EXPORT_FORMAT.PNG, EXPORT_FORMAT.JPG].map((f) => (
                        <button
                          key={f}
                          type="button"
                          className={`dswb-se-seg-btn${format === f ? ' dswb-se-seg-btn--active' : ''}`}
                          onClick={() => setFormat(f)}
                        >
                          {f.toUpperCase()}
                        </button>
                      ))}
                    </div>
                  </div>
                </div>

                <div className="dswb-se-pop-sep" />

                <div className="dswb-se-pop-sec">
                  {!isSelectionMode && (
                    <>
                      <SwitchRow label="用户输入" checked={includeUserInput} onToggle={setIncludeUserInput} />
                      <SwitchRow label="思考过程" checked={includeReasoning} onToggle={setIncludeReasoning} />
                      <SwitchRow label="工具调用" checked={includeTools} onToggle={setIncludeTools} />
                      <SwitchRow label="耗时显示" checked={includeDuration} onToggle={setIncludeDuration} />
                    </>
                  )}
                  <SwitchRow label="渲染图表" checked={renderMermaid} onToggle={setRenderMermaid} />
                </div>
              </div>
            )}
          </div>

          <div className="dswb-se-foot-right">
            {statusText && (
              <span
                className={`dswb-se-status${statusMsg.kind === EXPORT_STATUS.OK ? ' dswb-se-status--ok' : statusMsg.kind === EXPORT_STATUS.ERR ? ' dswb-se-status--err' : ''}`}
                title={statusText}
              >
                {statusText}
              </span>
            )}
            <button
              type="button"
              className={`dswb-se-btn${copiedRecently ? ' dswb-se-btn--ok' : ''}`}
              disabled={actionsDisabled}
              onClick={handleCopy}
            >
              {copiedRecently ? <CheckGlyph /> : <CopyGlyph />}
              <span>{copiedRecently ? '已复制' : '复制图片'}</span>
            </button>
            <button
              type="button"
              className="dswb-se-btn dswb-se-btn--primary"
              disabled={actionsDisabled}
              onClick={handleDownload}
            >
              <DownloadGlyph />
              <span>下载 {format.toUpperCase()}</span>
            </button>
          </div>
        </div>
      </div>
    </div>,
    document.body,
  )
}

function renderSelectionButton(onClick, position) {
  return (
    <button
      type="button"
      data-dswb-sel-export="1"
      className={position ? 'dswb-se-sel-pill' : 'dswb-se-sel-action'}
      style={position}
      aria-label="导出选中为图片"
      onPointerDown={(e) => e.preventDefault()}
      onClick={onClick}
    >
      {position ? '导出选中为图片' : '导出图片'}
    </button>
  )
}

function SelectionExportAction({ sessionId, readText, clearSelection, dismiss }) {
  if ((readText()?.trim().length ?? 0) < 2) return null
  return renderSelectionButton(() => {
    const text = readText()?.trim()
    if (!text) {
      dismiss()
      return
    }
    const selection = window.getSelection()
    const selectionText = selection?.rangeCount && !selection.isCollapsed
      ? serializeSelectionRangeToMarkdown(selection.getRangeAt(0), text)
      : text
    clearSelection()
    dismiss()
    openSessionImageExport(sessionId, { selectionText })
  })
}

export function SessionImageExportController({ resolveSessionId }) {
  const [modalReq, setModalReq] = useState(null)
  const [selectionPill, setSelectionPill] = useState(null)

  useEffect(() => {
    ensureStyleInjected()
    const onOpen = (e) => {
      const detail = e && e.detail ? e.detail : {}
      const sid = detail.sessionId
      if (sid) {
        setSelectionPill(null)
        setModalReq({
          sessionId: String(sid),
          turnNumber: detail.turnNumber ?? null,
          messageId: detail.messageId ?? null,
          selectionText: detail.selectionText ?? null,
        })
      }
    }
    window.addEventListener(OPEN_SESSION_IMAGE_EXPORT_EVENT, onOpen)
    return () => window.removeEventListener(OPEN_SESSION_IMAGE_EXPORT_EVENT, onOpen)
  }, [])

  // Older hosts and selections spanning multiple messages have no selection-actions slot.
  useEffect(() => {
    if (typeof document === 'undefined' || typeof window === 'undefined') return undefined
    let timer = null
    const updateSelection = () => {
      if (modalReq) {
        setSelectionPill(null)
        return
      }
      const sel = window.getSelection?.()
      if (!sel || sel.isCollapsed || sel.rangeCount === 0) {
        setSelectionPill(null)
        return
      }
      const text = String(sel.toString() || '').trim()
      if (text.length < 2) {
        setSelectionPill(null)
        return
      }
      const range = sel.getRangeAt(0)
      const anchorEl = range.commonAncestorContainer?.nodeType === 1
        ? range.commonAncestorContainer
        : range.commonAncestorContainer?.parentElement
      if (!anchorEl || typeof anchorEl.closest !== 'function') {
        setSelectionPill(null)
        return
      }
      // Ignore selections inside modals, inputs, or sidebars
      if (anchorEl.closest('.dswb-se-backdrop, [contenteditable="true"], input, textarea, [data-sidebar-list-area]')) {
        setSelectionPill(null)
        return
      }
      // Only show inside the conversation view / chat flow area
      const inChat = anchorEl.closest('[data-slot="conversation.view"], [data-slot="conversation.chat.flow"], [data-turn-tail], main')
      if (!inChat) {
        setSelectionPill(null)
        return
      }
      const surface = anchorEl.closest('[data-chat-flow]')
        ?.querySelector(':scope > [data-text-interaction-surface][aria-hidden="false"]')
      if (surface?.querySelector('[data-selection-action-bar]')) {
        setSelectionPill(null)
        return
      }
      let position
      if (!surface) {
        const rect = range.getBoundingClientRect()
        if (!rect || (rect.width === 0 && rect.height === 0)) {
          setSelectionPill(null)
          return
        }
        position = {
          left: Math.max(12, Math.min(window.innerWidth - 150, rect.left + rect.width / 2 - 64)),
          top: rect.top > 48 ? rect.top - 36 : Math.min(window.innerHeight - 40, rect.bottom + 8),
        }
      }
      const styledText = serializeSelectionRangeToMarkdown(range, text)
      setSelectionPill({ text: styledText || text, surface, position })
    }

    const scheduleCheck = (event) => {
      if (timer) clearTimeout(timer)
      if (event.key === 'Escape') {
        setSelectionPill(null)
        return
      }
      timer = setTimeout(updateSelection, 120)
    }
    const onSelectionChange = () => {
      if (window.getSelection()?.isCollapsed) setSelectionPill(null)
    }
    const onMouseDown = (e) => {
      if (e.target && e.target.closest && e.target.closest(`[${EXPORT_ATTRS.SEL_PILL}="1"]`)) return
      if (timer) clearTimeout(timer)
      setSelectionPill(null)
    }
    document.addEventListener('selectionchange', onSelectionChange)
    document.addEventListener('mouseup', scheduleCheck)
    document.addEventListener('keyup', scheduleCheck)
    document.addEventListener('mousedown', onMouseDown)
    return () => {
      if (timer) clearTimeout(timer)
      document.removeEventListener('selectionchange', onSelectionChange)
      document.removeEventListener('mouseup', scheduleCheck)
      document.removeEventListener('keyup', scheduleCheck)
      document.removeEventListener('mousedown', onMouseDown)
    }
  }, [modalReq])

  const handleSelectionExport = useCallback(() => {
    if (!selectionPill) return
    const sid = (typeof resolveSessionId === 'function' ? resolveSessionId() : '') || 'selection'
    const text = selectionPill.text
    setSelectionPill(null)
    try { window.getSelection?.()?.removeAllRanges?.() } catch { /* ignore */ }
    setModalReq({
      sessionId: sid,
      turnNumber: null,
      messageId: null,
      selectionText: text,
    })
  }, [selectionPill, resolveSessionId])

  return (
    <>
      {selectionPill && typeof document !== 'undefined' && document.body && createPortal(
        renderSelectionButton(handleSelectionExport, selectionPill.position),
        selectionPill.surface || document.body,
      )}
      {modalReq && (
        <SessionImageExportModal
          sessionId={modalReq.sessionId}
          initialTurnNumber={modalReq.turnNumber}
          initialMessageId={modalReq.messageId}
          initialSelectionText={modalReq.selectionText}
          onClose={() => setModalReq(null)}
        />
      )}
    </>
  )
}

export const inject = ['slots']

export function apply(ctx) {
  if (!ctx || !ctx.slots || typeof ctx.slots.inject !== 'function' || typeof ctx.slots.register !== 'function') {
    return
  }
  const resolveSessionId = () => {
    try {
      const ui = ctx.get?.('uiSession')
      const sid = ui?.selection?.getSnapshot?.()?.sessionId
      if (sid) return String(sid)
    } catch { /* ignore */ }
    try {
      const sessions = ctx.get?.('sessions')
      const cur = sessions?.list?.getSnapshot?.()?.current
      if (cur) return String(cur)
    } catch { /* ignore */ }
    return ''
  }

  ctx.effect(() => {
    ensureStyleInjected()
    const disposeHeader = ctx.slots.inject('conversation.session.header.utilities', () =>
      ctx.slots.register(
        {
          name: 'conversation.session.header.utilities',
          id: 'dswb-session-image-export-controller',
          order: 97,
        },
        () => <SessionImageExportController resolveSessionId={resolveSessionId} />,
      ),
    )
    const disposeSelection = ctx.slots.inject('conversation.chat.selection-actions', () =>
      ctx.slots.register(
        { name: 'conversation.chat.selection-actions', id: 'dswb-selection-image-export', order: 5 },
        SelectionExportAction,
      ),
    )
    const disposeTurn = ctx.slots.inject('conversation.chat.assistant-actions', () =>
      ctx.slots.register(
        {
          name: 'conversation.chat.assistant-actions',
          id: 'dswb-turn-image-export',
          order: 5,
          inject: (sessionId) => ({ sessionId }),
        },
        TurnExportActionButton,
      ),
    )
    return () => {
      try { disposeHeader?.() } catch { /* ignore */ }
      try { disposeSelection?.() } catch { /* ignore */ }
      try { disposeTurn?.() } catch { /* ignore */ }
    }
  }, 'dswb: session-image-export client')
}
