export const PRESET_ORDER = Object.freeze([
  'read-only',
  'workspace-write',
  'auto',
  'danger-full-access',
])

const PRESET_META = Object.freeze({
  'read-only': {
    value: 'read-only',
    shortLabel: '只读',
    title: '仅可查看（只读模式）',
    tone: 'ro',
  },
  'workspace-write': {
    value: 'workspace-write',
    shortLabel: '询问',
    title: '工作区内修改（需确认）',
    tone: 'ask',
  },
  auto: {
    value: 'auto',
    shortLabel: '自动',
    title: '自动审查（实验性内置自动模式）',
    tone: 'auto',
  },
  'danger-full-access': {
    value: 'danger-full-access',
    shortLabel: '完全',
    title: '完全权限（无沙箱）',
    tone: 'full',
  },
})

/**
 * Derive the ordered 3-state (or 4-state when built-in `auto` review is enabled)
 * segment descriptors from the host permission catalog.
 */
export function resolvePermissionSegments(catalogOptions) {
  const available = new Set()
  if (Array.isArray(catalogOptions)) {
    for (const opt of catalogOptions) {
      const val = typeof opt === 'string' ? opt : opt?.value
      if (typeof val === 'string' && val) available.add(val)
    }
  }
  const hasAuto = available.has('auto')
  const order = hasAuto
    ? ['read-only', 'workspace-write', 'auto', 'danger-full-access']
    : ['read-only', 'workspace-write', 'danger-full-access']

  return order.map((value) => {
    const meta = PRESET_META[value]
    return {
      ...meta,
      available: available.size === 0 || available.has(value),
    }
  })
}
