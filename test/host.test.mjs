import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { apply } from '../index.js'

let handler = null
let disposed = false
const opened = []
const cleanups = []
const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'atlas-host-'))
const existingFile = path.join(tempDir, 'a.js')
const missingFile = path.join(tempDir, 'b.js')
fs.writeFileSync(existingFile, 'console.log(1)', 'utf8')
const snapshot = {
  session: { id: 's1', cwd: tempDir, createdAt: 1000 },
  events: [
    { type: 'user/message', seq: 1, time: 1000, data: { turn: 1, message: { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: '做一个脚本' }] } } },
    { type: 'tool/call', seq: 2, time: 1001, data: { turn: 1, step: 1, callId: 'c1', name: 'write', arguments: JSON.stringify({ file_path: existingFile, content: 'console.log(1)' }) } },
    { type: 'tool/result', seq: 3, time: 1002, data: { turn: 1, step: 1, message: { role: 'tool', toolCallId: 'c1', content: [{ type: 'text', text: 'Created file' }] }, meta: { operation: 'create', path: existingFile } } },
    { type: 'tool/call', seq: 4, time: 1003, data: { turn: 1, step: 2, callId: 'c2', name: 'write', arguments: JSON.stringify({ file_path: missingFile, content: 'missing' }) } },
    { type: 'tool/result', seq: 5, time: 1004, data: { turn: 1, step: 2, message: { role: 'tool', toolCallId: 'c2', content: [{ type: 'text', text: 'Created file' }] }, meta: { operation: 'create', path: missingFile } } },
  ],
}

const ctx = {
  webServer: {
    register(options) {
      handler = options.handler
      return () => { disposed = true }
    },
  },
  effect(fn) {
    const cleanup = fn()
    if (typeof cleanup === 'function') cleanups.push(cleanup)
  },
  sessionQuery: {
    readSession: async (id) => {
      assert.equal(id, 's1')
      return snapshot
    },
    listSessions: async () => [{ header: { id: 's1', cwd: tempDir } }],
  },
  get(name) {
    if (name === 'workspaceRegistry') {
      return { list: () => [{ id: 'w1', title: 'Demo', path: tempDir, sessionIds: ['s1'], updatedAt: 2000 }] }
    }
    if (name === 'desktopFiles') {
      return {
        canOpen: () => true,
        open: async (options) => { opened.push(options) },
      }
    }
    return undefined
  },
}

apply(ctx)
assert.equal(typeof handler, 'function')

function fakeRequest(method, path, body) {
  const req = new EventEmitter()
  req.method = method
  req.url = `http://127.0.0.1/api/artifact-atlas${path}`
  req.headers = { host: '127.0.0.1' }
  if (body !== undefined) {
    process.nextTick(() => {
      req.emit('data', Buffer.from(JSON.stringify(body)))
      req.emit('end')
    })
  }
  return req
}

function fakeResponse() {
  return {
    status: 0,
    headers: null,
    body: '',
    writeHead(status, headers) { this.status = status; this.headers = headers },
    end(chunk) { if (chunk) this.body += chunk },
  }
}

async function call(method, path, body) {
  const res = fakeResponse()
  await handler(fakeRequest(method, path, body), res)
  return { status: res.status, json: JSON.parse(res.body || '{}') }
}

const summary = await call('GET', '/session?id=s1&summary=1')
assert.equal(summary.status, 200)
assert.equal(summary.json.ok, true)
assert.equal(summary.json.session.summary.fileCount, 1)
assert.equal(summary.json.session.workspace.id, 'ws:w1')

const full = await call('GET', '/session?id=s1')
assert.equal(full.status, 200)
assert.equal(full.json.session.artifacts.length, 1)
assert.equal(full.json.session.artifacts[0].name, 'a.js')
assert.equal(full.json.session.artifacts[0].purposeSourceLabel.length > 0, true)
assert.equal(full.json.session.artifacts[0].sessionId, 's1')
assert.equal(full.json.session.summary.fileCount, 1)

const overview = await call('GET', '/workspaces?currentSessionId=s1&fresh=1')
assert.equal(overview.status, 200)
assert.equal(overview.json.workspaces.length, 1)
assert.equal(overview.json.workspaces[0].id, 'ws:w1')
assert.equal(overview.json.workspaces[0].fileCount, 1)
assert.equal(overview.json.workspaces[0].createdFileCount, 1)
assert.equal(overview.json.workspaces[0].sessionCount, 1)
assert.equal(overview.json.workspaces[0].artifactSessionCount, 1)
assert.equal(overview.json.workspaces[0].containsSession, true)

const detail = await call('GET', '/workspace?id=ws:w1&fresh=1')
assert.equal(detail.status, 200)
assert.equal(detail.json.workspace.sessions.length, 1)
assert.equal(detail.json.workspace.sessions[0].artifacts.length, 1)

const open = await call('POST', '/open', { sessionId: 's1', path: existingFile, action: 'open' })
assert.equal(open.status, 200)
assert.deepEqual(opened[0], { path: existingFile, action: 'open' })

// The session cache is still warm; deleting the file must make the next open fail cleanly.
fs.rmSync(existingFile)
const goneAfterCache = await call('POST', '/open', { sessionId: 's1', path: existingFile, action: 'open' })
assert.equal(goneAfterCache.status, 404)
assert.equal(goneAfterCache.json.error, 'artifact_not_found')

const denied = await call('POST', '/open', { sessionId: 's1', path: path.join(tempDir, 'other.js'), action: 'open' })
assert.equal(denied.status, 404)
assert.equal(denied.json.error, 'artifact_not_found')

const deleted = await call('POST', '/open', { sessionId: 's1', path: missingFile, action: 'open' })
assert.equal(deleted.status, 404)
assert.equal(deleted.json.error, 'artifact_not_found')

const missing = await call('GET', '/session')
assert.equal(missing.status, 400)
assert.equal(missing.json.error, 'missing_session_id')

const notFound = await call('GET', '/nope')
assert.equal(notFound.status, 404)

for (const cleanup of cleanups) cleanup()
fs.rmSync(tempDir, { recursive: true, force: true })
assert.equal(disposed, true)
console.log('host.test: OK', { files: summary.json.session.summary.fileCount, workspaces: overview.json.workspaces.length })
