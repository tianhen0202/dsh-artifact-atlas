/**
 * Client half of the Artifact Atlas plugin.
 *
 * One entry is registered in the conversation header utilities slot, so every conversation
 * gets an always-visible "产物" button. Opening it shows a full-screen portal dialog with:
 *   - 按对话: the current conversation's artifacts + an evidence-backed explanation
 *   - 按工作区: workspaces → conversations → artifacts, with per-workspace/per-conversation counts
 *
 * Plain JavaScript by design (no JSX, no build step), loaded by DSH's client module loader.
 */
window.__ModuleLoader__.load({
  id: 'dsh-artifact-atlas',
  factory(require) {
    const React = require('react')
    const ReactDOM = require('react-dom')
    const h = React.createElement
    const createPortal = ReactDOM && typeof ReactDOM.createPortal === 'function'
      ? ReactDOM.createPortal
      : ((node) => node)

    const API = '/api/artifact-atlas'
    const SLOT = 'conversation.session.header.utilities'
    const ENTRY_ID = 'artifact-atlas'
    const CATEGORY_ORDER = ['image', 'document', 'code', 'data', 'media', 'other']
    const CATEGORY_LABELS = {
      all: '全部',
      image: '图片',
      document: '文档',
      code: '代码',
      data: '数据',
      media: '媒体',
      other: '其他',
    }
    const CATEGORY_COLORS = {
      image: '#8b5cf6',
      document: '#3b82f6',
      code: '#10b981',
      data: '#f59e0b',
      media: '#ec4899',
      other: '#64748b',
    }
    const ERROR_TEXT = {
      missing_session_id: '缺少对话 ID',
      missing_workspace_id: '缺少工作区 ID',
      missing_path: '缺少文件路径',
      workspace_not_found: '找不到这个工作区',
      artifact_not_found: '这个文件已不在本对话的产物索引中',
      desktop_open_unavailable: '当前 DSH 运行环境不支持调用系统文件打开器',
      invalid_json: '请求格式不正确',
      request_failed: '读取产物失败',
    }

    let mounted = false
    const countCache = new Map()

    // ------------------------------------------------------------------ utilities

    function friendlyError(error, fallback) {
      const raw = String((error && error.message) || error || '')
      if (!raw) return fallback || '操作失败'
      if (ERROR_TEXT[raw]) return ERROR_TEXT[raw]
      if (/AbortError|aborted|timed out|timeout/i.test(raw)) return '请求超时，请稍后重试'
      if (/Failed to fetch|NetworkError|fetch failed/i.test(raw)) return '无法连接到 DSH Host 服务'
      return raw
    }

    async function fetchJson(url, options, timeoutMs) {
      const controller = typeof AbortController !== 'undefined' ? new AbortController() : null
      const timer = controller ? setTimeout(() => controller.abort(), timeoutMs || 15000) : null
      try {
        const response = await fetch(url, Object.assign({}, options || {}, controller ? { signal: controller.signal } : {}))
        let data = null
        try { data = await response.json() } catch { data = null }
        if (!response.ok || !data || data.ok === false) {
          const code = data && (data.message || data.error)
          throw new Error(typeof code === 'string' && code ? code : `请求失败（HTTP ${response.status}）`)
        }
        return data
      } catch (error) {
        if (error && error.name === 'AbortError') throw new Error('请求超时')
        throw error
      } finally {
        if (timer) clearTimeout(timer)
      }
    }

    async function fetchSession(sessionId, fresh, summary) {
      const params = new URLSearchParams({ id: sessionId })
      if (fresh) params.set('fresh', '1')
      if (summary) params.set('summary', '1')
      const data = await fetchJson(`${API}/session?${params.toString()}`, {}, summary ? 12000 : 20000)
      return data.session
    }

    async function fetchSessionCount(sessionId, fresh) {
      const cached = countCache.get(sessionId)
      if (!fresh && cached && Date.now() - cached.at < 10000) return cached.count
      const session = await fetchSession(sessionId, false, true)
      const count = Number(session && session.summary && session.summary.fileCount) || 0
      countCache.set(sessionId, { at: Date.now(), count })
      return count
    }

    function formatTime(ms) {
      if (!ms) return '—'
      const date = new Date(ms)
      if (Number.isNaN(date.getTime())) return '—'
      try {
        return new Intl.DateTimeFormat('zh-CN', { month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hour12: false }).format(date)
      } catch {
        return date.toLocaleString()
      }
    }

    function formatFullTime(ms) {
      if (!ms) return '—'
      const date = new Date(ms)
      if (Number.isNaN(date.getTime())) return '—'
      try {
        return new Intl.DateTimeFormat('zh-CN', { year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false }).format(date)
      } catch {
        return date.toLocaleString()
      }
    }

    function samePathLoose(a, b) {
      return String(a || '').replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase()
        === String(b || '').replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase()
    }

    function matchesQuery(artifact, query) {
      const q = String(query || '').trim().toLowerCase()
      if (!q) return true
      return [artifact.name, artifact.path, artifact.relativePath, artifact.kindLabel, artifact.whatText,
        artifact.purposeText, artifact.presentDescription, artifact.whyText]
        .some((value) => String(value || '').toLowerCase().includes(q))
    }

    function filterArtifacts(list, query, category, sort) {
      const filtered = (list || []).filter((artifact) => {
        if (category && category !== 'all' && artifact.category !== category) return false
        return matchesQuery(artifact, query)
      })
      const sorted = filtered.slice()
      if (sort === 'oldest') sorted.sort((a, b) => (a.createdAt || 0) - (b.createdAt || 0))
      else if (sort === 'name') sorted.sort((a, b) => a.name.localeCompare(b.name, 'zh-CN'))
      else sorted.sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0))
      return sorted
    }

    function groupByFolder(list) {
      const map = new Map()
      for (const artifact of list) {
        const label = artifact.folderLabel || '对话工作目录根'
        if (!map.has(label)) map.set(label, [])
        map.get(label).push(artifact)
      }
      return [...map.entries()].map(([label, items]) => ({ label, items }))
    }

    async function writeClipboard(text) {
      if (navigator.clipboard && navigator.clipboard.writeText) {
        await navigator.clipboard.writeText(text)
        return
      }
      const area = document.createElement('textarea')
      area.value = text
      area.style.position = 'fixed'
      area.style.opacity = '0'
      document.body.appendChild(area)
      area.select()
      const ok = document.execCommand('copy')
      document.body.removeChild(area)
      if (!ok) throw new Error('复制失败')
    }

    // ------------------------------------------------------------------ icons

    const ICON_PATHS = {
      atlas: ['M12 3 3 7.5 12 12l9-4.5L12 3Z', 'M3 12l9 4.5 9-4.5', 'M3 16.5 12 21l9-4.5'],
      close: ['M6 6l12 12M18 6 6 18'],
      refresh: ['M20 11a8 8 0 1 0-2.3 6.1', 'M20 4v7h-7'],
      search: ['M10.5 4a6.5 6.5 0 1 0 0 13 6.5 6.5 0 0 0 0-13Z', 'M15.5 15.5 20 20'],
      folder: ['M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V7Z'],
      chat: ['M4 5h16v11H9l-5 4V5Z'],
      workspace: ['M4 4h6v6H4zM14 4h6v6h-6zM4 14h6v6H4zM14 14h6v6h-6z'],
      external: ['M14 4h6v6', 'M20 4 10 14', 'M18 13v5a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h5'],
      reveal: ['M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V7Z', 'M12 11v5M9.5 13.5 12 16l2.5-2.5'],
      copy: ['M8 8h11v11H8z', 'M5 16V5h11'],
      file: ['M6 3h8l4 4v14H6z', 'M14 3v4h4'],
      image: ['M4 5h16v14H4z', 'M8 10a1.5 1.5 0 1 0 0-3 1.5 1.5 0 0 0 0 3Z', 'M4 16l5-5 4 4 2-2 5 5'],
      code: ['M9 7 4 12l5 5', 'M15 7l5 5-5 5', 'M13 5l-2 14'],
      data: ['M5 7c0-1.7 3.1-3 7-3s7 1.3 7 3-3.1 3-7 3-7-1.3-7-3Z', 'M5 7v10c0 1.7 3.1 3 7 3s7-1.3 7-3V7', 'M5 12c0 1.7 3.1 3 7 3s7-1.3 7-3'],
      document: ['M6 3h8l4 4v14H6z', 'M9 11h6M9 15h6M9 7h2'],
      media: ['M8 5v14l11-7L8 5Z'],
      other: ['M6 3h8l4 4v14H6z', 'M9 13h6'],
      info: ['M12 3a9 9 0 1 0 0 18 9 9 0 0 0 0-18Z', 'M12 11v6', 'M12 7.5v.5'],
      check: ['M5 12.5 10 17 19 7'],
      clock: ['M12 3a9 9 0 1 0 0 18 9 9 0 0 0 0-18Z', 'M12 7v5l3 2'],
      chevron: ['M9 6l6 6-6 6'],
      spark: ['M12 3l1.8 5.2L19 10l-5.2 1.8L12 17l-1.8-5.2L5 10l5.2-1.8L12 3Z', 'M19 16v4M17 18h4'],
    }

    function Icon(props) {
      const name = props.name || 'file'
      const paths = ICON_PATHS[name] || ICON_PATHS.file
      return h('svg', {
        width: props.size || 16,
        height: props.size || 16,
        viewBox: '0 0 24 24',
        fill: 'none',
        stroke: 'currentColor',
        strokeWidth: 1.7,
        strokeLinecap: 'round',
        strokeLinejoin: 'round',
        'aria-hidden': true,
        className: props.className,
        style: props.style,
      }, paths.map((d, index) => h('path', { key: index, d })))
    }

    function FileGlyph(props) {
      const artifact = props.artifact
      const color = CATEGORY_COLORS[artifact.category] || CATEGORY_COLORS.other
      const name = artifact.category === 'other' ? 'other' : artifact.category
      return h('span', {
        className: 'dshatlas-glyph',
        style: { width: props.size || 30, height: props.size || 30, background: `${color}1f`, color },
      }, h(Icon, { name, size: Math.round((props.size || 30) * 0.55) }))
    }

    function Spinner(props) {
      return h('span', { className: `dshatlas-spinner${props.small ? ' dshatlas-spinner-small' : ''}`, role: 'status', 'aria-label': props.label || '加载中' })
    }

    // ------------------------------------------------------------------ small UI pieces

    function SearchBox(props) {
      return h('div', { className: `dshatlas-search${props.className ? ` ${props.className}` : ''}` },
        h(Icon, { name: 'search', size: 14, className: 'dshatlas-search-icon' }),
        h('input', {
          type: 'search',
          value: props.value,
          placeholder: props.placeholder,
          'aria-label': props.placeholder,
          spellCheck: false,
          onChange: (event) => props.onChange(event.target.value),
        }),
        props.value
          ? h('button', {
              type: 'button',
              className: 'dshatlas-search-clear',
              title: '清除',
              'aria-label': '清除搜索',
              onClick: () => props.onChange(''),
            }, h(Icon, { name: 'close', size: 11 }))
          : null,
      )
    }

    function EmptyState(props) {
      return h('div', { className: `dshatlas-state${props.compact ? ' dshatlas-state-compact' : ''}` },
        h('div', { className: 'dshatlas-state-icon' }, h(Icon, { name: props.icon || 'atlas', size: props.compact ? 22 : 30 })),
        h('div', { className: 'dshatlas-state-title' }, props.title),
        props.children ? h('div', { className: 'dshatlas-state-text' }, props.children) : null,
        props.action
          ? h('button', { type: 'button', className: 'dshatlas-btn', onClick: props.action.onClick }, props.action.label)
          : null,
      )
    }

    function ErrorState(props) {
      return h('div', { className: 'dshatlas-state dshatlas-state-error', role: 'alert' },
        h('div', { className: 'dshatlas-state-icon' }, h(Icon, { name: 'info', size: 26 })),
        h('div', { className: 'dshatlas-state-title' }, props.title || '读取失败'),
        h('div', { className: 'dshatlas-state-text' }, props.message || '请稍后重试'),
        props.onRetry
          ? h('button', { type: 'button', className: 'dshatlas-btn', onClick: props.onRetry }, '重试')
          : null,
      )
    }

    function SourceBadge(props) {
      return h('span', { className: `dshatlas-source${props.kind ? ` dshatlas-source-${props.kind}` : ''}`, title: props.title || undefined }, props.children)
    }

    function FileRow(props) {
      const artifact = props.artifact
      const selected = props.selected
      return h('button', {
        type: 'button',
        className: `dshatlas-file-row${selected ? ' is-selected' : ''}`,
        'aria-pressed': selected,
        'data-path': artifact.path,
        title: `${artifact.relativePath || artifact.path}\n单击查看说明，双击打开文件`,
        onClick: () => props.onSelect(artifact),
        onDoubleClick: () => props.onOpen(artifact),
      },
        h(FileGlyph, { artifact }),
        h('span', { className: 'dshatlas-file-main' },
          h('span', { className: 'dshatlas-file-name-row' },
            h('span', { className: 'dshatlas-file-name' }, artifact.name),
            artifact.origin === 'created' ? h('span', { className: 'dshatlas-tag dshatlas-tag-new' }, '新建') : null,
            artifact.origin === 'updated' ? h('span', { className: 'dshatlas-tag dshatlas-tag-edit' }, '修改') : null,
            artifact.origin === 'presented' ? h('span', { className: 'dshatlas-tag dshatlas-tag-present' }, '展示') : null,
            artifact.presented && artifact.origin !== 'presented' ? h('span', { className: 'dshatlas-tag dshatlas-tag-present' }, '已展示') : null,
          ),
          h('span', { className: 'dshatlas-file-sub' }, artifact.relativePath || artifact.path),
          h('span', { className: 'dshatlas-file-purpose' },
            h(Icon, { name: 'info', size: 11 }),
            h('span', null, artifact.purposeText),
          ),
          h('span', { className: 'dshatlas-file-meta' },
            h('span', null, artifact.kindLabel),
            h('span', { className: 'dshatlas-dot' }, '·'),
            h('span', null, formatTime(artifact.updatedAt)),
            h('span', { className: 'dshatlas-dot' }, '·'),
            h('span', null, `第 ${artifact.firstTurn || '?'} 轮`),
          ),
        ),
      )
    }

    // ------------------------------------------------------------------ detail pane

    function DetailSection(props) {
      return h('section', { className: `dshatlas-section${props.className ? ` ${props.className}` : ''}` },
        h('div', { className: 'dshatlas-section-title' },
          props.icon ? h(Icon, { name: props.icon, size: 14 }) : null,
          h('span', null, props.title),
          props.aside || null,
        ),
        props.children,
      )
    }

    function ArtifactDetail(props) {
      const artifact = props.artifact
      const opening = props.openingPath === artifact.path
      const operationTitle = artifact.origin === 'created'
        ? '为什么在本次对话中创建'
        : artifact.origin === 'updated'
          ? '为什么在本次对话中修改'
          : '为什么在本次对话中展示'
      const hasEvidence = Boolean(artifact.userPrompt || artifact.assistantContext || artifact.contentExcerpt || artifact.latestChangeExcerpt)

      return h('div', { className: 'dshatlas-detail', 'data-artifact-detail': artifact.path },
        h('div', { className: 'dshatlas-detail-head' },
          h(FileGlyph, { artifact, size: 42 }),
          h('div', { className: 'dshatlas-detail-head-main' },
            h('div', { className: 'dshatlas-detail-name' }, artifact.name),
            h('div', { className: 'dshatlas-detail-tags' },
              h('span', { className: `dshatlas-tag dshatlas-tag-${artifact.origin === 'created' ? 'new' : artifact.origin === 'updated' ? 'edit' : 'present'}` },
                artifact.origin === 'created' ? '本次对话新建' : artifact.origin === 'updated' ? '本次对话修改' : '本次对话展示'),
              h('span', { className: 'dshatlas-tag dshatlas-tag-kind' }, artifact.kindLabel),
              artifact.presented ? h('span', { className: 'dshatlas-tag dshatlas-tag-present' }, '已作为交付物展示') : null,
            ),
            h('div', { className: 'dshatlas-detail-path', title: artifact.path }, artifact.path),
          ),
        ),
        h('div', { className: 'dshatlas-actions' },
          h('button', {
            type: 'button',
            className: 'dshatlas-btn dshatlas-btn-primary',
            disabled: opening,
            onClick: () => props.onOpen(artifact),
            title: '用系统默认程序打开',
          }, h(Icon, { name: 'external', size: 14 }), h('span', null, opening ? '正在打开…' : '打开文件')),
          h('button', {
            type: 'button',
            className: 'dshatlas-btn',
            onClick: () => props.onReveal(artifact),
            title: '在系统文件管理器中显示',
          }, h(Icon, { name: 'reveal', size: 14 }), h('span', null, '显示位置')),
          h('button', {
            type: 'button',
            className: 'dshatlas-btn',
            onClick: () => props.onCopy(artifact.path),
            title: '复制完整路径',
          }, h(Icon, { name: 'copy', size: 14 }), h('span', null, '复制路径')),
        ),
        h('div', { className: 'dshatlas-facts' },
          h('div', { className: 'dshatlas-fact' },
            h('span', { className: 'dshatlas-fact-label' }, artifact.created ? '首次创建' : '首次记录'),
            h('span', { className: 'dshatlas-fact-value', title: formatFullTime(artifact.createdAt) }, formatTime(artifact.createdAt)),
          ),
          h('div', { className: 'dshatlas-fact' },
            h('span', { className: 'dshatlas-fact-label' }, '最近变更'),
            h('span', { className: 'dshatlas-fact-value', title: formatFullTime(artifact.updatedAt) }, formatTime(artifact.updatedAt)),
          ),
          h('div', { className: 'dshatlas-fact' },
            h('span', { className: 'dshatlas-fact-label' }, '记录操作'),
            h('span', { className: 'dshatlas-fact-value' }, `${artifact.operationCount} 次`),
          ),
          h('div', { className: 'dshatlas-fact' },
            h('span', { className: 'dshatlas-fact-label' }, '首次出现'),
            h('span', { className: 'dshatlas-fact-value' }, `第 ${artifact.firstTurn || '?'} 轮`),
          ),
        ),
        h(DetailSection, {
          title: '这是什么',
          icon: 'file',
          aside: h(SourceBadge, { kind: 'infer', title: artifact.whatDetail }, artifact.category === 'code' || artifact.category === 'data' ? '按内容特征推断' : '按类型推断'),
        },
          h('p', { className: 'dshatlas-lead' }, artifact.whatText),
          h('p', { className: 'dshatlas-muted' }, artifact.whatDetail),
        ),
        h(DetailSection, {
          title: '用途',
          icon: 'spark',
          aside: h(SourceBadge, {
            kind: artifact.purposeSource === 'present-description' || artifact.purposeSource === 'assistant-context' ? 'explicit' : artifact.purposeSource === 'heuristic' ? 'infer' : 'plain',
          }, artifact.purposeSourceLabel),
        },
          h('p', { className: 'dshatlas-lead' }, artifact.purposeText),
          artifact.purposeSource === 'heuristic'
            ? h('p', { className: 'dshatlas-note' }, '这是自动推断：对话里没有直接说明该文件的用途。请以下方原始请求、写入内容和文件本身为准。')
            : null,
        ),
        h(DetailSection, {
          title: operationTitle,
          icon: 'chat',
          aside: h(SourceBadge, { kind: artifact.confidence === 'high' ? 'explicit' : artifact.confidence === 'medium' ? 'infer' : 'plain' }, artifact.confidenceLabel),
        },
          h('p', { className: 'dshatlas-lead' }, artifact.whyText),
          hasEvidence ? h('div', { className: 'dshatlas-evidence' },
            artifact.userPrompt
              ? h('div', { className: 'dshatlas-evidence-block' },
                  h('div', { className: 'dshatlas-evidence-label' }, `第 ${artifact.userPromptTurn || '?'} 轮 · 用户请求原文摘录`),
                  h('blockquote', null, artifact.userPrompt),
                )
              : null,
            artifact.assistantContext
              ? h('div', { className: 'dshatlas-evidence-block' },
                  h('div', { className: 'dshatlas-evidence-label' }, artifact.assistantContextIsMatch === false ? '助手同轮后续说明' : '助手在对话中的相关说明'),
                  h('blockquote', null, artifact.assistantContext),
                )
              : null,
            artifact.latestChangeExcerpt && artifact.latestChangeExcerpt !== artifact.contentExcerpt
              ? h('div', { className: 'dshatlas-evidence-block' },
                  h('div', { className: 'dshatlas-evidence-label' }, artifact.origin === 'created' ? '最近一次修改后的内容摘录' : '本次修改后的内容摘录'),
                  h('pre', null, artifact.latestChangeExcerpt),
                )
              : null,
            artifact.contentExcerpt
              ? h('div', { className: 'dshatlas-evidence-block' },
                  h('div', { className: 'dshatlas-evidence-label' }, artifact.origin === 'created' ? '创建时写入的内容摘录' : '文件内容摘录'),
                  h('pre', null, artifact.contentExcerpt),
                )
              : null,
          ) : null,
        ),
        h(DetailSection, { title: '记录的操作', icon: 'clock' },
          h('div', { className: 'dshatlas-timeline' },
            artifact.operations.slice().reverse().map((op, index) => h('div', { className: 'dshatlas-timeline-item', key: `${op.seq}-${op.type}-${index}` },
              h('span', { className: `dshatlas-timeline-dot dshatlas-timeline-dot-${op.type}` }),
              h('span', { className: 'dshatlas-timeline-main' },
                h('strong', null, op.label),
                h('span', { className: 'dshatlas-timeline-tool' }, op.tool),
                h('span', { className: 'dshatlas-timeline-turn' }, `第 ${op.turn || '?'} 轮`),
              ),
              h('span', { className: 'dshatlas-timeline-time', title: formatFullTime(op.time) }, formatTime(op.time)),
            )),
          ),
        ),
        h('div', { className: 'dshatlas-method' },
          h(Icon, { name: 'info', size: 14 }),
          h('p', null,
            '说明仅来自本次对话的只读会话日志和写入内容，按固定规则归纳，不调用模型补写。',
            '类型与用途推断已标注来源；文件由 Shell 命令直接生成、又未通过 present 展示时，当前索引不会收录。',
          ),
        ),
      )
    }

    // ------------------------------------------------------------------ conversation view

    function ConversationView(props) {
      const session = props.session
      const artifacts = session.artifacts || []
      const categoryCounts = {}
      for (const artifact of artifacts) categoryCounts[artifact.category] = (categoryCounts[artifact.category] || 0) + 1
      const filtered = filterArtifacts(artifacts, props.query, props.category, props.sort)
      const visible = filtered.slice(0, props.limit)
      const groups = groupByFolder(visible)
      const summary = session.summary || {}
      const hasFilter = Boolean(props.query.trim()) || props.category !== 'all'

      return h('div', { className: 'dshatlas-view dshatlas-conversation' },
        h('div', { className: 'dshatlas-pane dshatlas-file-pane' },
          h('div', { className: 'dshatlas-file-head' },
            h('div', { className: 'dshatlas-pane-title' },
              h('span', { className: 'dshatlas-pane-title-icon' }, h(Icon, { name: 'chat', size: 15 })),
              h('span', { className: 'dshatlas-pane-title-text', title: session.title }, session.title),
              props.loading ? h(Spinner, { small: true, label: '刷新中' }) : null,
            ),
            h('div', { className: 'dshatlas-pane-sub' },
              session.workspace ? `${session.workspace.title}${session.workspace.path ? ` · ${session.workspace.path}` : ''}` : (session.cwd || '未知工作区'),
              ' · ',
              `共 ${summary.fileCount || 0} 个文件，新建 ${summary.createdFileCount || 0}`,
            ),
            h('div', { className: 'dshatlas-toolbar' },
              h(SearchBox, {
                value: props.query,
                onChange: props.onQueryChange,
                placeholder: '搜索文件名、路径、用途或原因…',
              }),
              h('div', { className: 'dshatlas-toolbar-row' },
                h('div', { className: 'dshatlas-chips', role: 'group', 'aria-label': '按类型筛选' },
                  ['all', ...CATEGORY_ORDER.filter((key) => categoryCounts[key])].map((key) => h('button', {
                    key,
                    type: 'button',
                    className: `dshatlas-chip${props.category === key ? ' is-active' : ''}`,
                    onClick: () => props.onCategoryChange(key),
                  }, CATEGORY_LABELS[key] || key, h('span', { className: 'dshatlas-chip-count' }, key === 'all' ? artifacts.length : categoryCounts[key] || 0))),
                ),
                h('select', {
                  className: 'dshatlas-select',
                  value: props.sort,
                  'aria-label': '排序方式',
                  onChange: (event) => props.onSortChange(event.target.value),
                },
                  h('option', { value: 'recent' }, '最近更新'),
                  h('option', { value: 'oldest' }, '最早创建'),
                  h('option', { value: 'name' }, '按名称'),
                ),
              ),
            ),
          ),
          h('div', { className: 'dshatlas-file-scroll' },
            artifacts.length === 0
              ? h(EmptyState, { icon: 'atlas', title: '这次对话还没有记录到产物' },
                  '这里汇总 write / edit / apply_patch / str_replace_editor 写入的文件，以及通过 present 展示的交付物。由 Shell 脚本直接生成、又未被这些工具写入或展示的文件，当前不会收录。')
              : filtered.length === 0
                ? h(EmptyState, { icon: 'search', title: '没有匹配的文件', compact: true },
                    '试试更短的关键词，或切回“全部”。',
                    h('button', {
                      type: 'button',
                      className: 'dshatlas-btn dshatlas-btn-small',
                      onClick: () => { props.onQueryChange(''); props.onCategoryChange('all') },
                    }, '清除筛选'),
                  )
                : h(React.Fragment, null,
                    groups.map((group) => h('div', { className: 'dshatlas-group', key: group.label },
                      h('div', { className: 'dshatlas-group-title' },
                        h(Icon, { name: 'folder', size: 13 }),
                        h('span', { className: 'dshatlas-group-label', title: group.label }, group.label),
                        h('span', { className: 'dshatlas-group-count' }, group.items.length),
                      ),
                      group.items.map((artifact) => h(FileRow, {
                        key: artifact.path,
                        artifact,
                        selected: artifact.path === props.selectedPath,
                        onSelect: props.onSelect,
                        onOpen: props.onOpen,
                      })),
                    )),
                    filtered.length > props.limit
                      ? h('button', {
                          type: 'button',
                          className: 'dshatlas-more',
                          onClick: () => props.onLimitChange(props.limit + 300),
                        }, `显示更多（还有 ${filtered.length - props.limit} 个）`)
                      : null,
                    hasFilter
                      ? h('div', { className: 'dshatlas-filter-note' }, `已从 ${artifacts.length} 个文件中筛出 ${filtered.length} 个`)
                      : null,
                  ),
          ),
        ),
        h('div', { className: 'dshatlas-pane dshatlas-detail-pane' },
          props.selected
            ? h(ArtifactDetail, {
                artifact: props.selected,
                openingPath: props.openingPath,
                onOpen: props.onOpen,
                onReveal: props.onReveal,
                onCopy: props.onCopy,
              })
            : h(EmptyState, { icon: 'file', title: '选择一个文件', compact: true },
                '单击左侧文件查看它是什么、用途和创建原因；双击或点“打开文件”可直接打开。'),
        ),
      )
    }

    // ------------------------------------------------------------------ workspace view

    function WorkspaceSessionList(props) {
      const [collapsed, setCollapsed] = React.useState({})
      const query = props.artifactQuery
      const sessions = props.sessions || []
      const visibleSessions = sessions
        .map((session) => ({
          session,
          items: (session.artifacts || []).filter((artifact) => matchesQuery(artifact, query)),
        }))
        .filter((entry) => entry.items.length > 0)

      if (visibleSessions.length === 0) {
        return h(EmptyState, { icon: 'search', title: query ? '没有匹配的文件' : '这个工作区还没有产物', compact: true },
          query ? '试试更短的关键词。' : '这个工作区里的对话暂时没有记录到写入或展示的文件。')
      }

      return h('div', { className: 'dshatlas-session-groups' },
        visibleSessions.map(({ session, items }) => {
          const isCollapsed = Boolean(collapsed[session.id])
          const isCurrent = session.id === props.sessionId
          return h('div', { className: 'dshatlas-session-group', key: session.id },
            h('button', {
              type: 'button',
              className: 'dshatlas-session-head',
              'aria-expanded': !isCollapsed,
              title: isCollapsed ? '展开这个对话的文件' : '收起这个对话的文件',
              onClick: () => setCollapsed((prev) => Object.assign({}, prev, { [session.id]: !prev[session.id] })),
            },
              h('span', { className: `dshatlas-session-chevron${isCollapsed ? '' : ' is-open'}` }, h(Icon, { name: 'chevron', size: 13 })),
              h('span', { className: 'dshatlas-session-title', title: session.title }, session.title),
              isCurrent ? h('span', { className: 'dshatlas-tag dshatlas-tag-current' }, '当前对话') : null,
              h('span', { className: 'dshatlas-session-count' }, `${items.length} 个文件`),
            ),
            h('div', { className: 'dshatlas-session-meta' },
              session.cwd || '',
              ' · ',
              formatTime(session.updatedAt),
            ),
            isCollapsed ? null : h('div', { className: 'dshatlas-session-files' },
              items.map((artifact) => h(FileRow, {
                key: artifact.path,
                artifact,
                selected: artifact.path === props.selectedPath,
                onSelect: props.onSelect,
                onOpen: props.onOpen,
              })),
            ),
          )
        }),
      )
    }

    function WorkspaceView(props) {
      const [workspaceQuery, setWorkspaceQuery] = React.useState('')
      const overview = props.overview
      const workspaces = overview && Array.isArray(overview.workspaces) ? overview.workspaces : []
      const filteredWorkspaces = workspaces.filter((workspace) => {
        const q = workspaceQuery.trim().toLowerCase()
        if (!q) return true
        return `${workspace.title || ''} ${workspace.path || ''}`.toLowerCase().includes(q)
      })
      const detail = props.workspaceDetail
      const selectedArtifact = props.selectedArtifact

      return h('div', { className: 'dshatlas-view dshatlas-workspace' },
        h('aside', { className: 'dshatlas-pane dshatlas-workspace-pane' },
          h('div', { className: 'dshatlas-pane-head' },
            h('div', { className: 'dshatlas-pane-title' },
              h(Icon, { name: 'workspace', size: 15 }),
              h('span', null, '工作区'),
              h('span', { className: 'dshatlas-pane-head-count' }, workspaces.length),
            ),
            h('div', { className: 'dshatlas-pane-sub' }, '每个工作区汇总了它名下所有对话的产物'),
            h(SearchBox, { value: workspaceQuery, onChange: setWorkspaceQuery, placeholder: '搜索工作区…' }),
          ),
          h('div', { className: 'dshatlas-workspace-scroll' },
            props.overviewLoading && !overview
              ? h('div', { className: 'dshatlas-state dshatlas-state-compact' }, h(Spinner, { label: '正在读取工作区' }), h('p', null, '正在读取工作区…'))
              : props.overviewError && !overview
                ? h(ErrorState, { message: props.overviewError, onRetry: () => props.onLoadOverview(true) })
                : filteredWorkspaces.length === 0
                  ? h(EmptyState, { icon: 'workspace', title: workspaces.length ? '没有匹配的工作区' : '还没有工作区', compact: true },
                      workspaces.length ? '换个关键词试试。' : '发送一条消息开始对话后，这里会按工作区汇总产物。')
                  : filteredWorkspaces.map((workspace) => {
                      const active = workspace.id === props.workspaceId
                      const current = workspace.containsSession || samePathLoose(workspace.path, props.sessionCwd)
                      return h('button', {
                        key: workspace.id,
                        type: 'button',
                        className: `dshatlas-workspace-row${active ? ' is-selected' : ''}`,
                        'aria-pressed': active,
                        onClick: () => props.onSelectWorkspace(workspace.id),
                        title: workspace.path || workspace.title,
                      },
                        h('div', { className: 'dshatlas-workspace-row-head' },
                          h('span', { className: 'dshatlas-workspace-icon' }, h(Icon, { name: 'folder', size: 15 })),
                          h('span', { className: 'dshatlas-workspace-name' }, workspace.title),
                          current ? h('span', { className: 'dshatlas-tag dshatlas-tag-current' }, '当前') : null,
                        ),
                        h('div', { className: 'dshatlas-workspace-path' }, workspace.path || '未知路径'),
                        h('div', { className: 'dshatlas-workspace-stats' },
                          h('span', { className: 'dshatlas-stat-strong' }, `${workspace.fileCount} 个文件`),
                          h('span', { className: 'dshatlas-stat-new' }, `新建 ${workspace.createdFileCount}`),
                          h('span', null, `${workspace.sessionCount} 个对话`),
                        ),
                        workspace.artifactSessionCount > 0 && workspace.artifactSessionCount !== workspace.sessionCount
                          ? h('div', { className: 'dshatlas-workspace-substats' }, `${workspace.artifactSessionCount} 个对话有产物`)
                          : null,
                      )
                    }),
          ),
        ),
        h('section', { className: 'dshatlas-pane dshatlas-workspace-session-pane' },
          detail
            ? h(React.Fragment, null,
                h('div', { className: 'dshatlas-pane-head' },
                  h('div', { className: 'dshatlas-pane-title' },
                    h(Icon, { name: 'folder', size: 15 }),
                    h('span', { className: 'dshatlas-pane-title-text', title: detail.title }, detail.title),
                    props.workspaceLoading ? h(Spinner, { small: true, label: '刷新中' }) : null,
                  ),
                  h('div', { className: 'dshatlas-pane-sub', title: detail.path || '' },
                    detail.path || '未知路径',
                    ' · ',
                    `共 ${detail.fileCount} 个文件，新建 ${detail.createdFileCount}`,
                    ' · ',
                    `${detail.sessionCount} 个对话`,
                  ),
                  h(SearchBox, {
                    value: props.artifactQuery,
                    onChange: props.onArtifactQueryChange,
                    placeholder: '在这个工作区里搜索文件…',
                  }),
                ),
                h('div', { className: 'dshatlas-workspace-files-scroll' },
                  props.workspaceError
                    ? h(ErrorState, { message: props.workspaceError, onRetry: () => props.onSelectWorkspace(detail.id, true) })
                    : h(WorkspaceSessionList, {
                        sessions: detail.sessions,
                        sessionId: props.sessionId,
                        artifactQuery: props.artifactQuery,
                        selectedPath: props.selectedPath,
                        onSelect: props.onSelectArtifact,
                        onOpen: props.onOpen,
                      }),
                ),
              )
            : props.workspaceError
              ? h(ErrorState, { message: props.workspaceError, onRetry: () => props.workspaceId && props.onSelectWorkspace(props.workspaceId, true) })
              : props.workspaceLoading || props.overviewLoading
                ? h('div', { className: 'dshatlas-state' }, h(Spinner, { label: '正在读取这个工作区的产物' }), h('p', null, '正在读取这个工作区的产物…'))
                : h(EmptyState, { icon: 'workspace', title: '选择一个工作区', compact: true }, '从左侧选择工作区，查看它名下各个对话的产物。'),
        ),
        h('div', { className: 'dshatlas-pane dshatlas-detail-pane' },
          props.workspaceLoading && !detail
            ? h('div', { className: 'dshatlas-state' }, h(Spinner, { label: '加载中' }), h('p', null, '正在加载…'))
            : selectedArtifact
              ? h(ArtifactDetail, {
                  artifact: selectedArtifact,
                  openingPath: props.openingPath,
                  onOpen: props.onOpen,
                  onReveal: props.onReveal,
                  onCopy: props.onCopy,
                })
              : h(EmptyState, { icon: 'file', title: '选择一个文件', compact: true },
                  '从中间列表选择一个文件，查看它的用途、创建原因与原始证据。'),
        ),
      )
    }

    // ------------------------------------------------------------------ modal

    const STYLE_TEXT = `
.dshatlas-backdrop{position:fixed;inset:0;z-index:100000;display:flex;align-items:center;justify-content:center;padding:24px;background:rgba(0,0,0,.48);backdrop-filter:blur(3px);-webkit-backdrop-filter:blur(3px);animation:dshatlas-fade .14s ease}
.dshatlas-modal,.dshatlas-modal *{box-sizing:border-box}
.dshatlas-modal{width:min(1280px,calc(100vw - 32px));height:min(900px,calc(100vh - 48px));display:flex;flex-direction:column;overflow:hidden;border:1px solid var(--dsw-alias-border-l2,#d9dde7);border-radius:16px;background:var(--dsw-alias-bg-base,#fff);color:var(--dsw-alias-label-primary,#1b1e26);box-shadow:0 30px 90px rgba(0,0,0,.32);font-family:inherit;font-size:13px;line-height:1.5;outline:none;animation:dshatlas-in .16s ease}
.dshatlas-header{display:flex;align-items:center;gap:16px;padding:14px 18px;border-bottom:1px solid var(--dsw-alias-border-l1,#e6e8ef);flex:0 0 auto;background:var(--dsw-alias-bg-base,#fff)}
.dshatlas-brand{display:flex;align-items:center;gap:10px;min-width:0}
.dshatlas-brand-icon{width:34px;height:34px;border-radius:10px;display:flex;align-items:center;justify-content:center;color:var(--dsw-alias-brand-primary,#4d6bfe);background:color-mix(in srgb,var(--dsw-alias-brand-primary,#4d6bfe) 12%,transparent);flex:0 0 auto}
.dshatlas-title{font-size:15px;font-weight:650;letter-spacing:.01em;white-space:nowrap}
.dshatlas-subtitle{font-size:11.5px;color:var(--dsw-alias-label-secondary,#6b7280);white-space:nowrap;margin-top:1px}
.dshatlas-tabs{display:flex;align-items:center;gap:4px;padding:3px;border-radius:10px;background:var(--dsw-alias-bg-layer-2,rgba(127,127,127,.1));flex:0 0 auto;margin-left:6px}
.dshatlas-tab{display:inline-flex;align-items:center;gap:6px;height:30px;padding:0 12px;border:0;border-radius:8px;background:transparent;color:var(--dsw-alias-label-secondary,#6b7280);font:inherit;font-size:12.5px;cursor:pointer;white-space:nowrap}
.dshatlas-tab:hover{color:var(--dsw-alias-label-primary,#1b1e26)}
.dshatlas-tab.is-active{background:var(--dsw-alias-bg-base,#fff);color:var(--dsw-alias-label-primary,#1b1e26);box-shadow:0 1px 3px rgba(0,0,0,.12)}
.dshatlas-header-actions{margin-left:auto;display:flex;align-items:center;gap:6px;flex:0 0 auto}
.dshatlas-icon-btn{width:32px;height:32px;display:inline-flex;align-items:center;justify-content:center;border:1px solid transparent;border-radius:8px;background:transparent;color:var(--dsw-alias-label-secondary,#6b7280);cursor:pointer;font:inherit}
.dshatlas-icon-btn:hover{background:var(--dsw-alias-bg-layer-2,rgba(127,127,127,.1));color:var(--dsw-alias-label-primary,#1b1e26);border-color:var(--dsw-alias-border-l1,#e6e8ef)}
.dshatlas-body{flex:1 1 auto;min-height:0;display:flex;flex-direction:column;position:relative}
.dshatlas-view{flex:1 1 auto;min-height:0;display:flex}
.dshatlas-pane{min-width:0;min-height:0}
.dshatlas-file-pane{width:40%;min-width:330px;max-width:500px;flex:0 0 auto;display:flex;flex-direction:column;border-right:1px solid var(--dsw-alias-border-l1,#e6e8ef);background:var(--dsw-alias-bg-base,#fff)}
.dshatlas-detail-pane{flex:1 1 auto;overflow-y:auto;padding:20px 24px 28px;background:var(--dsw-alias-bg-base,#fff);scrollbar-width:thin;scrollbar-color:var(--dsw-alias-border-l2,#d9dde7) transparent}
.dshatlas-file-head{padding:14px 14px 10px;border-bottom:1px solid var(--dsw-alias-border-l1,#e6e8ef);flex:0 0 auto}
.dshatlas-pane-head{padding:14px 14px 10px;border-bottom:1px solid var(--dsw-alias-border-l1,#e6e8ef);flex:0 0 auto}
.dshatlas-pane-title{display:flex;align-items:center;gap:7px;min-width:0;font-size:13px;font-weight:650}
.dshatlas-pane-title-icon{display:inline-flex;color:var(--dsw-alias-label-secondary,#6b7280);flex:0 0 auto}
.dshatlas-pane-title-text{overflow:hidden;text-overflow:ellipsis;white-space:nowrap;min-width:0}
.dshatlas-pane-head-count{margin-left:auto;font-size:11px;font-weight:500;color:var(--dsw-alias-label-secondary,#6b7280);background:var(--dsw-alias-bg-layer-2,rgba(127,127,127,.1));border-radius:8px;padding:1px 7px}
.dshatlas-pane-sub{font-size:11.5px;color:var(--dsw-alias-label-secondary,#6b7280);margin-top:4px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.dshatlas-toolbar{margin-top:10px;display:flex;flex-direction:column;gap:8px}
.dshatlas-toolbar-row{display:flex;align-items:center;gap:8px}
.dshatlas-search{position:relative;display:flex;align-items:center;min-width:0;flex:1 1 auto}
.dshatlas-search-icon{position:absolute;left:9px;color:var(--dsw-alias-label-secondary,#6b7280);pointer-events:none}
.dshatlas-search input{width:100%;height:32px;padding:0 30px 0 29px;border:1px solid var(--dsw-alias-border-l1,#e6e8ef);border-radius:8px;background:var(--dsw-alias-bg-base,#fff);color:var(--dsw-alias-label-primary,#1b1e26);font:inherit;font-size:12.5px;outline:none;min-width:0}
.dshatlas-search input::placeholder{color:var(--dsw-alias-label-secondary,#6b7280);opacity:.8}
.dshatlas-search input:focus{border-color:var(--dsw-alias-brand-primary,#4d6bfe);box-shadow:0 0 0 2px color-mix(in srgb,var(--dsw-alias-brand-primary,#4d6bfe) 16%,transparent)}
.dshatlas-search input::-webkit-search-cancel-button{display:none}
.dshatlas-search-clear{position:absolute;right:5px;width:22px;height:22px;display:inline-flex;align-items:center;justify-content:center;border:0;border-radius:6px;background:transparent;color:var(--dsw-alias-label-secondary,#6b7280);cursor:pointer;padding:0}
.dshatlas-search-clear:hover{background:var(--dsw-alias-bg-layer-2,rgba(127,127,127,.1));color:var(--dsw-alias-label-primary,#1b1e26)}
.dshatlas-chips{display:flex;align-items:center;gap:4px;flex:1 1 auto;min-width:0;overflow-x:auto;scrollbar-width:none;padding-bottom:1px}
.dshatlas-chips::-webkit-scrollbar{display:none}
.dshatlas-chip{display:inline-flex;align-items:center;gap:4px;height:24px;padding:0 8px;border:1px solid var(--dsw-alias-border-l1,#e6e8ef);border-radius:7px;background:transparent;color:var(--dsw-alias-label-secondary,#6b7280);font:inherit;font-size:11px;cursor:pointer;white-space:nowrap;flex:0 0 auto}
.dshatlas-chip:hover{background:var(--dsw-alias-bg-layer-2,rgba(127,127,127,.1));color:var(--dsw-alias-label-primary,#1b1e26)}
.dshatlas-chip.is-active{background:color-mix(in srgb,var(--dsw-alias-brand-primary,#4d6bfe) 12%,transparent);border-color:color-mix(in srgb,var(--dsw-alias-brand-primary,#4d6bfe) 45%,transparent);color:var(--dsw-alias-brand-primary,#4d6bfe);font-weight:600}
.dshatlas-chip-count{font-size:10px;opacity:.76;font-weight:500}
.dshatlas-select{height:28px;max-width:108px;flex:0 0 auto;border:1px solid var(--dsw-alias-border-l1,#e6e8ef);border-radius:8px;background:var(--dsw-alias-bg-base,#fff);color:var(--dsw-alias-label-primary,#1b1e26);font:inherit;font-size:11.5px;padding:0 6px;outline:none;cursor:pointer}
.dshatlas-select:focus{border-color:var(--dsw-alias-brand-primary,#4d6bfe)}
.dshatlas-file-scroll,.dshatlas-workspace-scroll,.dshatlas-workspace-files-scroll{flex:1 1 auto;min-height:0;overflow-y:auto;padding:8px 8px 18px;scrollbar-width:thin;scrollbar-color:var(--dsw-alias-border-l2,#d9dde7) transparent}
.dshatlas-group{margin-top:5px}
.dshatlas-group-title{display:flex;align-items:center;gap:6px;padding:7px 8px 5px;color:var(--dsw-alias-label-secondary,#6b7280);font-size:10.5px;font-weight:600;letter-spacing:.02em;position:sticky;top:-8px;z-index:2;background:var(--dsw-alias-bg-base,#fff)}
.dshatlas-group-label{overflow:hidden;text-overflow:ellipsis;white-space:nowrap;min-width:0}
.dshatlas-group-count{margin-left:auto;font-weight:500;background:var(--dsw-alias-bg-layer-2,rgba(127,127,127,.1));border-radius:7px;padding:0 6px;flex:0 0 auto}
.dshatlas-file-row{display:flex;align-items:flex-start;gap:9px;width:100%;padding:8px 9px;border:0;border-radius:9px;background:transparent;color:inherit;text-align:left;font:inherit;cursor:pointer;transition:background .12s ease}
.dshatlas-file-row:hover{background:var(--dsw-alias-bg-layer-2,rgba(127,127,127,.1))}
.dshatlas-file-row.is-selected{background:color-mix(in srgb,var(--dsw-alias-brand-primary,#4d6bfe) 10%,transparent);box-shadow:inset 2px 0 0 var(--dsw-alias-brand-primary,#4d6bfe)}
.dshatlas-glyph{display:inline-flex;align-items:center;justify-content:center;border-radius:8px;flex:0 0 auto}
.dshatlas-file-main{display:flex;flex-direction:column;gap:3px;min-width:0;flex:1 1 auto}
.dshatlas-file-name-row{display:flex;align-items:center;gap:5px;flex-wrap:wrap;min-width:0}
.dshatlas-file-name{font-size:12.5px;font-weight:600;overflow-wrap:anywhere;line-height:1.35}
.dshatlas-file-sub{font-size:11px;color:var(--dsw-alias-label-secondary,#6b7280);overflow:hidden;text-overflow:ellipsis;white-space:nowrap;line-height:1.35}
.dshatlas-file-purpose{display:flex;align-items:flex-start;gap:4px;font-size:11px;color:var(--dsw-alias-label-secondary,#6b7280);line-height:1.45}
.dshatlas-file-purpose svg{margin-top:2px;flex:0 0 auto}
.dshatlas-file-purpose span{display:-webkit-box;-webkit-line-clamp:2;-webkit-box-orient:vertical;overflow:hidden;overflow-wrap:anywhere}
.dshatlas-file-meta{display:flex;align-items:center;gap:4px;font-size:10.5px;color:var(--dsw-alias-label-secondary,#6b7280);opacity:.9;flex-wrap:wrap}
.dshatlas-dot{opacity:.6}
.dshatlas-tag{display:inline-flex;align-items:center;height:17px;padding:0 5px;border-radius:5px;font-size:9.5px;font-weight:600;line-height:1;white-space:nowrap;border:1px solid transparent}
.dshatlas-tag-new{color:var(--dsw-alias-state-success,#16a05a);background:color-mix(in srgb,var(--dsw-alias-state-success,#16a05a) 11%,transparent)}
.dshatlas-tag-edit{color:var(--dsw-alias-state-warn,#c58a12);background:color-mix(in srgb,var(--dsw-alias-state-warn,#c58a12) 12%,transparent)}
.dshatlas-tag-present{color:var(--dsw-alias-brand-primary,#4d6bfe);background:color-mix(in srgb,var(--dsw-alias-brand-primary,#4d6bfe) 10%,transparent)}
.dshatlas-tag-kind{color:var(--dsw-alias-label-secondary,#6b7280);border-color:var(--dsw-alias-border-l1,#e6e8ef);font-weight:500}
.dshatlas-tag-current{color:var(--dsw-alias-brand-primary,#4d6bfe);border-color:color-mix(in srgb,var(--dsw-alias-brand-primary,#4d6bfe) 35%,transparent);background:transparent}
.dshatlas-more{display:block;width:calc(100% - 12px);margin:10px 6px 2px;height:30px;border:1px dashed var(--dsw-alias-border-l2,#d9dde7);border-radius:8px;background:transparent;color:var(--dsw-alias-label-secondary,#6b7280);font:inherit;font-size:11.5px;cursor:pointer}
.dshatlas-more:hover{color:var(--dsw-alias-label-primary,#1b1e26);background:var(--dsw-alias-bg-layer-2,rgba(127,127,127,.1))}
.dshatlas-filter-note{padding:9px 8px 0;font-size:10.5px;color:var(--dsw-alias-label-secondary,#6b7280);text-align:center}
.dshatlas-state{display:flex;flex-direction:column;align-items:center;justify-content:center;gap:9px;padding:42px 26px;text-align:center;color:var(--dsw-alias-label-secondary,#6b7280);min-height:180px;height:100%}
.dshatlas-state-compact{padding:26px 18px;min-height:130px}
.dshatlas-state-icon{width:52px;height:52px;border-radius:15px;display:flex;align-items:center;justify-content:center;color:var(--dsw-alias-label-secondary,#6b7280);background:var(--dsw-alias-bg-layer-2,rgba(127,127,127,.1))}
.dshatlas-state-title{font-size:13.5px;font-weight:620;color:var(--dsw-alias-label-primary,#1b1e26)}
.dshatlas-state-text{font-size:12px;max-width:390px;line-height:1.65}
.dshatlas-state-error .dshatlas-state-icon{color:var(--dsw-alias-state-error,#d84a4a);background:color-mix(in srgb,var(--dsw-alias-state-error,#d84a4a) 11%,transparent)}
.dshatlas-state p{margin:0;font-size:12px}
.dshatlas-btn{display:inline-flex;align-items:center;justify-content:center;gap:5px;height:31px;padding:0 11px;border:1px solid var(--dsw-alias-border-l1,#e6e8ef);border-radius:8px;background:var(--dsw-alias-bg-base,#fff);color:var(--dsw-alias-label-primary,#1b1e26);font:inherit;font-size:12px;font-weight:550;cursor:pointer;white-space:nowrap}
.dshatlas-btn:hover{background:var(--dsw-alias-bg-layer-2,rgba(127,127,127,.1))}
.dshatlas-btn:disabled{opacity:.55;cursor:default}
.dshatlas-btn-primary{background:var(--dsw-alias-brand-primary,#4d6bfe);border-color:var(--dsw-alias-brand-primary,#4d6bfe);color:#fff}
.dshatlas-btn-primary:hover{filter:brightness(.94);background:var(--dsw-alias-brand-primary,#4d6bfe)}
.dshatlas-btn-small{height:27px;font-size:11.5px;padding:0 10px}
.dshatlas-spinner{width:22px;height:22px;border:2px solid var(--dsw-alias-border-l2,#d9dde7);border-top-color:var(--dsw-alias-brand-primary,#4d6bfe);border-radius:50%;display:inline-block;animation:dshatlas-spin .8s linear infinite;flex:0 0 auto}
.dshatlas-spinner-small{width:12px;height:12px;border-width:1.5px}
.dshatlas-detail{display:flex;flex-direction:column;gap:13px;max-width:900px}
.dshatlas-detail-head{display:flex;align-items:flex-start;gap:11px;min-width:0}
.dshatlas-detail-head-main{min-width:0;flex:1 1 auto}
.dshatlas-detail-name{font-size:16px;font-weight:680;line-height:1.35;overflow-wrap:anywhere}
.dshatlas-detail-tags{display:flex;align-items:center;gap:5px;flex-wrap:wrap;margin-top:5px}
.dshatlas-detail-path{margin-top:6px;font-size:11px;color:var(--dsw-alias-label-secondary,#6b7280);overflow-wrap:anywhere;line-height:1.5}
.dshatlas-actions{display:flex;align-items:center;gap:6px;flex-wrap:wrap}
.dshatlas-facts{display:grid;grid-template-columns:repeat(4,minmax(0,1fr));gap:1px;border:1px solid var(--dsw-alias-border-l1,#e6e8ef);border-radius:10px;overflow:hidden;background:var(--dsw-alias-border-l1,#e6e8ef)}
.dshatlas-fact{display:flex;flex-direction:column;gap:2px;padding:9px 10px;background:var(--dsw-alias-bg-base,#fff);min-width:0}
.dshatlas-fact-label{font-size:10px;color:var(--dsw-alias-label-secondary,#6b7280);white-space:nowrap}
.dshatlas-fact-value{font-size:11.5px;font-weight:550;font-variant-numeric:tabular-nums;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.dshatlas-section{border:1px solid var(--dsw-alias-border-l1,#e6e8ef);border-radius:11px;padding:13px 15px;background:var(--dsw-alias-bg-base,#fff)}
.dshatlas-section-title{display:flex;align-items:center;gap:6px;font-size:12px;font-weight:650;margin-bottom:8px;color:var(--dsw-alias-label-primary,#1b1e26)}
.dshatlas-section-title > svg{color:var(--dsw-alias-label-secondary,#6b7280);flex:0 0 auto}
.dshatlas-section-title > span:first-of-type{flex:1 1 auto}
.dshatlas-source{display:inline-flex;align-items:center;height:20px;padding:0 7px;border-radius:6px;font-size:10px;font-weight:500;white-space:nowrap;border:1px solid var(--dsw-alias-border-l1,#e6e8ef);color:var(--dsw-alias-label-secondary,#6b7280);max-width:100%;overflow:hidden;text-overflow:ellipsis}
.dshatlas-source-explicit{color:var(--dsw-alias-state-success,#16a05a);border-color:color-mix(in srgb,var(--dsw-alias-state-success,#16a05a) 30%,transparent);background:color-mix(in srgb,var(--dsw-alias-state-success,#16a05a) 7%,transparent)}
.dshatlas-source-infer{color:var(--dsw-alias-state-warn,#c58a12);border-color:color-mix(in srgb,var(--dsw-alias-state-warn,#c58a12) 30%,transparent);background:color-mix(in srgb,var(--dsw-alias-state-warn,#c58a12) 7%,transparent)}
.dshatlas-lead{margin:0;font-size:12.5px;line-height:1.7;color:var(--dsw-alias-label-primary,#1b1e26);overflow-wrap:anywhere}
.dshatlas-muted{margin:6px 0 0;font-size:11px;color:var(--dsw-alias-label-secondary,#6b7280);line-height:1.6}
.dshatlas-note{margin:8px 0 0;font-size:11px;color:var(--dsw-alias-label-secondary,#6b7280);line-height:1.6;padding-left:9px;border-left:2px solid var(--dsw-alias-border-l2,#d9dde7)}
.dshatlas-evidence{margin-top:10px;display:flex;flex-direction:column;gap:9px}
.dshatlas-evidence-block{min-width:0}
.dshatlas-evidence-label{font-size:10px;font-weight:600;color:var(--dsw-alias-label-secondary,#6b7280);margin-bottom:4px;letter-spacing:.01em}
.dshatlas-evidence blockquote{margin:0;padding:8px 10px;border-left:2px solid var(--dsw-alias-border-l2,#d9dde7);border-radius:0 7px 7px 0;background:var(--dsw-alias-bg-layer-1,#f7f8fb);font-size:11.5px;line-height:1.65;color:var(--dsw-alias-label-primary,#1b1e26);overflow-wrap:anywhere;max-height:130px;overflow-y:auto;scrollbar-width:thin}
.dshatlas-evidence pre{margin:0;padding:9px 10px;border:1px solid var(--dsw-alias-border-l1,#e6e8ef);border-radius:8px;background:var(--dsw-alias-bg-layer-1,#f7f8fb);color:var(--dsw-alias-label-primary,#1b1e26);font-family:ui-monospace,SFMono-Regular,Consolas,"Liberation Mono",monospace;font-size:10.5px;line-height:1.55;white-space:pre-wrap;overflow-wrap:anywhere;max-height:190px;overflow-y:auto;scrollbar-width:thin}
.dshatlas-timeline{display:flex;flex-direction:column;gap:0}
.dshatlas-timeline-item{display:flex;align-items:center;gap:7px;min-height:25px;font-size:11px}
.dshatlas-timeline-dot{width:7px;height:7px;border-radius:50%;background:var(--dsw-alias-label-secondary,#6b7280);flex:0 0 auto;opacity:.65}
.dshatlas-timeline-dot-create{background:var(--dsw-alias-state-success,#16a05a);opacity:1}
.dshatlas-timeline-dot-update{background:var(--dsw-alias-state-warn,#c58a12);opacity:1}
.dshatlas-timeline-dot-present{background:var(--dsw-alias-brand-primary,#4d6bfe);opacity:1}
.dshatlas-timeline-main{display:flex;align-items:center;gap:6px;min-width:0;flex:1 1 auto;overflow:hidden}
.dshatlas-timeline-main strong{font-weight:600;flex:0 0 auto}
.dshatlas-timeline-tool{font-family:ui-monospace,SFMono-Regular,Consolas,monospace;font-size:10px;color:var(--dsw-alias-label-secondary,#6b7280);overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.dshatlas-timeline-turn{font-size:10px;color:var(--dsw-alias-label-secondary,#6b7280);white-space:nowrap}
.dshatlas-timeline-time{margin-left:auto;font-size:10px;color:var(--dsw-alias-label-secondary,#6b7280);font-variant-numeric:tabular-nums;flex:0 0 auto}
.dshatlas-method{display:flex;align-items:flex-start;gap:7px;padding:4px 2px 8px;color:var(--dsw-alias-label-secondary,#6b7280)}
.dshatlas-method svg{margin-top:2px;flex:0 0 auto;opacity:.8}
.dshatlas-method p{margin:0;font-size:10.5px;line-height:1.7}
.dshatlas-workspace-pane{width:232px;flex:0 0 232px;display:flex;flex-direction:column;border-right:1px solid var(--dsw-alias-border-l1,#e6e8ef);background:var(--dsw-alias-bg-layer-1,#f7f8fb)}
.dshatlas-workspace-session-pane{width:350px;flex:0 0 350px;display:flex;flex-direction:column;border-right:1px solid var(--dsw-alias-border-l1,#e6e8ef);background:var(--dsw-alias-bg-base,#fff)}
.dshatlas-workspace-pane .dshatlas-pane-head,.dshatlas-workspace-session-pane .dshatlas-pane-head{padding:14px 12px 10px}
.dshatlas-workspace-scroll{padding:6px 8px 16px}
.dshatlas-workspace-row{display:block;width:100%;padding:9px 9px 10px;border:1px solid transparent;border-radius:10px;background:transparent;color:inherit;text-align:left;font:inherit;cursor:pointer;margin-bottom:3px}
.dshatlas-workspace-row:hover{background:var(--dsw-alias-bg-layer-2,rgba(127,127,127,.1))}
.dshatlas-workspace-row.is-selected{background:var(--dsw-alias-bg-base,#fff);border-color:var(--dsw-alias-border-l2,#d9dde7);box-shadow:0 1px 3px rgba(0,0,0,.06)}
.dshatlas-workspace-row-head{display:flex;align-items:center;gap:6px;min-width:0}
.dshatlas-workspace-icon{display:inline-flex;color:var(--dsw-alias-label-secondary,#6b7280);flex:0 0 auto}
.dshatlas-workspace-name{font-size:12.5px;font-weight:600;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;min-width:0;flex:1 1 auto}
.dshatlas-workspace-path{font-size:10.5px;color:var(--dsw-alias-label-secondary,#6b7280);overflow:hidden;text-overflow:ellipsis;white-space:nowrap;margin-top:3px}
.dshatlas-workspace-stats{display:flex;align-items:center;gap:5px;flex-wrap:wrap;margin-top:6px;font-size:10px;color:var(--dsw-alias-label-secondary,#6b7280)}
.dshatlas-workspace-stats > span{background:var(--dsw-alias-bg-layer-2,rgba(127,127,127,.1));border-radius:5px;padding:1px 5px;white-space:nowrap}
.dshatlas-workspace-stats .dshatlas-stat-strong{color:var(--dsw-alias-label-primary,#1b1e26);font-weight:600}
.dshatlas-workspace-stats .dshatlas-stat-new{color:var(--dsw-alias-state-success,#16a05a)}
.dshatlas-workspace-substats{margin-top:4px;font-size:10px;color:var(--dsw-alias-label-secondary,#6b7280)}
.dshatlas-session-groups{padding:3px 2px 10px}
.dshatlas-session-group{margin-bottom:9px}
.dshatlas-session-head{display:flex;align-items:center;gap:5px;width:100%;padding:5px 4px;border:0;border-radius:7px;background:transparent;color:inherit;font:inherit;text-align:left;cursor:pointer;min-width:0}
.dshatlas-session-head:hover{background:var(--dsw-alias-bg-layer-2,rgba(127,127,127,.1))}
.dshatlas-session-chevron{display:inline-flex;color:var(--dsw-alias-label-secondary,#6b7280);transition:transform .12s ease;flex:0 0 auto}
.dshatlas-session-chevron.is-open{transform:rotate(90deg)}
.dshatlas-session-title{font-size:11.5px;font-weight:600;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;min-width:0;flex:1 1 auto}
.dshatlas-session-count{font-size:10px;color:var(--dsw-alias-label-secondary,#6b7280);white-space:nowrap;flex:0 0 auto}
.dshatlas-session-meta{padding:0 4px 4px 23px;font-size:10px;color:var(--dsw-alias-label-secondary,#6b7280);overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.dshatlas-session-files{padding-left:6px}
.dshatlas-toast{position:absolute;left:50%;bottom:16px;transform:translateX(-50%);z-index:5;max-width:min(560px,calc(100% - 32px));padding:8px 13px;border-radius:9px;border:1px solid var(--dsw-alias-border-l2,#d9dde7);background:var(--dsw-alias-bg-base,#fff);color:var(--dsw-alias-label-primary,#1b1e26);box-shadow:0 8px 28px rgba(0,0,0,.18);font-size:12px;line-height:1.5;text-align:center;animation:dshatlas-in .15s ease}
.dshatlas-toast.is-error{border-color:color-mix(in srgb,var(--dsw-alias-state-error,#d84a4a) 50%,transparent);color:var(--dsw-alias-state-error,#d84a4a)}
@keyframes dshatlas-spin{to{transform:rotate(360deg)}}
@keyframes dshatlas-fade{from{opacity:0}to{opacity:1}}
@keyframes dshatlas-in{from{opacity:0;transform:translateY(5px) scale(.995)}to{opacity:1;transform:translateY(0) scale(1)}}
@media (max-width:1050px){
  .dshatlas-file-pane{min-width:290px}
  .dshatlas-workspace-pane{width:200px;flex-basis:200px}
  .dshatlas-workspace-session-pane{width:300px;flex-basis:300px}
  .dshatlas-facts{grid-template-columns:repeat(2,minmax(0,1fr))}
}
@media (max-width:820px){
  .dshatlas-backdrop{padding:10px}
  .dshatlas-modal{width:calc(100vw - 20px);height:calc(100vh - 20px);border-radius:12px}
  .dshatlas-header{gap:8px;padding:11px 12px}
  .dshatlas-subtitle{display:none}
  .dshatlas-tabs{margin-left:0}
  .dshatlas-conversation{flex-direction:column}
  .dshatlas-file-pane{width:auto;max-width:none;min-width:0;flex:0 0 44%;border-right:0;border-bottom:1px solid var(--dsw-alias-border-l1,#e6e8ef)}
  .dshatlas-detail-pane{flex:1 1 56%;padding:15px 15px 22px}
  .dshatlas-workspace-left{width:auto}
}
@media (max-width:640px){
  .dshatlas-workspace{flex-direction:column;overflow-y:auto}
  .dshatlas-workspace-pane{width:auto;flex:0 0 auto;max-height:28%;border-right:0;border-bottom:1px solid var(--dsw-alias-border-l1,#e6e8ef)}
  .dshatlas-workspace-session-pane{width:auto;flex:0 0 auto;max-height:38%;border-right:0;border-bottom:1px solid var(--dsw-alias-border-l1,#e6e8ef)}
  .dshatlas-workspace .dshatlas-detail-pane{flex:1 1 auto;min-height:240px}
  .dshatlas-tab{padding:0 9px}
  .dshatlas-brand-icon{display:none}
}
@media (prefers-reduced-motion:reduce){
  .dshatlas-backdrop,.dshatlas-modal,.dshatlas-toast{animation:none}
  .dshatlas-spinner{animation-duration:2.4s}
  .dshatlas-session-chevron{transition:none}
}
`

    function AtlasModal(props) {
      const sessionId = props.sessionId
      const [view, setView] = React.useState('conversation')
      const [session, setSession] = React.useState(null)
      const [sessionLoading, setSessionLoading] = React.useState(true)
      const [sessionError, setSessionError] = React.useState('')
      const [selectedPath, setSelectedPath] = React.useState('')
      const [query, setQuery] = React.useState('')
      const [category, setCategory] = React.useState('all')
      const [sort, setSort] = React.useState('recent')
      const [limit, setLimit] = React.useState(200)
      const [overview, setOverview] = React.useState(null)
      const [overviewLoading, setOverviewLoading] = React.useState(false)
      const [overviewError, setOverviewError] = React.useState('')
      const [workspaceId, setWorkspaceId] = React.useState('')
      const [workspaceDetail, setWorkspaceDetail] = React.useState(null)
      const [workspaceLoading, setWorkspaceLoading] = React.useState(false)
      const [workspaceError, setWorkspaceError] = React.useState('')
      const [artifactQuery, setArtifactQuery] = React.useState('')
      const [openingPath, setOpeningPath] = React.useState('')
      const [toast, setToast] = React.useState(null)
      const modalRef = React.useRef(null)
      const wsRequestRef = React.useRef(0)
      const sessionRequestRef = React.useRef(0)
      const toastTimerRef = React.useRef(null)

      const notify = React.useCallback((text, isError) => {
        setToast({ text, isError: Boolean(isError) })
        if (toastTimerRef.current) clearTimeout(toastTimerRef.current)
        toastTimerRef.current = setTimeout(() => setToast(null), 3600)
      }, [])

      React.useEffect(() => {
        return () => { if (toastTimerRef.current) clearTimeout(toastTimerRef.current) }
      }, [])

      const applySession = React.useCallback((next) => {
        setSession(next)
        setSelectedPath((previous) => {
          const list = (next && next.artifacts) || []
          return list.some((artifact) => artifact.path === previous) ? previous : (list[0] ? list[0].path : '')
        })
      }, [])

      const loadSession = React.useCallback(async (fresh) => {
        const requestId = ++sessionRequestRef.current
        setSessionLoading(true)
        setSessionError('')
        try {
          const next = await fetchSession(sessionId, fresh, false)
          if (requestId !== sessionRequestRef.current) return
          applySession(next)
        } catch (error) {
          if (requestId !== sessionRequestRef.current) return
          if (!session) setSessionError(friendlyError(error, '读取对话产物失败'))
          else notify(friendlyError(error, '刷新失败'), true)
        } finally {
          if (requestId === sessionRequestRef.current) setSessionLoading(false)
        }
      }, [sessionId, applySession, notify, session])

      React.useEffect(() => {
        setSession(null)
        setSessionError('')
        setSelectedPath('')
        loadSession(true)
        return () => { sessionRequestRef.current += 1 }
        // eslint-disable-next-line react-hooks/exhaustive-deps
      }, [sessionId])

      const loadWorkspaceDetail = React.useCallback(async (id, fresh) => {
        const requestId = ++wsRequestRef.current
        setWorkspaceLoading(true)
        setWorkspaceError('')
        try {
          const params = new URLSearchParams({ id })
          if (fresh) params.set('fresh', '1')
          const data = await fetchJson(`${API}/workspace?${params.toString()}`, {}, 25000)
          if (requestId !== wsRequestRef.current) return
          setWorkspaceDetail(data.workspace)
        } catch (error) {
          if (requestId !== wsRequestRef.current) return
          setWorkspaceDetail(null)
          setWorkspaceError(friendlyError(error, '读取工作区产物失败'))
        } finally {
          if (requestId === wsRequestRef.current) setWorkspaceLoading(false)
        }
      }, [])

      const loadOverview = React.useCallback(async (fresh) => {
        setOverviewLoading(true)
        setOverviewError('')
        try {
          const params = new URLSearchParams({ currentSessionId: sessionId })
          if (fresh) params.set('fresh', '1')
          const data = await fetchJson(`${API}/workspaces?${params.toString()}`, {}, 35000)
          setOverview(data)
          const list = Array.isArray(data.workspaces) ? data.workspaces : []
          const chosen = list.find((workspace) => workspace.id === workspaceId)
            || list.find((workspace) => workspace.containsSession)
            || list.find((workspace) => workspace.fileCount > 0)
            || list[0]
          if (!chosen) {
            wsRequestRef.current += 1
            setWorkspaceId('')
            setWorkspaceDetail(null)
            setWorkspaceLoading(false)
          } else {
            setWorkspaceId(chosen.id)
            loadWorkspaceDetail(chosen.id, fresh)
          }
        } catch (error) {
          setOverviewError(friendlyError(error, '读取工作区列表失败'))
        } finally {
          setOverviewLoading(false)
        }
      }, [sessionId, workspaceId, loadWorkspaceDetail])

      const selectWorkspace = React.useCallback((id, fresh) => {
        setWorkspaceId(id)
        setArtifactQuery('')
        setWorkspaceDetail(null)
        loadWorkspaceDetail(id, Boolean(fresh))
      }, [loadWorkspaceDetail])

      const selectedArtifact = React.useMemo(() => {
        if (!selectedPath) return null
        if (view === 'conversation') {
          const list = (session && session.artifacts) || []
          return list.find((artifact) => artifact.path === selectedPath) || null
        }
        const sessions = (workspaceDetail && workspaceDetail.sessions) || []
        for (const item of sessions) {
          const found = (item.artifacts || []).find((artifact) => artifact.path === selectedPath)
          if (found) return found
        }
        return null
      }, [view, selectedPath, session, workspaceDetail])

      // Keep a valid selection when switching views / workspaces.
      React.useEffect(() => {
        if (view === 'workspace' && workspaceDetail) {
          const all = (workspaceDetail.sessions || []).flatMap((item) => item.artifacts || [])
          if (!all.some((artifact) => artifact.path === selectedPath)) {
            setSelectedPath(all[0] ? all[0].path : '')
          }
        }
      }, [view, workspaceDetail, selectedPath])

      React.useEffect(() => {
        if (view === 'conversation' && session) {
          const list = session.artifacts || []
          if (!list.some((artifact) => artifact.path === selectedPath)) {
            setSelectedPath(list[0] ? list[0].path : '')
          }
        }
      }, [view, session, selectedPath])

      const closeModal = React.useCallback(() => {
        props.onClose()
      }, [props])

      React.useEffect(() => {
        const handleKey = (event) => {
          if (event.key === 'Escape') {
            event.preventDefault()
            event.stopPropagation()
            closeModal()
            return
          }
          if (event.key !== 'Tab' || !modalRef.current) return
          const focusable = modalRef.current.querySelectorAll(
            'button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), a[href], [tabindex]:not([tabindex="-1"])',
          )
          if (!focusable.length) return
          const first = focusable[0]
          const last = focusable[focusable.length - 1]
          if (event.shiftKey && (document.activeElement === first || !modalRef.current.contains(document.activeElement))) {
            event.preventDefault()
            last.focus()
          } else if (!event.shiftKey && document.activeElement === last) {
            event.preventDefault()
            first.focus()
          }
        }
        window.addEventListener('keydown', handleKey, true)
        const previousOverflow = document.body.style.overflow
        document.body.style.overflow = 'hidden'
        const previousFocus = document.activeElement
        if (modalRef.current) modalRef.current.focus()
        return () => {
          window.removeEventListener('keydown', handleKey, true)
          document.body.style.overflow = previousOverflow
          if (previousFocus && typeof previousFocus.focus === 'function') {
            try { previousFocus.focus() } catch { /* ignore */ }
          }
        }
      }, [closeModal])

      const refreshCurrent = React.useCallback(async () => {
        if (view === 'conversation') {
          await loadSession(true)
          notify('已刷新本次对话的产物索引')
        } else {
          await loadOverview(true)
          notify('已刷新工作区汇总')
        }
      }, [view, loadSession, loadOverview, notify])

      const switchView = React.useCallback((next) => {
        setView(next)
        if (next === 'workspace' && !overview && !overviewLoading) loadOverview(false)
      }, [overview, overviewLoading, loadOverview])

      const openArtifact = React.useCallback(async (artifact, action) => {
        if (openingPath) return
        setOpeningPath(artifact.path)
        try {
          await fetchJson(`${API}/open`, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ sessionId: artifact.sessionId || sessionId, path: artifact.path, action: action || 'open' }),
          }, 30000)
          notify(action === 'reveal' ? `已请求在文件管理器中显示：${artifact.name}` : `已请求系统打开：${artifact.name}`)
        } catch (error) {
          notify(friendlyError(error, '打开文件失败'), true)
        } finally {
          setOpeningPath('')
        }
      }, [openingPath, sessionId, notify])

      const copyPath = React.useCallback(async (text) => {
        try {
          await writeClipboard(text)
          notify('已复制文件路径')
        } catch (error) {
          notify(friendlyError(error, '复制失败'), true)
        }
      }, [notify])

      const checkSessionUpdated = React.useMemo(() => Boolean(sessionLoading || overviewLoading || workspaceLoading), [sessionLoading, overviewLoading, workspaceLoading])

      let body
      if (view === 'conversation') {
        if (!session && sessionLoading) {
          body = h('div', { className: 'dshatlas-state' }, h(Spinner, { label: '正在读取会话日志' }), h('p', null, '正在读取会话日志并整理产物…'))
        } else if (!session && sessionError) {
          body = h(ErrorState, { message: sessionError, onRetry: () => loadSession(true) })
        } else if (session) {
          body = h(ConversationView, {
            session,
            selected: selectedArtifact,
            selectedPath,
            query,
            category,
            sort,
            limit,
            loading: sessionLoading,
            openingPath,
            onQueryChange: (value) => { setQuery(value); setLimit(200) },
            onCategoryChange: (value) => { setCategory(value); setLimit(200) },
            onSortChange: setSort,
            onLimitChange: setLimit,
            onSelect: (artifact) => setSelectedPath(artifact.path),
            onOpen: (artifact) => openArtifact(artifact, 'open'),
            onReveal: (artifact) => openArtifact(artifact, 'reveal'),
            onCopy: copyPath,
          })
        } else {
          body = h('div', { className: 'dshatlas-state' }, h(Spinner, { label: '加载中' }), h('p', null, '加载中…'))
        }
      } else {
        const sessionCwd = session ? session.cwd : ''
        body = h(WorkspaceView, {
          sessionId,
          sessionCwd,
          overview,
          overviewLoading,
          overviewError,
          workspaceId,
          workspaceDetail,
          workspaceLoading,
          workspaceError,
          selectedPath,
          selectedArtifact,
          artifactQuery,
          openingPath,
          onLoadOverview: loadOverview,
          onSelectWorkspace: selectWorkspace,
          onSelectArtifact: (artifact) => setSelectedPath(artifact.path),
          onArtifactQueryChange: setArtifactQuery,
          onOpen: (artifact) => openArtifact(artifact, 'open'),
          onReveal: (artifact) => openArtifact(artifact, 'reveal'),
          onCopy: copyPath,
        })
      }

      const modal = h('div', {
        className: 'dshatlas-backdrop',
        onMouseDown: (event) => { if (event.target === event.currentTarget) closeModal() },
      },
        h('div', {
          className: 'dshatlas-modal',
          id: 'dshatlas-dialog',
          role: 'dialog',
          'aria-modal': 'true',
          'aria-label': '对话产物',
          tabIndex: -1,
          ref: modalRef,
        },
          h('style', { dangerouslySetInnerHTML: { __html: STYLE_TEXT } }),
          h('div', { className: 'dshatlas-header' },
            h('div', { className: 'dshatlas-brand' },
              h('div', { className: 'dshatlas-brand-icon' }, h(Icon, { name: 'atlas', size: 19 })),
              h('div', null,
                h('div', { className: 'dshatlas-title' }, '对话产物'),
                h('div', { className: 'dshatlas-subtitle' }, '每个文件是什么、做什么用、为什么被创建'),
              ),
            ),
            h('div', { className: 'dshatlas-tabs', role: 'tablist', 'aria-label': '产物视图' },
              h('button', {
                type: 'button', role: 'tab', 'aria-selected': view === 'conversation',
                className: `dshatlas-tab${view === 'conversation' ? ' is-active' : ''}`,
                onClick: () => switchView('conversation'),
              }, h(Icon, { name: 'chat', size: 14 }), h('span', null, '按对话')),
              h('button', {
                type: 'button', role: 'tab', 'aria-selected': view === 'workspace',
                className: `dshatlas-tab${view === 'workspace' ? ' is-active' : ''}`,
                onClick: () => switchView('workspace'),
              }, h(Icon, { name: 'workspace', size: 14 }), h('span', null, '按工作区')),
            ),
            h('div', { className: 'dshatlas-header-actions' },
              h('button', {
                type: 'button',
                className: 'dshatlas-icon-btn',
                title: '刷新当前视图',
                'aria-label': '刷新当前视图',
                onClick: refreshCurrent,
              }, checkSessionUpdated ? h(Spinner, { small: true, label: '刷新中' }) : h(Icon, { name: 'refresh', size: 16 })),
              h('button', {
                type: 'button',
                className: 'dshatlas-icon-btn',
                title: '关闭（Esc）',
                'aria-label': '关闭对话产物',
                onClick: closeModal,
              }, h(Icon, { name: 'close', size: 17 })),
            ),
          ),
          h('div', { className: 'dshatlas-body' }, body),
          toast
            ? h('div', { className: `dshatlas-toast${toast.isError ? ' is-error' : ''}`, role: 'status' }, toast.text)
            : null,
        ),
      )

      if (typeof document === 'undefined' || !document.body) return null
      return createPortal(modal, document.body)
    }

    // ------------------------------------------------------------------ header entry

    function ArtifactAtlasEntry(props) {
      const sessionId = props && props.sessionId
      const [open, setOpen] = React.useState(false)
      const [count, setCount] = React.useState(null)
      const [hover, setHover] = React.useState(false)

      React.useEffect(() => {
        let alive = true
        if (!sessionId) {
          setCount(null)
          return () => { alive = false }
        }
        fetchSessionCount(sessionId, false)
          .then((value) => { if (alive) setCount(value) })
          .catch(() => { if (alive) setCount(null) })
        return () => { alive = false }
      }, [sessionId])

      const close = React.useCallback(() => {
        setOpen(false)
        if (sessionId) {
          countCache.delete(sessionId)
          fetchSessionCount(sessionId, true)
            .then((value) => setCount(value))
            .catch(() => { /* keep the last known badge */ })
        }
      }, [sessionId])

      const triggerStyle = {
        display: 'inline-flex',
        alignItems: 'center',
        gap: '6px',
        height: '30px',
        padding: '0 9px',
        borderRadius: '8px',
        border: `1px solid ${hover ? 'var(--dsw-alias-border-l2, #c9cedb)' : 'var(--dsw-alias-border-l1, #e0e3eb)'}`,
        background: hover ? 'var(--dsw-alias-bg-layer-2, rgba(127,127,127,.1))' : 'transparent',
        color: 'var(--dsw-alias-label-secondary, #5b6474)',
        cursor: 'pointer',
        fontFamily: 'inherit',
        fontSize: '12px',
        lineHeight: 1,
        whiteSpace: 'nowrap',
        transition: 'background .15s ease, border-color .15s ease, color .15s ease',
        verticalAlign: 'middle',
      }

      return h(React.Fragment, null,
        h('button', {
          type: 'button',
          id: 'dshatlas-entry',
          'aria-label': '打开对话产物',
          'aria-haspopup': 'dialog',
          'aria-expanded': open,
          title: count === null
            ? '查看本次对话的产物与说明'
            : `查看本次对话的 ${count} 个产物：是什么、用途、为什么创建`,
          style: triggerStyle,
          onMouseEnter: () => setHover(true),
          onMouseLeave: () => setHover(false),
          onClick: () => setOpen(true),
        },
          h(Icon, { name: 'atlas', size: 15 }),
          h('span', null, '产物'),
          count !== null && count > 0
            ? h('span', {
                style: {
                  display: 'inline-flex',
                  alignItems: 'center',
                  justifyContent: 'center',
                  minWidth: '16px',
                  height: '16px',
                  padding: '0 4px',
                  borderRadius: '8px',
                  background: 'var(--dsw-alias-brand-primary, #4d6bfe)',
                  color: '#fff',
                  fontSize: '10px',
                  fontWeight: 600,
                  lineHeight: 1,
                },
              }, count > 99 ? '99+' : String(count))
            : null,
        ),
        open && sessionId ? h(AtlasModal, { sessionId, onClose: close }) : null,
      )
    }

    return {
      inject: ['slots'],
      apply(ctx) {
        if (mounted) return
        ctx.slots.inject(SLOT, () => ctx.slots.register({
          name: SLOT,
          id: ENTRY_ID,
          order: 40,
          label: '产物',
        }, ArtifactAtlasEntry))
        mounted = true
      },
    }
  },
})
