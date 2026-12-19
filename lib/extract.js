/**
 * Conversation → artifact index.
 *
 * The DSH session log is append-only and already records:
 *   - user/message / assistant/message : the conversation context
 *   - tool/call + tool/result          : every write/edit/apply_patch/str_replace_editor,
 *                                        including the tool's absolute path and content diffs
 *   - deliverables/presented           : files the agent explicitly declared as deliverables
 *
 * Nothing here mutates the log or asks a model to invent explanations. We derive a
 * deterministic, evidence-backed index from those records; every explanation says which
 * evidence it came from and how confident it is.
 */
import path from 'node:path'

const TOUCH_TOOLS = new Set(['write', 'edit', 'apply_patch', 'str_replace_editor'])
const USER_SOURCE_SKIP = new Set(['runtime-context', 'skill-catalog', 'time-context', 'system'])
const CONFIG_EXT = new Set(['json', 'jsonc', 'jsonl', 'yaml', 'yml', 'toml', 'ini', 'cfg', 'conf', 'env', 'properties'])
const CODE_EXT = new Set([
  'js', 'mjs', 'cjs', 'jsx', 'ts', 'tsx', 'py', 'rb', 'go', 'rs', 'java', 'kt', 'c', 'h', 'cc', 'cpp',
  'hpp', 'cs', 'php', 'sh', 'bash', 'zsh', 'ps1', 'bat', 'cmd', 'sql', 'html', 'htm', 'css', 'scss',
  'less', 'vue', 'svelte', 'dart', 'swift', 'lua', 'r', 'pl',
])
const DOC_EXT = new Set(['md', 'markdown', 'mdx', 'txt', 'rst', 'adoc', 'doc', 'docx', 'rtf', 'odt', 'pdf', 'tex'])
const IMAGE_EXT = new Set(['png', 'jpg', 'jpeg', 'gif', 'webp', 'svg', 'bmp', 'ico', 'tif', 'tiff', 'avif', 'psd'])
const DATA_EXT = new Set(['xls', 'xlsx', 'csv', 'tsv', 'ods', 'parquet', 'db', 'sqlite'])
const MEDIA_EXT = new Set(['mp3', 'wav', 'ogg', 'm4a', 'flac', 'aac', 'mp4', 'mov', 'webm', 'mkv', 'avi'])
const ARCHIVE_EXT = new Set(['zip', 'tar', 'gz', 'tgz', '7z', 'rar', 'bz2', 'xz'])
const PRESENT_EXT = new Set(['ppt', 'pptx', 'key', 'odp'])
const FONT_EXT = new Set(['ttf', 'otf', 'woff', 'woff2', 'eot'])

const OP_LABELS = {
  create: '创建',
  update: '修改',
  delete: '删除',
  present: '展示',
}

function toMs(value) {
  if (typeof value === 'number' && Number.isFinite(value)) return value
  if (typeof value === 'string' && value) {
    const parsed = Date.parse(value)
    if (Number.isFinite(parsed)) return parsed
  }
  return 0
}

function normalizeNewlines(value) {
  return String(value ?? '').replace(/\r\n?/g, '\n')
}

function compact(value, max) {
  const text = normalizeNewlines(value).replace(/\s+/g, ' ').trim()
  if (!text) return ''
  return text.length > max ? `${text.slice(0, max - 1)}…` : text
}

function clipFromStart(value, max) {
  const text = normalizeNewlines(value).trim()
  if (!text) return ''
  if (text.length <= max) return text
  return `${text.slice(0, max)}\n…（内容已截断，共 ${text.length} 个字符）`
}

function textOfContent(content) {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  return content
    .map((block) => {
      if (!block || typeof block !== 'object') return ''
      if (block.type === 'text' && typeof block.text === 'string') return block.text
      if (block.type === 'input_text' && typeof block.text === 'string') return block.text
      return ''
    })
    .filter(Boolean)
    .join('\n')
}

function isAbs(p) {
  return typeof p === 'string' && (path.isAbsolute(p) || /^[a-zA-Z]:[\\/]/.test(p) || /^\\\\/.test(p))
}

function resolvePath(p, cwd) {
  if (!p || typeof p !== 'string') return ''
  const trimmed = p.trim()
  if (!trimmed || trimmed === '/dev/null') return ''
  if (isAbs(trimmed)) return path.normalize(trimmed)
  if (cwd) return path.resolve(cwd, trimmed)
  return path.normalize(trimmed)
}

function pathKey(p) {
  const normalized = path.normalize(p)
  return process.platform === 'win32' ? normalized.toLowerCase() : normalized
}

function relativeTo(base, p) {
  if (!base || !p) return ''
  const rel = path.relative(base, p)
  if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) return ''
  return rel
}

function extOf(name) {
  return path.extname(name).toLowerCase().replace(/^\./, '')
}

function classify(name) {
  const ext = extOf(name)
  let category = 'other'
  let kindLabel = ext ? `${ext.toUpperCase()} 文件` : '无扩展名文件'
  if (IMAGE_EXT.has(ext)) { category = 'image'; kindLabel = `${ext === 'svg' ? 'SVG' : ext.toUpperCase()} 图片` }
  else if (ext === 'md' || ext === 'markdown' || ext === 'mdx') { category = 'document'; kindLabel = 'Markdown 文档' }
  else if (ext === 'txt') { category = 'document'; kindLabel = '纯文本' }
  else if (ext === 'pdf') { category = 'document'; kindLabel = 'PDF 文档' }
  else if (ext === 'doc' || ext === 'docx' || ext === 'rtf' || ext === 'odt') { category = 'document'; kindLabel = `${ext.toUpperCase()} 文档` }
  else if (PRESENT_EXT.has(ext)) { category = 'document'; kindLabel = `${ext.toUpperCase()} 演示文稿` }
  else if (DOC_EXT.has(ext)) { category = 'document'; kindLabel = `${ext.toUpperCase()} 文档` }
  else if (DATA_EXT.has(ext)) { category = 'data'; kindLabel = ext === 'xls' || ext === 'xlsx' || ext === 'ods' ? `${ext.toUpperCase()} 表格` : ext === 'csv' || ext === 'tsv' ? `${ext.toUpperCase()} 数据表` : `${ext.toUpperCase()} 数据` }
  else if (CONFIG_EXT.has(ext) || ext === 'xml') { category = 'data'; kindLabel = ext === 'json' ? 'JSON 数据' : ext === 'jsonl' ? 'JSON Lines 数据' : `${ext.toUpperCase()} 配置/数据` }
  else if (ext === 'html' || ext === 'htm') { category = 'code'; kindLabel = 'HTML 页面' }
  else if (ext === 'css' || ext === 'scss' || ext === 'less') { category = 'code'; kindLabel = `${ext.toUpperCase()} 样式表` }
  else if (CODE_EXT.has(ext)) { category = 'code'; kindLabel = `${ext.toUpperCase()} 代码` }
  else if (MEDIA_EXT.has(ext)) { category = 'media'; kindLabel = `${ext.toUpperCase()} 媒体` }
  else if (ARCHIVE_EXT.has(ext)) { category = 'other'; kindLabel = `${ext.toUpperCase()} 压缩包` }
  else if (FONT_EXT.has(ext)) { category = 'other'; kindLabel = `${ext.toUpperCase()} 字体` }
  return { ext, category, kindLabel, kindTone: category }
}

function titleCaseTool(tool) {
  const labels = {
    write: 'write（写入文件）',
    edit: 'edit（修改文件）',
    apply_patch: 'apply_patch（应用补丁）',
    str_replace_editor: 'str_replace_editor（编辑文件）',
    present: 'present（展示交付物）',
  }
  return labels[tool] || tool
}

/**
 * A conservative, content-aware role heuristic. It is intentionally marked as an inference in
 * the UI, while explicit present descriptions and assistant statements take precedence.
 */
function inferRole(name, content, kind) {
  const lower = name.toLowerCase()
  const head = normalizeNewlines(content).slice(0, 12000)
  if (lower === 'package.json') return 'npm 包清单：声明包名、依赖、导出入口以及 DSH 插件元数据'
  if (lower === 'cordis.patch.yml' || lower === 'cordis.patch.yaml') return 'DSH 插件装配补丁：把插件的服务与界面入口插入当前 profile 的插件图'
  if (lower === 'readme.md' || lower === 'readme' || lower === 'readme.txt') return '项目说明与使用文档'
  if (lower === '.gitignore') return 'Git 忽略规则，指定不纳入版本控制的文件'
  if (lower === 'tsconfig.json') return 'TypeScript 编译配置'
  if (lower === 'icon.svg' || (kind.category === 'image' && kind.ext === 'svg')) return 'SVG 矢量图标/图形，用于界面或文档展示'
  if (lower === 'index.html') return 'HTML 页面入口'
  if (/\.d\.ts$/.test(lower)) return 'TypeScript 类型声明，为 JavaScript/TypeScript 代码提供类型信息'
  if (/\.(test|spec)\.[^.]+$/.test(lower)) return '自动化测试脚本，用来验证代码行为'
  if (lower.startsWith('locale/') && kind.ext === 'json') return '界面/插件元数据的本地化文案'
  if (lower === 'client.js' || lower === 'client.mjs') {
    if (head.includes('__ModuleLoader__')) return 'DSH 浏览器端插件入口：注册界面入口与视图'
    return '客户端/浏览器端脚本'
  }
  if (head.includes('__ModuleLoader__') || head.includes('window.__ModuleLoader__')) return 'DSH 浏览器端插件入口：注册界面入口与视图'
  if (/(^|\n)\s*export\s+(async\s+)?function\s+apply\s*\(/.test(head) || /(^|\n)\s*export\s+(const|let)\s+apply\s*=/.test(head)) {
    return 'DSH Host 端插件入口：注册服务、工具或 HTTP 路由'
  }
  if (head.includes("require('react')") || head.includes('require("react")') || head.includes("from 'react'") || head.includes('from "react"')) return 'React 界面组件/脚本'
  if (lower === 'index.js' || lower === 'main.js' || lower === 'server.js' || lower === 'app.js') return '程序入口脚本'
  if (/(^|\n)\s*(import|from)\s+/.test(head) && kind.category === 'code') return `${kind.kindLabel}，包含可复用的程序逻辑`
  if (lower.startsWith('src/') && kind.category === 'code') return `${kind.kindLabel}，是项目源代码的一部分`
  switch (kind.category) {
    case 'image': return '图片文件，可用于界面展示、设计稿或文档配图'
    case 'document':
      if (kind.ext === 'md' || kind.ext === 'markdown') return 'Markdown 文档：记录说明、方案或分析'
      if (kind.ext === 'pdf') return 'PDF 文档'
      if (kind.ext === 'doc' || kind.ext === 'docx') return 'Word 文档'
      if (PRESENT_EXT.has(kind.ext)) return `${kind.kindLabel}，用于演示或汇报`
      return `${kind.kindLabel}，用于记录文字内容`
    case 'code':
      if (kind.ext === 'html' || kind.ext === 'htm') return 'HTML 页面，描述网页的结构与内容'
      if (kind.ext === 'css' || kind.ext === 'scss' || kind.ext === 'less') return '样式表，定义界面的视觉样式'
      if (kind.ext === 'py') return 'Python 脚本'
      if (kind.ext === 'sh' || kind.ext === 'ps1' || kind.ext === 'bat' || kind.ext === 'cmd') return '命令行脚本，用于自动化执行操作'
      if (kind.ext === 'sql') return 'SQL 脚本，用于查询或变更数据库'
      return `${kind.kindLabel}，实现程序逻辑`
    case 'data':
      if (kind.ext === 'jsonl') return 'JSON Lines 数据文件，每行一条独立记录'
      if (kind.ext === 'csv' || kind.ext === 'tsv') return '表格数据文件'
      if (CONFIG_EXT.has(kind.ext)) return `${kind.kindLabel}，保存配置或结构化数据`
      return '结构化数据文件'
    case 'media': return `${kind.kindLabel}，用于播放或展示`
    case 'other':
      if (ARCHIVE_EXT.has(kind.ext)) return '压缩归档文件'
      if (FONT_EXT.has(kind.ext)) return '字体文件'
      return '文件'
    default: return '文件'
  }
}

const NAME_HINT_RULES = [
  { hint: '项目或使用说明', zh: /说明|文档/, en: ['readme', 'guide', 'manual', 'handbook', 'doc', 'docs'] },
  { hint: '测试与验证', zh: /测试|验证|校验|检查/, en: ['test', 'tests', 'spec', 'check', 'verify', 'audit', 'validate'] },
  { hint: '构建与打包', zh: /构建|打包|编译/, en: ['build', 'bundle', 'compile', 'pack'] },
  { hint: '配置', zh: /配置|设置/, en: ['config', 'settings', 'setting', 'options', 'preference'] },
  { hint: '安装与初始化', zh: /安装|初始化/, en: ['install', 'setup', 'bootstrap', 'init'] },
  { hint: '数据解析与转换', zh: /解析|抽取|转换|解码|编码/, en: ['extract', 'parse', 'decode', 'encode', 'transform', 'convert'] },
  { hint: '界面展示', zh: /渲染|界面|页面/, en: ['render', 'panel', 'view', 'page', 'component', 'modal'] },
  { hint: '数据处理与报告', zh: /统计|分析|报告|图表/, en: ['data', 'stats', 'stat', 'analyze', 'analysis', 'report', 'chart', 'plot'] },
  { hint: '图像素材', zh: /图像|图片|图标|截图|标志/, en: ['image', 'img', 'icon', 'logo', 'screenshot', 'photo', 'diagram'] },
  { hint: '脚本工具', zh: /工具|助手|脚本/, en: ['tool', 'script', 'helper', 'util', 'utils'] },
  { hint: '示例与演示', zh: /示例|演示/, en: ['demo', 'example', 'sample', 'mock', 'fixture'] },
  { hint: '程序入口或核心模块', zh: /入口|主程序/, en: ['main', 'index', 'app', 'server', 'client'] },
]

const NAME_TOKEN_HINTS = {
  test: '测试', tests: '测试', spec: '测试', check: '检查', verify: '验证', validate: '校验',
  probe: '探测', inspect: '检查', audit: '审计', preview: '预览', extract: '抽取', parse: '解析',
  decode: '解码', encode: '编码', scan: '扫描', search: '搜索', filter: '筛选', render: '渲染',
  transform: '转换', convert: '转换', build: '构建', bundle: '打包', install: '安装', setup: '初始化',
  init: '初始化', generate: '生成', create: '创建', make: '制作', stats: '统计', stat: '统计',
  analyze: '分析', analysis: '分析', report: '生成报告', summary: '汇总', fetch: '获取数据',
  download: '下载', upload: '上传', sync: '同步', export: '导出', import: '导入', backup: '备份',
  restore: '恢复', clean: '清理', migrate: '迁移', format: '格式化', lint: '代码检查', deploy: '部署',
  server: '服务端', client: '客户端', api: '接口', route: '路由', handler: '请求处理', config: '配置',
  settings: '设置', data: '数据', dataset: '数据集', sample: '示例', demo: '演示', example: '示例',
  mock: '模拟数据', fixture: '测试数据', tool: '工具', helper: '辅助', util: '工具', utils: '工具',
  common: '公共逻辑', constants: '常量', types: '类型定义', schema: '结构定义', template: '模板',
  docs: '文档', doc: '文档', guide: '指南', manual: '手册', notes: '笔记', design: '设计',
  icon: '图标', logo: '标志', screenshot: '截图', diagram: '示意图', audio: '音频', video: '视频',
  readme: '说明文档', plugin: '插件', component: '组件', page: '页面', view: '视图', modal: '弹窗',
  layout: '布局', theme: '主题', locale: '本地化', patch: '补丁', diff: '差异', workflow: '流程',
  pipeline: '流水线', project: '项目', app: '应用', main: '入口', index: '入口',
}

function filenamePurposeHint(name) {
  const base = String(name || '')
    .replace(/\.[^.]+$/u, '')
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .toLowerCase()
  if (!base) return ''
  const tokens = new Set(base.split(/[^a-z0-9\u4e00-\u9fff]+/u).filter(Boolean))
  const hints = []
  const add = (hint) => {
    if (hint && !hints.includes(hint)) hints.push(hint)
  }
  for (const rule of NAME_HINT_RULES) {
    if (rule.zh.test(base) || rule.en.some((token) => tokens.has(token))) add(rule.hint)
  }
  if (hints.length === 0) {
    for (const token of tokens) {
      if (token && NAME_TOKEN_HINTS[token]) add(NAME_TOKEN_HINTS[token])
    }
  }
  return hints.slice(0, 3).join('、')
}

function leadingComment(text) {
  const lines = normalizeNewlines(text).split('\n')
  let index = 0
  while (index < lines.length) {
    const line = lines[index].trim()
    if (!line) { index += 1; continue }
    if (line.startsWith('#!')) { index += 1; continue }
    if (line.startsWith('//') || line.startsWith('#')) {
      const marker = line.startsWith('//') ? '//' : '#'
      const parts = []
      while (index < lines.length) {
        const current = lines[index].trim()
        if (!current.startsWith(marker)) break
        parts.push(current.replace(marker === '//' ? /^\/\/+\s?/ : /^#+\s?/, ''))
        index += 1
      }
      const comment = compact(parts.join(' '), 180)
      if (!comment || /^(eslint|prettier|@ts-|noinspection|pragma|coding[:：]|-\*-)/i.test(comment)) return ''
      return comment
    }
    if (line.startsWith('/*') || line.startsWith('<!--') || line.startsWith('"""') || line.startsWith("'''")) {
      const block = line.startsWith('/*') ? '/*' : line.startsWith('<!--') ? '<!--' : line.slice(0, 3)
      const close = block === '/*' ? '*/' : block === '<!--' ? '-->' : block
      const parts = []
      let cursor = index
      while (cursor < lines.length) {
        let current = lines[cursor]
        if (cursor === index) current = current.replace(block === '/*' ? /^\/\*+/ : block === '<!--' ? /^<!--+/ : new RegExp(`^${block}`), '')
        const endAt = current.indexOf(close)
        if (endAt >= 0) current = current.slice(0, endAt)
        current = current.replace(/^\s*\*\s?/, '').trim()
        if (current) parts.push(current)
        if (lines[cursor].includes(close)) break
        cursor += 1
      }
      return compact(parts.join(' '), 180)
    }
    break
  }
  return ''
}

function markdownLead(text) {
  const lines = normalizeNewlines(text).split('\n')
  let heading = ''
  let paragraph = ''
  let inFence = false
  for (const raw of lines) {
    const line = raw.trim()
    if (!line) {
      if (paragraph) break
      continue
    }
    if (line.startsWith('```')) {
      if (inFence) break
      inFence = true
      continue
    }
    if (inFence) continue
    if (!heading && /^#{1,6}\s+/.test(line)) {
      heading = compact(line.replace(/^#{1,6}\s+/, '').replace(/\s+#+$/, ''), 100)
      continue
    }
    if (/^!\[[^\]]*\]\([^)]*\)$/.test(line)) continue
    if (/^([-*+]|\d+\.)\s+/.test(line) || line.startsWith('>') || line.startsWith('|')) {
      if (paragraph) break
      paragraph = compact(
        line.replace(/^([-*+]|\d+\.)\s+/, '').replace(/^>\s*/, '').replace(/\[([^\]]+)\]\([^)]+\)/g, '$1'),
        160,
      )
      break
    }
    const plain = line
      .replace(/!\[([^\]]*)\]\([^)]*\)/g, '$1')
      .replace(/\[([^\]]+)\]\([^)]+\)/g, '$1')
      .replace(/[`*_~]/g, '')
    paragraph += (paragraph ? ' ' : '') + plain
    if (paragraph.length > 220) break
  }
  return { heading, paragraph: compact(paragraph, 180) }
}

function describeStructure(name, content, kind) {
  const text = normalizeNewlines(content).trim()
  if (!text) return ''
  const lineCount = text.split('\n').length
  const extension = kind.ext

  if (kind.category === 'code') {
    const cleaned = text
      .replace(/\/\*[\s\S]*?\*\//g, ' ')
      .replace(/<!--[\s\S]*?-->/g, ' ')
      .replace(/^\s*\/\/.*$/gm, ' ')
      .replace(/^\s*#.*$/gm, ' ')
    const functions = new Set()
    for (const match of cleaned.matchAll(/\b(?:function|def|func|fn)\s+([A-Za-z_$][\w$]*)\s*\(/g)) functions.add(match[1])
    for (const match of cleaned.matchAll(/\b(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=\s*(?:async\s*)?(?:\([^)]*\)|[A-Za-z_$][\w$]*)\s*=>/g)) functions.add(match[1])
    const classes = new Set()
    for (const match of cleaned.matchAll(/\bclass\s+([A-Za-z_$][\w$]*)\b/g)) classes.add(match[1])
    const parts = [`共 ${lineCount} 行`]
    if (functions.size) parts.push(`含 ${functions.size} 个函数定义`)
    if (classes.size) parts.push(`含 ${classes.size} 个类定义`)
    return parts.join('，')
  }

  if (extension === 'md' || extension === 'markdown' || extension === 'mdx') {
    const headings = (text.match(/^#{1,6}\s+/gm) || []).length
    const lead = markdownLead(text)
    const parts = [`共 ${lineCount} 行`]
    if (lead.heading) parts.push(`标题「${lead.heading}」`)
    else if (headings) parts.push(`${headings} 个标题`)
    return parts.join('，')
  }

  if (extension === 'json' || extension === 'jsonc') {
    try {
      const parsed = JSON.parse(text)
      if (Array.isArray(parsed)) return `JSON 数组，共 ${parsed.length} 项`
      if (parsed && typeof parsed === 'object') {
        const keys = Object.keys(parsed)
        return keys.length
          ? `顶层字段：${keys.slice(0, 8).join('、')}${keys.length > 8 ? ' 等' : ''}`
          : '空对象'
      }
    } catch {
      return ''
    }
    return ''
  }

  if (extension === 'jsonl') {
    const nonEmpty = text.split('\n').filter((line) => line.trim())
    if (!nonEmpty.length) return ''
    try {
      const first = JSON.parse(nonEmpty[0])
      if (first && typeof first === 'object' && !Array.isArray(first)) {
        const keys = Object.keys(first)
        if (keys.length) return `共 ${nonEmpty.length} 行，首行字段：${keys.slice(0, 6).join('、')}`
      }
    } catch { /* only line count below */ }
    return `共 ${nonEmpty.length} 行`
  }

  if (extension === 'csv' || extension === 'tsv') {
    const lines = text.split('\n').filter((line) => line.trim())
    if (!lines.length) return ''
    const separator = extension === 'tsv' ? '\t' : ','
    const columns = lines[0].split(separator).map((cell) => cell.trim().replace(/^"|"$/g, '')).filter(Boolean)
    return `共 ${lines.length} 行、${columns.length} 列${columns.length ? `，表头：${columns.slice(0, 8).join('、')}` : ''}`
  }

  if (['yml', 'yaml', 'toml', 'ini', 'cfg', 'conf', 'env', 'properties'].includes(extension)) {
    const keys = []
    for (const line of text.split('\n')) {
      const match = /^([A-Za-z_][\w.-]*)\s*[:=]/u.exec(line)
      if (match && !keys.includes(match[1])) keys.push(match[1])
      if (keys.length >= 8) break
    }
    return keys.length ? `顶层配置项：${keys.join('、')}` : ''
  }

  if (['txt', 'rst', 'adoc', 'doc', 'docx', 'rtf', 'odt', 'pdf', 'tex'].includes(extension)) {
    return `共 ${lineCount} 行`
  }

  return ''
}

function contentPurposeHint(name, content, kind) {
  const text = normalizeNewlines(content).trim()
  if (!text) return ''
  if (kind.category === 'code') {
    const comment = leadingComment(text)
    return comment ? `文件开头注释：${comment}` : ''
  }
  if (kind.ext === 'md' || kind.ext === 'markdown' || kind.ext === 'mdx' || kind.ext === 'txt') {
    const lead = markdownLead(text)
    if (lead.paragraph) return `文件开头写道：${lead.paragraph}`
  }
  if (kind.ext === 'svg') {
    const title = /<title[^>]*>([\s\S]*?)<\/title>/i.exec(text)
    if (title) return `图形标题：${compact(title[1].replace(/<[^>]+>/g, ''), 120)}`
  }
  if (kind.ext === 'json') {
    try {
      const parsed = JSON.parse(text)
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        for (const key of ['description', 'title', 'name']) {
          const value = parsed[key]
          if (typeof value === 'string' && value.trim()) {
            return `数据中的 ${key} 字段：${compact(value, 140)}`
          }
        }
      }
    } catch { /* ignore malformed excerpts */ }
  }
  return ''
}

function isGenericRole(role) {
  return role === '文件'
    || role === 'PDF 文档'
    || role === 'Word 文档'
    || role === '结构化数据文件'
    || role === '表格数据文件'
    || role === 'Python 脚本'
    || role === 'JSON Lines 数据文件，每行一条独立记录'
    || role === 'Markdown 文档：记录说明、方案或分析'
    || role === 'HTML 页面，描述网页的结构与内容'
    || role === '样式表，定义界面的视觉样式'
    || role === '命令行脚本，用于自动化执行操作'
    || role === 'SQL 脚本，用于查询或变更数据库'
    || role === '图片文件，可用于界面展示、设计稿或文档配图'
    || role === '压缩归档文件'
    || role === '字体文件'
    || /，实现程序逻辑$/.test(role)
    || /，包含可复用的程序逻辑$/.test(role)
    || /，是项目源代码的一部分$/.test(role)
    || /，保存配置或结构化数据$/.test(role)
    || /，用于播放或展示$/.test(role)
    || /，用于演示或汇报$/.test(role)
    || /，用于记录文字内容$/.test(role)
}

function parseArgs(raw) {
  if (raw && typeof raw === 'object') return raw
  if (typeof raw !== 'string') return {}
  try {
    const parsed = JSON.parse(raw)
    return parsed && typeof parsed === 'object' ? parsed : {}
  } catch {
    return {}
  }
}

function patchSegments(input) {
  const segments = []
  let current = null
  const lines = normalizeNewlines(input).split('\n')
  const flush = () => { if (current) { segments.push(current); current = null } }
  for (const line of lines) {
    let match = /^\*\*\* Add File:\s*(.+?)\s*$/.exec(line)
    if (match) { flush(); current = { op: 'create', path: match[1], lines: [] }; continue }
    match = /^\*\*\* Update File:\s*(.+?)\s*$/.exec(line)
    if (match) { flush(); current = { op: 'update', path: match[1], lines: [] }; continue }
    match = /^\*\*\* Delete File:\s*(.+?)\s*$/.exec(line)
    if (match) { flush(); segments.push({ op: 'delete', path: match[1], lines: [] }); continue }
    match = /^\*\*\* Move to:\s*(.+?)\s*$/.exec(line)
    if (match) { if (current) current.moveTo = match[1]; continue }
    if (current && (line.startsWith('+') || line.startsWith('-') || line.startsWith(' '))) current.lines.push(line.slice(1))
  }
  flush()
  return segments
}

function pickUserText(data) {
  const sourceKind = data?.source?.kind
  if (sourceKind && USER_SOURCE_SKIP.has(sourceKind)) return ''
  const text = textOfContent(data?.content).trim()
  if (!text) return ''
  if (/^\s*<system-reminder>/.test(text)) {
    // A real user message can have a reminder block followed by text; remove only reminder blocks.
    const remaining = text.replace(/<system-reminder>[\s\S]*?<\/system-reminder>/g, '').trim()
    if (!remaining) return ''
    return remaining
  }
  return text
}

function assistantText(data) {
  const message = data?.message ?? data
  const role = message?.role
  if (role && role !== 'assistant') return ''
  return textOfContent(message?.content).trim()
}

function sentenceList(text) {
  const clean = normalizeNewlines(text).replace(/\s+/g, ' ').trim()
  if (!clean) return []
  return clean
    .split(/(?<=[。！？!?；;])\s*|(?<=\.)\s+(?=[A-Z0-9"“#`(])/u)
    .map((s) => s.trim())
    .filter(Boolean)
}

/**
 * Score an assistant sentence as an explanation of what a file is for.
 * Planning/tool preambles ("Next I'll patch X", "Let me run X") mention the
 * filename but describe an action, not a purpose, so they are rejected.
 * A candidate must also contain an explanatory cue; otherwise we leave the
 * purpose to the filename/type/content heuristic instead of showing noise.
 */
function purposeSentenceScore(sentence, nameLower) {
  const clean = normalizeNewlines(sentence).replace(/\s+/g, ' ').trim()
  if (!clean || clean.length < 8) return -1
  if (!clean.toLowerCase().includes(nameLower)) return -1
  if (/^(?:(?:next|now|then|after that|finally|let me|let's|i'll|i will|i'm going to|i am going to|we'll|we will|we're going to)\b|下一步|接下来|然后|现在|让我|让我来|我来|我将|我会|我们需要|我们先)/i.test(clean)) return -1
  if (/^(?:(?:i|we)\s+(?:ran|run|tested|checked|verified|patched|fixed|modified|updated|created|added|removed|reloaded)\b|(?:我|我们)(?:运行|执行|测试|检查|验证|修改|更新|创建|新增|删除|重新加载))/.test(clean)) return -1
  const chineseCue = /(?:用于|用来|负责|实现|提供|记录|管理|生成|展示|显示|说明|描述|定义|封装|解析|读取|保存|输出|渲染|注册|调用|帮助|支持|作为|入口|核心|模块|脚本|工具|插件|文档|配置|数据|服务|组件|页面|界面|样式|测试)/i.test(clean)
  const englishCue = /\b(?:used (?:to|for)|for (?:managing|showing|viewing|storing|reading|writing|rendering|building|parsing|extracting|displaying|creating|indexing)|provides?|implements?|records?|manages?|generates?|displays?|renders?|defines?|contains?|serves as|responsible for|helps?|supports?|reads?|parses?|stores?|outputs?|registers?|is a|is the|this (?:plugin|file|script|module|program|tool|document|page|component)|extracts?|builds?|indexes?|shows?|creates?)\b/i.test(clean)
  if (!chineseCue && !englishCue) return -1
  // Tool/test chatter is not an explanation, even when a purpose word appears.
  if (/\b(?:assert|test passed|test failed|ran the tests?|run the tests?|reload(?:ed|ing)?|verify|verified|check(?:ed|ing)?|patch(?:ed|ing)?|fix(?:ed|ing)?)\b/i.test(clean)
    && !/(?:负责|用于|用来|实现|提供|记录|管理|生成|展示|说明|描述|implements?|provides?|used (?:to|for)|is a|is the|serves as)/i.test(clean)) return -1
  return 2
}

function base64Like(text) {
  return text.length > 600 && /^[A-Za-z0-9+/=\s]+$/.test(text) && !/\s{2,}/.test(text.slice(0, 200))
}

/**
 * @param {{session?: object, events?: object[]}} snapshot result of sessionQuery.readSession
 */
export function buildSessionArtifacts(snapshot) {
  const events = Array.isArray(snapshot?.events) ? snapshot.events : []
  const header = snapshot?.session && typeof snapshot.session === 'object' ? snapshot.session : {}
  const startedAt = toMs(header.createdAt)
  let title = ''
  let currentCwd = typeof header.cwd === 'string' ? header.cwd : ''
  const userMessages = []
  const assistantMessages = []
  const calls = new Map()
  const results = new Map()
  const presented = []
  let currentTurn = 0
  let lastEventTime = startedAt
  let seqFallback = 0

  for (const raw of events) {
    if (!raw || typeof raw !== 'object' || !raw.type) continue
    const seq = typeof raw.seq === 'number' ? raw.seq : ++seqFallback
    const time = toMs(raw.time) || lastEventTime
    if (time) lastEventTime = time
    const data = raw.data && typeof raw.data === 'object' ? raw.data : {}
    switch (raw.type) {
      case 'turn/start':
        if (typeof data.turn === 'number') currentTurn = data.turn
        break
      case 'session/title':
        if (typeof data.title === 'string' && data.title.trim()) title = data.title.trim()
        break
      case 'working-directory/change':
        if (typeof data.cwd === 'string' && data.cwd.trim()) currentCwd = data.cwd.trim()
        break
      case 'user/message': {
        const message = data.message ?? data
        const text = pickUserText(message)
        if (text) {
          userMessages.push({
            seq,
            time,
            turn: typeof data.turn === 'number' ? data.turn : currentTurn,
            text: compact(text, 700),
            fullText: text,
          })
        }
        break
      }
      case 'assistant/message': {
        const text = assistantText(data)
        if (text) {
          assistantMessages.push({
            seq,
            time,
            turn: typeof data.turn === 'number' ? data.turn : currentTurn,
            step: data.step,
            text,
          })
        }
        break
      }
      case 'tool/call': {
        const callId = data.callId
        if (!callId) break
        calls.set(callId, {
          seq,
          time,
          cwd: currentCwd,
          turn: typeof data.turn === 'number' ? data.turn : currentTurn,
          step: data.step,
          callId,
          name: typeof data.name === 'string' ? data.name : '',
          args: parseArgs(data.arguments),
        })
        break
      }
      case 'tool/result': {
        const message = data.message && typeof data.message === 'object' ? data.message : {}
        const callId = message.toolCallId || data.callId || message.source?.callId
        if (!callId) break
        results.set(callId, {
          seq,
          time,
          turn: typeof data.turn === 'number' ? data.turn : currentTurn,
          step: data.step,
          isError: message.isError === true,
          text: textOfContent(message.content),
          meta: data.meta && typeof data.meta === 'object' ? data.meta : {},
        })
        break
      }
      case 'deliverables/presented': {
        if (Array.isArray(data.files)) presented.push({ seq, time, turn: data.turn, files: data.files, callId: data.callId })
        break
      }
      default:
        break
    }
  }

  // A present call and its persistent deliverables/presented event describe the same delivery.
  // The event is authoritative; use the call only as a fallback for logs that lack it.
  const presentedEventKeys = new Set()
  for (const item of presented) {
    for (const file of item.files) {
      if (!file || typeof file.path !== 'string') continue
      const absPath = resolvePath(file.path, currentCwd)
      if (absPath) presentedEventKeys.add(pathKey(absPath))
    }
  }

  /** @type {Map<string, any>} */
  const artifactMap = new Map()

  function ensureArtifact(absPath, cwd) {
    if (!absPath) return null
    const key = pathKey(absPath)
    let artifact = artifactMap.get(key)
    if (!artifact) {
      const name = path.basename(absPath)
      const kind = classify(name)
      const relativePath = relativeTo(cwd, absPath)
      artifact = {
        path: absPath,
        name,
        dir: path.dirname(absPath),
        relativePath,
        folderLabel: relativePath
          ? (path.dirname(relativePath) === '.' ? '对话工作目录根' : path.dirname(relativePath))
          : '工作目录之外',
        sessionCwd: cwd || '',
        ext: kind.ext,
        category: kind.category,
        kindLabel: kind.kindLabel,
        kindTone: kind.kindTone,
        operations: [],
        createdAt: 0,
        updatedAt: 0,
        createdTime: 0,
        firstTouchTime: 0,
        createdTurn: 0,
        firstTurn: 0,
        createdByTool: '',
        lastTool: '',
        created: false,
        presented: false,
        presentDescription: '',
        presentDescriptionSource: '',
        creation: null,
        latestChange: null,
        changeCount: 0,
      }
      artifactMap.set(key, artifact)
    }
    return artifact
  }

  function pushOperation(artifact, op) {
    if (!artifact || !op) return
    artifact.operations.push({
      type: op.type,
      label: OP_LABELS[op.type] || op.type,
      tool: op.tool,
      turn: op.turn || 0,
      seq: op.seq || 0,
      time: op.time || 0,
      excerpt: op.excerpt || '',
      oldExcerpt: op.oldExcerpt || '',
      full: op.full === true,
      contentStructure: op.contentStructure || '',
      contentHint: op.contentHint || '',
    })
    if (op.time) {
      if (!artifact.updatedAt || op.time > artifact.updatedAt) artifact.updatedAt = op.time
      if (!artifact.firstTouchTime || op.time < artifact.firstTouchTime) artifact.firstTouchTime = op.time
    }
    if (!artifact.firstTurn) artifact.firstTurn = op.turn || 0
    artifact.lastTool = op.tool || artifact.lastTool
    if (op.type === 'create') {
      if (!artifact.created) {
        artifact.created = true
        artifact.createdTime = op.time || artifact.firstTouchTime || 0
        artifact.createdTurn = op.turn || artifact.firstTurn || 0
        artifact.createdByTool = op.tool || ''
        artifact.creation = {
          tool: op.tool,
          turn: op.turn || 0,
          seq: op.seq || 0,
          time: op.time || 0,
          excerpt: op.excerpt || '',
          oldExcerpt: op.oldExcerpt || '',
          cwd: op.cwd || '',
        }
      } else if (op.time && op.time < artifact.createdTime) {
        artifact.createdTime = op.time
        artifact.createdTurn = op.turn || artifact.createdTurn
        artifact.createdByTool = op.tool || artifact.createdByTool
        artifact.creation = { tool: op.tool, turn: op.turn || 0, seq: op.seq || 0, time: op.time, excerpt: op.excerpt || '', oldExcerpt: op.oldExcerpt || '', cwd: op.cwd || '' }
      }
    } else if (op.type === 'update') {
      artifact.changeCount += 1
      if (!artifact.latestChange || (op.time || 0) >= (artifact.latestChange.time || 0)) {
        artifact.latestChange = {
          tool: op.tool,
          turn: op.turn || 0,
          seq: op.seq || 0,
          time: op.time || 0,
          excerpt: op.excerpt || '',
          oldExcerpt: op.oldExcerpt || '',
          cwd: op.cwd || '',
        }
      }
    } else if (op.type === 'present') {
      artifact.presented = true
      if (op.description && (!artifact.presentDescription || String(op.description).length > artifact.presentDescription.length)) {
        artifact.presentDescription = compact(op.description, 500)
        artifact.presentDescriptionSource = op.presentSource || 'present'
      }
    }
    if (op.description && op.type !== 'present') {
      artifact.presented = true
      if (!artifact.presentDescription || String(op.description).length > artifact.presentDescription.length) {
        artifact.presentDescription = compact(op.description, 500)
        artifact.presentDescriptionSource = op.presentSource || 'present'
      }
    }
  }

  function addFileOp({ tool, turn, seq, time, cwd, path: rawPath, op, content, oldContent, description, presentSource, fullContent = false }) {
    const absPath = resolvePath(rawPath, cwd)
    if (!absPath) return
    const artifact = ensureArtifact(absPath, cwd)
    if (!artifact) return
    if (!artifact.sessionCwd && cwd) artifact.sessionCwd = cwd
    const safeContent = typeof content === 'string' ? content : ''
    const safeOld = typeof oldContent === 'string' ? oldContent : ''
    let excerpt = ''
    let full = false
    let contentStructure = ''
    let contentHint = ''
    if (safeContent && !base64Like(safeContent)) {
      excerpt = clipFromStart(safeContent, 1600)
      // Only a whole-file write can tell us the real structure and opening
      // paragraph. Diffs and replacement snippets must not be mistaken for the
      // file's full content (that produced claims like "共 6 行" for a long file).
      if (fullContent === true) {
        full = true
        const kind = { ext: artifact.ext, category: artifact.category, kindLabel: artifact.kindLabel }
        contentStructure = describeStructure(artifact.name, safeContent, kind)
        contentHint = contentPurposeHint(artifact.name, safeContent, kind)
      }
    }
    let oldExcerpt = ''
    if (safeOld && !base64Like(safeOld) && safeOld !== safeContent) oldExcerpt = clipFromStart(safeOld, 800)
    pushOperation(artifact, {
      type: op,
      tool,
      turn,
      seq,
      time,
      cwd,
      excerpt,
      oldExcerpt,
      description,
      presentSource,
      full,
      contentStructure,
      contentHint,
    })
  }

  // Resolve write/edit/patch/editor calls in event order.
  for (const call of [...calls.values()].sort((a, b) => a.seq - b.seq)) {
    const result = results.get(call.callId)
    if (!result) continue
    if (result.isError) continue
    const meta = result.meta || {}
    const args = call.args || {}
    const cwd = call.cwd || result.meta?.cwd || currentCwd
    const turn = call.turn || result.turn || 0
    if (call.name === 'write') {
      const target = meta.path || args.file_path || args.path
      if (!target) continue
      const op = meta.operation === 'create' || /created file/i.test(result.text) ? 'create' : 'update'
      const content = typeof args.content === 'string' ? args.content : ''
      addFileOp({ tool: 'write', turn, seq: result.seq || call.seq, time: result.time || call.time, cwd, path: target, op, content, fullContent: true })
      continue
    }
    if (call.name === 'edit') {
      const target = meta.path || args.file_path || args.path
      if (!target) continue
      const diffs = Array.isArray(meta.diffs) ? meta.diffs : []
      const content = typeof args.new_string === 'string'
        ? args.new_string
        : (diffs[0]?.newText ?? args.newText ?? '')
      const oldContent = typeof args.old_string === 'string'
        ? args.old_string
        : (diffs[0]?.oldText ?? args.oldText ?? '')
      addFileOp({ tool: 'edit', turn, seq: result.seq || call.seq, time: result.time || call.time, cwd, path: target, op: 'update', content, oldContent })
      continue
    }
    if (call.name === 'str_replace_editor') {
      const command = String(args.command || '').toLowerCase()
      if (command === 'view' || command === 'undo_edit') continue
      const target = args.path || meta.path
      if (!target) continue
      const op = command === 'create' ? 'create' : 'update'
      const content = command === 'create'
        ? (args.file_text ?? args.content ?? '')
        : (args.new_str ?? '')
      addFileOp({ tool: 'str_replace_editor', turn, seq: result.seq || call.seq, time: result.time || call.time, cwd, path: target, op, content, oldContent: args.old_str ?? '', fullContent: command === 'create' })
      continue
    }
    if (call.name === 'apply_patch') {
      const diffs = Array.isArray(meta.diffs) ? meta.diffs : []
      const segments = patchSegments(typeof args.input === 'string' ? args.input : '')
      const parsedByPath = new Map()
      for (const segment of segments) parsedByPath.set(pathKey(resolvePath(segment.path, cwd)), segment)
      const handled = new Set()
      for (const diff of diffs) {
        const target = diff.path || diff.file
        if (!target) continue
        const absPath = resolvePath(target, cwd)
        const key = pathKey(absPath)
        handled.add(key)
        const parsed = parsedByPath.get(key)
        let op = parsed?.op
        if (!op) {
          const oldText = typeof diff.oldText === 'string' ? diff.oldText : ''
          const newText = typeof diff.newText === 'string' ? diff.newText : ''
          op = oldText === '' && newText !== '' ? 'create' : (newText === '' && oldText !== '' ? 'delete' : 'update')
        }
        if (op === 'delete') continue
        addFileOp({
          tool: 'apply_patch',
          turn,
          seq: result.seq || call.seq,
          time: result.time || call.time,
          cwd,
          path: absPath,
          op,
          content: typeof diff.newText === 'string' ? diff.newText : '',
          oldContent: typeof diff.oldText === 'string' ? diff.oldText : '',
          fullContent: op === 'create',
        })
      }
      for (const segment of segments) {
        if (segment.op === 'delete') continue
        const absPath = resolvePath(segment.path, cwd)
        const key = pathKey(absPath)
        if (handled.has(key)) continue
        // No meta diff was provided — fall back to the patch text itself.
        const content = segment.lines.join('\n')
        addFileOp({
          tool: 'apply_patch',
          turn,
          seq: result.seq || call.seq,
          time: result.time || call.time,
          cwd,
          path: absPath,
          op: segment.op,
          content,
          fullContent: segment.op === 'create',
        })
        if (segment.moveTo) {
          addFileOp({
            tool: 'apply_patch',
            turn,
            seq: result.seq || call.seq,
            time: result.time || call.time,
            cwd,
            path: segment.moveTo,
            op: 'create',
            content,
          })
        }
      }
      continue
    }
    if (call.name === 'present') {
      const files = Array.isArray(args.files) ? args.files : []
      for (const file of files) {
        if (!file || typeof file.path !== 'string') continue
        const absPath = resolvePath(file.path, cwd)
        if (!absPath || presentedEventKeys.has(pathKey(absPath))) continue
        addFileOp({
          tool: 'present',
          turn,
          seq: result.seq || call.seq,
          time: result.time || call.time,
          cwd,
          path: file.path,
          op: 'present',
          description: file.description || '',
          presentSource: 'present 工具参数',
        })
      }
    }
  }

  // Persistent deliverables/presented events are authoritative delivery declarations.
  for (const item of presented) {
    for (const file of item.files) {
      if (!file || typeof file.path !== 'string') continue
      const absPath = resolvePath(file.path, currentCwd)
      if (!absPath) continue
      const artifact = ensureArtifact(absPath, currentCwd)
      if (!artifact) continue
      // The event path is already absolute in DSH; keep cwd for relative fallback only.
      pushOperation(artifact, {
        type: 'present',
        tool: 'present',
        turn: item.turn || 0,
        seq: item.seq || 0,
        time: item.time || 0,
        cwd: currentCwd,
        description: file.description || '',
        presentSource: 'deliverables/presented 事件',
      })
    }
  }

  const finalArtifacts = []
  for (const artifact of artifactMap.values()) {
    if (!artifact.operations.some((op) => op.type === 'create' || op.type === 'update' || op.type === 'present')) continue
    // Newest change state, used for the detail pane. Whole-file snapshots are
    // kept separately so a short patch hunk never masquerades as the file.
    const fullOps = artifact.operations.filter((op) => op.full && op.excerpt)
    const latestFullOp = fullOps.at(-1) || null
    const creationExcerpt = artifact.creation?.excerpt || latestFullOp?.excerpt || ''
    const latestExcerpt = artifact.latestChange?.excerpt || creationExcerpt
    const firstRef = artifact.creation || artifact.latestChange || artifact.operations[0] || {}
    const refTurn = artifact.created ? artifact.createdTurn : (artifact.firstTurn || 0)
    const refSeq = artifact.created ? (artifact.creation?.seq || 0) : (firstRef.seq || 0)
    const refTime = artifact.created ? artifact.createdTime : (artifact.firstTouchTime || 0)

    let origin = 'presented'
    if (artifact.created) origin = 'created'
    else if (artifact.latestChange || artifact.operations.some((op) => op.type === 'update')) origin = 'updated'
    else if (artifact.presented) origin = 'presented'

    const promptBefore = userMessages.filter((m) => m.seq < refSeq || (refSeq === 0 && m.seq < 1))
    const sameTurn = refTurn ? promptBefore.filter((m) => m.turn === refTurn) : []
    const prompt = sameTurn.at(-1) || promptBefore.at(-1) || null

    const nameLower = artifact.name.toLowerCase()
    let matchedSentence = ''
    let matchedMessage = null
    let matchedScore = 1
    // A file is often explained when it is delivered (a later turn), not only when first written.
    for (const message of assistantMessages) {
      for (const sentence of sentenceList(message.text)) {
        const score = purposeSentenceScore(sentence, nameLower)
        if (score >= 2 && score >= matchedScore) {
          matchedSentence = sentence
          matchedMessage = message
          matchedScore = score
        }
      }
    }
    let assistantContext = ''
    if (matchedSentence) assistantContext = compact(matchedSentence, 600)
    else {
      const after = assistantMessages.filter((m) => m.turn === refTurn).at(-1)
        || assistantMessages.filter((m) => m.seq > refSeq).at(-1)
        || assistantMessages.at(-1)
      if (after) assistantContext = compact(after.text, 600)
    }

    const kindInfo = {
      ext: artifact.ext,
      category: artifact.category,
      kindLabel: artifact.kindLabel,
    }
    const role = inferRole(artifact.relativePath || artifact.name, latestExcerpt, kindInfo)
    const structure = latestFullOp?.contentStructure || ''
    const whatText = structure ? `${artifact.kindLabel}；${structure}` : role

    let purposeText = ''
    let purposeSource = ''
    let purposeSourceLabel = ''
    let confidence = 'low'
    if (artifact.presentDescription) {
      purposeText = artifact.presentDescription
      purposeSource = 'present-description'
      purposeSourceLabel = `交付物说明（${artifact.presentDescriptionSource || 'present'}）`
      confidence = 'high'
    } else if (matchedSentence) {
      purposeText = compact(matchedSentence, 500)
      purposeSource = 'assistant-context'
      purposeSourceLabel = '助手在对话中的说明'
      confidence = 'high'
    } else {
      let inferredPurpose = role
      if (isGenericRole(role)) {
        const filenameHint = filenamePurposeHint(artifact.name)
        if (filenameHint) inferredPurpose += `；从文件名看，可能用于${filenameHint}`
      }
      const contentHint = latestFullOp?.contentHint || ''
      if (contentHint) inferredPurpose += `；${contentHint}`
      purposeText = compact(inferredPurpose, 500)
      purposeSource = 'heuristic'
      purposeSourceLabel = '按文件名、类型与写入内容推断'
      confidence = role && role !== '文件' ? 'medium' : 'low'
    }

    const where = artifact.relativePath || artifact.path
    const promptQuote = prompt ? compact(prompt.text, 420) : ''
    let whyText = ''
    if (origin === 'created') {
      const tail = artifact.changeCount > 0 ? `之后又在同一对话中更新了 ${artifact.changeCount} 次。` : ''
      whyText = prompt
        ? `第 ${refTurn || '?'} 轮中，用户提出「${promptQuote}」；Agent 随后调用 ${titleCaseTool(artifact.createdByTool || 'write')} 创建了 ${where}。${tail}`
        : `第 ${refTurn || '?'} 轮中，Agent 调用 ${titleCaseTool(artifact.createdByTool || 'write')} 创建了 ${where}；本轮没有记录到可识别的用户文本请求。${tail}`
    } else if (origin === 'updated') {
      whyText = prompt
        ? `该文件不是本次对话新建的：第 ${refTurn || '?'} 轮中，用户提出「${promptQuote}」；Agent 调用 ${titleCaseTool(firstRef.tool || artifact.lastTool)} 修改了 ${where}。`
        : `该文件不是本次对话新建的：第 ${refTurn || '?'} 轮中，Agent 调用 ${titleCaseTool(firstRef.tool || artifact.lastTool)} 修改了 ${where}；此前没有记录到可识别的用户文本请求。`
    } else {
      whyText = `本次对话没有记录它的创建或修改操作；第 ${refTurn || '?'} 轮中，Agent 通过 present 显式展示了 ${where}${artifact.presentDescription ? `，交付物说明为「${artifact.presentDescription}」` : ''}。`
    }

    const whatDetail = [
      `${artifact.kindLabel}`,
      artifact.created ? `${artifact.createdByTool} 于第 ${artifact.createdTurn || '?'} 轮创建` : (origin === 'updated' ? '本次对话中修改的文件' : '本次对话中展示的交付物'),
      artifact.operations.length > 1 ? `共记录 ${artifact.operations.length} 次操作` : '1 条操作记录',
    ].join(' · ')

    finalArtifacts.push({
      path: artifact.path,
      name: artifact.name,
      dir: artifact.dir,
      relativePath: artifact.relativePath,
      folderLabel: artifact.folderLabel,
      sessionCwd: artifact.sessionCwd,
      ext: artifact.ext,
      category: artifact.category,
      kindLabel: artifact.kindLabel,
      kindTone: artifact.kindTone,
      origin,
      originLabel: origin === 'created' ? '新建' : origin === 'updated' ? '修改' : '展示',
      created: artifact.created,
      presented: artifact.presented,
      presentDescription: artifact.presentDescription,
      createdAt: artifact.created ? (artifact.createdTime || artifact.firstTouchTime) : artifact.firstTouchTime,
      updatedAt: artifact.updatedAt || artifact.firstTouchTime,
      createdTurn: artifact.createdTurn || artifact.firstTurn || 0,
      firstTurn: artifact.firstTurn || 0,
      createdByTool: artifact.createdByTool || '',
      lastTool: artifact.lastTool || '',
      operationCount: artifact.operations.length,
      whatText,
      whatDetail,
      purposeText,
      purposeSource,
      purposeSourceLabel,
      whyText,
      confidence,
      confidenceLabel: confidence === 'high' ? '有明确说明' : confidence === 'medium' ? '可推断' : '仅创建事实',
      userPrompt: prompt ? compact(prompt.text, 500) : '',
      userPromptTurn: prompt?.turn || refTurn || 0,
      assistantContext,
      assistantContextIsMatch: Boolean(matchedSentence),
      contentExcerpt: creationExcerpt,
      latestChangeExcerpt: artifact.latestChange?.excerpt || '',
      latestChangeOldExcerpt: artifact.latestChange?.oldExcerpt || '',
      operations: artifact.operations.slice(-24).map((op) => ({
        type: op.type,
        label: op.label,
        tool: op.tool,
        turn: op.turn,
        time: op.time,
        seq: op.seq,
      })),
    })
  }

  finalArtifacts.sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0) || a.name.localeCompare(b.name))
  const firstPrompt = userMessages[0]
  const fallbackTitle = firstPrompt ? compact(firstPrompt.text, 46) : '未命名对话'
  const maxTime = events.reduce((max, event) => Math.max(max, toMs(event?.time)), startedAt)

  return {
    id: typeof header.id === 'string' ? header.id : '',
    title: title || fallbackTitle,
    cwd: header.cwd || '',
    createdAt: startedAt || null,
    updatedAt: maxTime || startedAt || null,
    eventCount: events.length,
    artifacts: finalArtifacts,
    summary: {
      fileCount: finalArtifacts.length,
      createdFileCount: finalArtifacts.filter((a) => a.origin === 'created').length,
      updatedFileCount: finalArtifacts.filter((a) => a.origin === 'updated').length,
      presentedFileCount: finalArtifacts.filter((a) => a.presented).length,
      operationCount: finalArtifacts.reduce((n, a) => n + a.operationCount, 0),
    },
  }
}

export const EXTRACTION_METHODS = [
  '会话日志（只读）：user/message、assistant/message、tool/call、tool/result、deliverables/presented。',
  '文件归属：write / edit / apply_patch / str_replace_editor 调用参数与 tool/result.meta 中的绝对路径；present 事件中的交付物声明。',
  '创建原因：创建动作所在轮次的用户消息与助手文本；写入了什么：对应工具参数中的内容或 tool/result.meta.diffs。',
  '是什么：扩展到类型之外，再用文件结构特征描述（代码行数与函数/类定义、文档标题、JSON 顶层字段、JSONL/CSV 行列、配置键）。',
  '用途：优先使用 present 的显式说明；其次使用助手提到文件名的句子；否则按文件名语义、开头注释或首段、JSON description 等特征推断，并明确标注为推断。',
]
