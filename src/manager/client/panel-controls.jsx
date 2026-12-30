import React from 'react'
import { DRAFT_SORT_MODES } from '../../input-history/store.js'

const icons = {
  copy: 'M7 8.5A1.5 1.5 0 0 1 8.5 7h7A1.5 1.5 0 0 1 17 8.5v7a1.5 1.5 0 0 1-1.5 1.5h-7A1.5 1.5 0 0 1 7 15.5ZM4 13H3.5A1.5 1.5 0 0 1 2 11.5v-8A1.5 1.5 0 0 1 3.5 2h8A1.5 1.5 0 0 1 13 3.5V4',
  done: 'm3.5 10 4 4 9-9',
  clock: 'M17.5 10a7.5 7.5 0 1 1-15 0 7.5 7.5 0 1 1 15 0ZM10 5.5V10l3 2',
  import: 'M10 2.5v10m-3.5-3.4 3.5 3.5 3.5-3.5M3 12.5v2.7A1.8 1.8 0 0 0 4.8 17h10.4a1.8 1.8 0 0 0 1.8-1.8v-2.7',
  tags: 'M3 4.5A1.5 1.5 0 0 1 4.5 3H10l7 7a1.6 1.6 0 0 1 0 2.3L12.3 17a1.6 1.6 0 0 1-2.3 0l-7-7Zm4.7 2.2a1 1 0 1 1-2 0 1 1 0 0 1 2 0Z',
  storage: 'M16.5 5a6.5 2.6 0 1 1-13 0 6.5 2.6 0 1 1 13 0ZM3.5 5v10a6.5 2.6 0 0 0 13 0V5m-13 5a6.5 2.6 0 0 0 13 0',
  perf: 'M2 10h3.5L8 3.5l4.2 13L15 10h3',
  preferences: 'M3 6h3m4 0h7M3 14h7m4 0h3M10 6a2 2 0 1 1-4 0 2 2 0 1 1 4 0Zm4 8a2 2 0 1 1-4 0 2 2 0 1 1 4 0Z',
  down: 'm5 8 5 5 5-5',
  search: 'M14.8 8.7a6.1 6.1 0 1 1-12.2 0 6.1 6.1 0 1 1 12.2 0Zm-1.6 4.4 4.2 4.2',
  save: 'M5 4a1.5 1.5 0 0 1 1.5-1.5h7A1.5 1.5 0 0 1 15 4v13.5L10 14l-5 3.5Z',
  workspace: 'M2.5 6a1.5 1.5 0 0 1 1.5-1.5h4l2 2h6A1.5 1.5 0 0 1 17.5 8v6.5A1.5 1.5 0 0 1 16 16H4a1.5 1.5 0 0 1-1.5-1.5Z',
  sort: 'M6 16V4m-3 3 3-3 3 3m5-3v12m-3-3 3 3 3-3',
  group: 'M3 5h5V2.5H3zM5.5 5v10h5m-5-5.5h5m1-1.5h5.5v3h-5.5zm0 5.5h5.5v3h-5.5z',
}

export function PanelIcon({ name, size = 16 }) {
  return (
    <svg width={size} height={size} viewBox="0 0 20 20" fill="none" stroke="currentColor"
      strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" focusable="false">
      <path d={icons[name]} />
    </svg>
  )
}

export function PanelTools({ active, onToggle, tagsReady, tagsBlockedTitle, importBusy }) {
  return (
    <div className="maint-bar" role="group" aria-label="会话工具">
      {[
        ['tags', '标签管理', tagsReady ? '创建、重命名和合并标签' : tagsBlockedTitle],
        ['storage', '存储占用', '按工作区和会话统计日志大小'],
        ['perf', '性能日志', '查看采样记录和性能日志'],
        ['preferences', '会话偏好', '自动归档、草稿排序和压缩扩展 Beta'],
      ].map(([key, label, title]) => (
        <button key={key} type="button" className="dsm-tool" title={title} aria-expanded={active === key}
          disabled={importBusy || (key === 'tags' && !tagsReady && active !== key)}
          onClick={e => onToggle(key, e.currentTarget)}>
          <span className={'dsm-tool-icon dsm-tool-' + key}><PanelIcon name={key} size={18} /></span>
          {label}
          <PanelIcon name="down" size={13} />
        </button>
      ))}
    </div>
  )
}

export function SessionViews({ views, value, onSelect, grouped }) {
  function navigate(event, index) {
    const last = views.length - 1
    const next = {
      ArrowLeft: index === 0 ? last : index - 1,
      ArrowRight: index === last ? 0 : index + 1,
      Home: 0,
      End: last,
    }[event.key]
    if (typeof next !== 'number') return
    event.preventDefault()
    event.currentTarget.parentElement.children[next].focus()
    onSelect(views[next][0])
  }

  return (
    <div className="sess-filter" role="tablist" aria-label="会话筛选">
      {views.map(([key, label, count], index) => (
        <button key={key} type="button" role="tab" id={'dsm-view-' + key} aria-controls="dsm-results"
          tabIndex={value === key ? 0 : -1} aria-selected={value === key} className="sess-fbtn"
          title={grouped && key !== 'trash' ? '按血缘分组时，数量不含子代理会话' : undefined}
          onClick={() => onSelect(key)} onKeyDown={event => navigate(event, index)}>
          {label}<span className="sess-count">{count}</span>
        </button>
      ))}
    </div>
  )
}

export function ImportFile({ disabled, onChange }) {
  const [filename, setFilename] = React.useState('')
  return (
    <label className="mv-field">会话文件
      <span className="dsm-file">
        <span className="archv-btn" aria-hidden="true">选择 JSON 文件</span>
        <span className="dsm-file-name" aria-hidden="true" title={filename}>{filename || '未选择文件'}</span>
        <input type="file" name="archive" accept=".json,application/json" required disabled={disabled}
          onChange={event => {
            setFilename(event.target.files[0]?.name || '')
            onChange()
          }} />
      </span>
    </label>
  )
}

export function FilterSelect({ id, label, icon, children, ...props }) {
  return (
    <div className="sess-field">
      <div className="sess-select-wrap">
        <span className="sess-select-icon"><PanelIcon name={icon} size={15} /></span>
        <select id={id} aria-label={label} {...props}>{children}</select>
        <span className="sess-select-chev"><PanelIcon name="down" size={13} /></span>
      </div>
    </div>
  )
}

export function TrashContents({
  items, settings, busy, canPurge, canRestore, check, formatDate,
  onRetention, onVerify, onRestore, onPurge,
}) {
  if (!items) return <div className="dsm-trash-info" role="status">正在读取回收站…</div>
  return (
    <>
      <div className="dsm-trash-tools">
        <FilterSelect id="dsm-retention" label="自动清理" icon="clock" value={settings.retentionDays || 0}
          disabled={busy !== null} onChange={e => onRetention(e.target.value)}>
          <option value="0">不自动清理</option>
          {[7, 30, 90].map(days => <option value={days} key={days}>保留 {days} 天</option>)}
        </FilterSelect>
        <button type="button" className="archv-btn" disabled={busy !== null} onClick={onVerify}>
          {busy === '__verify' ? '校验中…' : '校验日志完整性'}
        </button>
        <button type="button" className="archv-btn archv-del" disabled={busy !== null || !items.length || !canPurge.available}
          title={canPurge.available ? '永久删除所有回收站会话并释放磁盘空间' : canPurge.reason}
          onClick={() => onPurge('__all')}>清空回收站</button>
      </div>
      <div className="dsm-trash-info">
        {canPurge.available
          ? '移入回收站后仍保留日志。彻底删除会释放磁盘空间，无法撤销。'
          : `${canPurge.reason}。日志仍保留在原工作区，移入回收站不会释放磁盘空间。`}
      </div>
      {check && (
        <div className={check.missing ? 'archv-err' : 'dsm-trash-check'} role="status">
          校验完成，{check.healthy} 条正常，{check.missing} 条日志缺失，{check.unverified || 0} 条无法直接核验。
        </div>
      )}
      {items.length === 0 ? (
        <div className="archv-empty dsm-list-empty">回收站为空。移入这里的会话可以恢复。</div>
      ) : (
        <div className="dsm-trash-list">
          {items.map(item => (
            <div key={item.sessionId} className="dsm-trash-row">
              <span className="dsm-trash-name" title={item.title || item.sessionId}>{item.title || item.sessionId}</span>
              <span className="dsm-trash-date">{formatDate(item.deletedAt)}</span>
              <span className="dsm-trash-actions">
                <button type="button" className="archv-btn" disabled={busy !== null || !canRestore.available}
                  title={canRestore.available ? '恢复到删除前的位置与归档状态' : canRestore.reason}
                  onClick={() => onRestore(item.sessionId)}>恢复</button>
                <button type="button" className="archv-btn archv-del" disabled={busy !== null || !canPurge.available}
                  title={canPurge.available ? undefined : canPurge.reason}
                  onClick={() => onPurge(item.sessionId)}>彻底删除</button>
              </span>
            </div>
          ))}
        </div>
      )}
    </>
  )
}

export function SessionPreferences({
  archive, lastCheck, archiveBusy, onArchiveChange, onCheck, onReadArchive,
  draftMode, onDraftChange, beta, betaBusy, onToggleBeta, onReadBeta, onClose,
}) {
  return (
    <section className="mv-sheet dsm-preferences" aria-label="会话偏好">
      <div className="mv-sheet-head">
        <h3 className="mv-sheet-title">会话偏好</h3>
        <button type="button" className="mv-sheet-close" aria-label="关闭会话偏好" onClick={onClose}>×</button>
      </div>
      <div className="dsm-pref">
        <div>
          <label className="dsm-pref-name" htmlFor="dsm-aa-days">自动归档</label>
          <p>按闲置天数归档，跳过当前会话。归档后可恢复。</p>
        </div>
        {archive ? (
          <select id="dsm-aa-days" value={archive.settings.inactiveDays} disabled={archiveBusy}
            onChange={e => onArchiveChange({ inactiveDays: Number(e.target.value) })}>
            <option value="0">不自动归档</option>
            {[30, 60, 90].map(days => <option value={days} key={days}>{days} 天未活跃</option>)}
          </select>
        ) : <ReadStatus failed={archive === null} retry={onReadArchive} />}
        {archive && (
          <div className="dsm-pref-extra">
            <label className="aa-check">
              <input type="checkbox" checked={archive.settings.skipStarred !== false} disabled={archiveBusy}
                onChange={e => onArchiveChange({ skipStarred: e.target.checked })} />
              跳过已收藏的会话
            </label>
            <button type="button" className="archv-btn" disabled={archiveBusy || !archive.settings.inactiveDays} onClick={onCheck}>
              {archiveBusy ? '检查中…' : '立即检查'}
            </button>
            <p>{lastCheck ? `上次检查 ${lastCheck}，归档 ${archive.lastArchivedCount} 个` : '开启后，打开会话管理时每天最多检查一次。'}</p>
          </div>
        )}
      </div>
      <div className="dsm-pref">
        <div>
          <label className="dsm-pref-name" htmlFor="dswb-subagent-button">侧栏子代理按钮</label>
          <p>展开或收起会话下的子代理。悬停模式也支持键盘聚焦。</p>
        </div>
        <select id="dswb-subagent-button" defaultValue={localStorage.getItem('dswb-subagent-button') || 'hover'}
          onChange={event => {
            localStorage.setItem('dswb-subagent-button', event.target.value)
            window.dispatchEvent(new Event('dswb:subagent-button'))
          }}>
          <option value="hover">悬停时显示</option>
          <option value="always">始终显示</option>
          <option value="off">隐藏</option>
        </select>
      </div>
      <div className="dsm-pref">
        <div>
          <label className="dsm-pref-name" htmlFor="dsm-draft-sort">侧栏草稿排序</label>
          <p>置顶草稿在消息栏单独分组。手动排序时只显示图标。</p>
        </div>
        <select id="dsm-draft-sort" value={draftMode} onChange={e => onDraftChange(e.target.value)}>
          <option value={DRAFT_SORT_MODES.RECENCY}>按输入时间混排</option>
          <option value={DRAFT_SORT_MODES.PINNED_GROUP}>置顶并分组</option>
        </select>
      </div>
      <div className="dsm-pref">
        <div>
          <span className="dsm-pref-name" id="dsm-beta-label">压缩扩展 <span className="dsm-beta">Beta</span></span>
          <p>在输入栏使用自定义压缩、原文召回和上下文裁剪等功能。</p>
        </div>
        {typeof beta === 'boolean' ? (
          <button type="button" className="dsm-switch" role="switch" aria-checked={beta} aria-labelledby="dsm-beta-label"
            disabled={betaBusy} onClick={onToggleBeta}>
            {betaBusy ? '保存中…' : beta ? '已开启' : '已关闭'}<span aria-hidden="true" />
          </button>
        ) : <ReadStatus failed={beta === null} retry={onReadBeta} />}
      </div>
    </section>
  )
}

function ReadStatus({ failed, retry }) {
  return failed
    ? <button type="button" className="archv-btn" onClick={retry}>读取失败，重试</button>
    : <span role="status" className="maint-note">读取中…</span>
}
