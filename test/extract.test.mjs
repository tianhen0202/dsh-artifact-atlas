import assert from 'node:assert/strict'
import { buildSessionArtifacts } from '../lib/extract.js'

const t0 = 1_700_000_000_000
let seq = 0
const nextSeq = () => ++seq
const call = (id, name, args, turn, offset) => ({
  type: 'tool/call', seq: nextSeq(), time: t0 + offset, data: { turn, step: 1, callId: id, name, arguments: JSON.stringify(args) },
})
const result = (id, meta, text, offset) => ({
  type: 'tool/result', seq: nextSeq(), time: t0 + offset,
  data: {
    turn: 1, step: 1,
    message: { role: 'tool', toolCallId: id, content: [{ type: 'text', text: text || 'ok' }] },
    meta,
  },
})
const msg = (type, turn, text, offset) => (
  type === 'user/message'
    ? { type, seq: nextSeq(), time: t0 + offset, data: { turn, message: { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text }] } } }
    : { type, seq: nextSeq(), time: t0 + offset, data: { turn, message: { role: 'assistant', content: [{ type: 'text', text }] } } }
)

const snapshot = {
  session: { id: 's1', cwd: 'C:\\work\\demo', createdAt: t0 },
  events: [
    { type: 'session/title', seq: nextSeq(), time: t0, data: { title: '演示: 构建小工具' } },
    msg('user/message', 1, '帮我做一个统计脚本和一个说明文档', 1),
    call('c1', 'write', { file_path: 'C:\\work\\demo\\stats.py', content: 'print(1)\n' }, 1, 2),
    result('c1', { operation: 'create', path: 'C:\\work\\demo\\stats.py', diffs: [] }, 'Created file C:\\work\\demo\\stats.py', 2),
    call('c2', 'write', { file_path: 'C:\\work\\demo\\docs\\README.md', content: '# 统计工具\n用于统计每日数据\n' }, 1, 3),
    result('c2', { operation: 'create', path: 'C:\\work\\demo\\docs\\README.md', diffs: [] }, 'Created file', 3),
    call('c3', 'edit', { file_path: 'C:\\work\\demo\\stats.py', old_string: '1', new_string: '2' }, 2, 4),
    result('c3', { path: 'C:\\work\\demo\\stats.py', diffs: [{ path: 'C:\\work\\demo\\stats.py', oldText: 'print(1)', newText: 'print(2)' }] }, 'Updated file', 4),
    msg('assistant/message', 2, '我已经更新 `stats.py`，统计脚本现在打印 2；说明文档在 `docs/README.md`。', 5),
    call('c4', 'present', { files: [{ path: 'C:\\work\\demo\\stats.py', description: '每日数据统计脚本' }] }, 2, 6),
    result('c4', {}, 'presented 1 file', 6),
    { type: 'deliverables/presented', seq: nextSeq(), time: t0 + 7, data: { turn: 2, callId: 'c4', files: [{ path: 'C:\\work\\demo\\stats.py', description: '每日数据统计脚本' }] } },
    msg('user/message', 3, '再改一下配置', 8),
    call('c5', 'write', { file_path: 'C:\\work\\demo\\config.json', content: '{"a":1}' }, 3, 9),
    result('c5', { operation: 'create', path: 'C:\\work\\demo\\config.json', diffs: [] }, 'Created file', 9),
    call('c6', 'apply_patch', { input: '*** Begin Patch\n*** Update File: C:\\work\\demo\\stats.py\n@@\n-print(2)\n+print(3)\n*** End Patch' }, 3, 10),
    result('c6', { diffs: [{ path: 'C:\\work\\demo\\stats.py', oldText: 'print(2)', newText: 'print(3)' }] }, 'Success', 10),
  ],
}

const out = buildSessionArtifacts(snapshot)
assert.equal(out.title, '演示: 构建小工具')
assert.equal(out.summary.fileCount, 3)
assert.equal(out.summary.createdFileCount, 3)
assert.equal(out.summary.operationCount, 6)

const stats = out.artifacts.find((a) => a.name === 'stats.py')
assert.ok(stats)
assert.equal(stats.category, 'code')
assert.equal(stats.created, true)
assert.equal(stats.presented, true)
assert.equal(stats.presentDescription, '每日数据统计脚本')
assert.equal(stats.purposeText, '每日数据统计脚本')
assert.equal(stats.purposeSource, 'present-description')
assert.equal(stats.operationCount, 4)
assert.ok(stats.userPrompt.includes('统计脚本'))
assert.ok(stats.assistantContext.includes('stats.py'))
assert.equal(stats.assistantContextIsMatch, true)
assert.ok(stats.contentExcerpt.includes('print(1)'))

const readme = out.artifacts.find((a) => a.name === 'README.md')
assert.equal(readme.category, 'document')
assert.equal(readme.origin, 'created')
assert.ok(readme.whatText.includes('标题「统计工具」'))

const config = out.artifacts.find((a) => a.name === 'config.json')
assert.equal(config.category, 'data')
assert.equal(config.origin, 'created')
assert.ok(config.userPrompt.includes('配置'))
assert.equal(config.whatText, 'JSON 数据；顶层字段：a')
assert.ok(config.purposeText.includes('保存配置或结构化数据'))

const heuristicSnapshot = {
  session: { id: 's2', cwd: 'C:\\work\\demo', createdAt: t0 },
  events: [
    msg('user/message', 1, '写一个检查数据文件完整性的脚本', 1),
    call('h1', 'write', {
      file_path: 'C:\\work\\demo\\scripts\\check-data.py',
      content: '"""检查每日数据文件是否完整。"""\nimport json\n\ndef check_rows(path):\n    return 0\n',
    }, 1, 2),
    result('h1', { operation: 'create', path: 'C:\\work\\demo\\scripts\\check-data.py', diffs: [] }, 'Created file', 2),
    call('h2', 'write', {
      file_path: 'C:\\work\\demo\\domain.py',
      content: '"""计算域名。"""\n\ndef normalize(host):\n    return host\n',
    }, 1, 3),
    result('h2', { operation: 'create', path: 'C:\\work\\demo\\domain.py', diffs: [] }, 'Created file', 3),
    call('h3', 'write', {
      file_path: 'C:\\work\\demo\\meta.json',
      content: '{"name":"Demo","description":"每日统计配置"}',
    }, 1, 4),
    result('h3', { operation: 'create', path: 'C:\\work\\demo\\meta.json', diffs: [] }, 'Created file', 4),
  ],
}
const heuristic = buildSessionArtifacts(heuristicSnapshot)
const checkScript = heuristic.artifacts.find((a) => a.name === 'check-data.py')
assert.equal(checkScript.purposeSource, 'heuristic')
assert.equal(checkScript.confidence, 'medium')
assert.ok(checkScript.whatText.includes('函数定义'))
assert.ok(checkScript.purposeText.includes('测试与验证'))
assert.ok(checkScript.purposeText.includes('文件开头注释：检查每日数据文件是否完整。'))
const domain = heuristic.artifacts.find((a) => a.name === 'domain.py')
assert.ok(domain.purposeText.includes('文件开头注释：计算域名。'))
assert.ok(!domain.purposeText.includes('程序入口'))
const meta = heuristic.artifacts.find((a) => a.name === 'meta.json')
assert.equal(meta.whatText, 'JSON 数据；顶层字段：name、description')
assert.ok(meta.purposeText.includes('description 字段：每日统计配置'))

// A later diff is only a fragment: structure and opening prose must come from
// the latest whole-file write, not from the last patch hunk.
const fragmentSnapshot = {
  session: { id: 's3', cwd: 'C:\\work\\demo', createdAt: t0 },
  events: [
    msg('user/message', 1, '写一个小脚本', 1),
    call('f1', 'write', {
      file_path: 'C:\\work\\demo\\multi.js',
      content: '// 多行脚本\nfunction one() {\n  return 1\n}\n',
    }, 1, 2),
    result('f1', { operation: 'create', path: 'C:\\work\\demo\\multi.js', diffs: [] }, 'Created file', 2),
    call('f2', 'edit', {
      file_path: 'C:\\work\\demo\\multi.js',
      old_string: 'return 1',
      new_string: 'return 2',
    }, 2, 3),
    result('f2', { path: 'C:\\work\\demo\\multi.js', diffs: [{ path: 'C:\\work\\demo\\multi.js', oldText: 'return 1', newText: 'return 2' }] }, 'Updated file', 3),
  ],
}
const multi = buildSessionArtifacts(fragmentSnapshot).artifacts.find((a) => a.name === 'multi.js')
assert.ok(multi.whatText.includes('共 4 行'))
assert.ok(!multi.whatText.includes('共 1 行'))
assert.ok(multi.purposeText.includes('文件开头注释：多行脚本'))

// A tool/plan preamble mentioning the filename must not beat an actual
// explanation, even when the preamble is the most recent mention.
const purposeSnapshot = {
  session: { id: 's4', cwd: 'C:\\work\\demo', createdAt: t0 },
  events: [
    msg('user/message', 1, '做一个生成每日报表的脚本', 1),
    call('p1', 'write', {
      file_path: 'C:\\work\\demo\\report.js',
      content: 'function report() {\n  return "daily"\n}\n',
    }, 1, 2),
    result('p1', { operation: 'create', path: 'C:\\work\\demo\\report.js', diffs: [] }, 'Created file', 2),
    msg('assistant/message', 1, 'report.js 负责生成每日报表，用于团队汇总当天数据。', 3),
    msg('assistant/message', 2, "Next I'll patch `report.js` to change the filename hint patterns.", 4),
  ],
}
const report = buildSessionArtifacts(purposeSnapshot).artifacts.find((a) => a.name === 'report.js')
assert.equal(report.purposeSource, 'assistant-context')
assert.ok(report.purposeText.includes('负责生成每日报表'))
assert.ok(!report.purposeText.includes("Next I'll"))

console.log('extract.test: OK', out.summary, out.artifacts.map((a) => `${a.name}:${a.origin}:${a.purposeSource}`).join(', '))
