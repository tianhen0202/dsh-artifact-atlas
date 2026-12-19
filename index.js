/**
 * Host half of the Artifact Atlas plugin.
 *
 * Read-mostly: it indexes the existing append-only DSH session logs (via sessionQuery) and
 * serves them to the client. No data files are created by this plugin.
 * The only side effect is POST /open, which asks DSH's desktopFiles service to open a file
 * that is already listed as an artifact of the given session.
 */
import path from 'node:path'
import fs from 'node:fs'
import { buildSessionArtifacts, EXTRACTION_METHODS } from './lib/extract.js'

export const name = 'dsh-artifact-atlas'
export const inject = ['webServer', 'sessionQuery']

const ROUTE_PREFIX = '/api/artifact-atlas'
const SESSION_TTL = 10_000
const WORKSPACE_TTL = 20_000

function pathKey(p) {
  const normalized = path.normalize(p)
  return process.platform === 'win32' ? normalized.toLowerCase() : normalized
}

function samePath(a, b) {
  if (!a || !b) return false
  try { return pathKey(a) === pathKey(b) } catch { return false }
}

function virtualIdForCwd(cwd) {
  const key = cwd ? pathKey(cwd) : 'unknown'
  return `cwd-${Buffer.from(key, 'utf8').toString('base64url')}`
}

async function readBody(req, limit = 1_000_000) {
  return await new Promise((resolve, reject) => {
    const chunks = []
    let size = 0
    req.on('data', (chunk) => {
      size += chunk.length
      if (size > limit) {
        reject(new Error('request body too large'))
        req.destroy()
        return
      }
      chunks.push(chunk)
    })
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')))
    req.on('error', reject)
  })
}

async function readJson(req) {
  const raw = await readBody(req)
  if (!raw.trim()) return {}
  try { return JSON.parse(raw) } catch { throw new Error('invalid JSON body') }
}

function sendJson(res, status, value) {
  const body = JSON.stringify(value)
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'content-length': Buffer.byteLength(body),
  })
  res.end(body)
}

function existingArtifacts(artifacts) {
  return (artifacts || []).filter((artifact) => {
    if (!artifact || typeof artifact.path !== 'string' || !artifact.path) return false
    try {
      return fs.statSync(artifact.path).isFile()
    } catch {
      // A file created earlier in the conversation may have been moved or
      // deleted. Keep the conversation usable and list only files that can
      // actually be opened right now.
      return false
    }
  })
}

function summarizeArtifacts(artifacts) {
  return {
    fileCount: artifacts.length,
    createdFileCount: artifacts.filter((a) => a.origin === 'created').length,
    updatedFileCount: artifacts.filter((a) => a.origin === 'updated').length,
    presentedFileCount: artifacts.filter((a) => a.presented).length,
    operationCount: artifacts.reduce((n, a) => n + a.operationCount, 0),
  }
}

export function apply(ctx) {
  const sessionCache = new Map()
  let workspaceCache = null

  function getSessionData(sessionId, fresh = false) {
    const now = Date.now()
    if (!fresh) {
      const hit = sessionCache.get(sessionId)
      if (hit && now - hit.at < SESSION_TTL) return Promise.resolve(hit.data)
    }
    const pending = Promise.resolve().then(async () => {
      const snapshot = await ctx.sessionQuery.readSession(sessionId)
      const data = buildSessionArtifacts(snapshot)
      const existing = existingArtifacts(data.artifacts)
      if (existing.length !== data.artifacts.length) {
        data.artifacts = existing
        data.summary = summarizeArtifacts(existing)
      }
      if (!data.id) data.id = sessionId
      sessionCache.set(sessionId, { at: Date.now(), data })
      return data
    })
    return pending
  }

  function getRegistryWorkspaces() {
    const registry = ctx.get('workspaceRegistry')
    if (!registry || typeof registry.list !== 'function') return Promise.resolve([])
    return Promise.resolve(registry.list()).catch(() => [])
  }

  function decorateSession(session, workspaceRef) {
    return {
      id: session.id,
      title: session.title,
      cwd: session.cwd,
      createdAt: session.createdAt,
      updatedAt: session.updatedAt,
      eventCount: session.eventCount,
      summary: session.summary,
      workspace: workspaceRef || null,
      artifacts: session.artifacts.map((artifact) => ({
        ...artifact,
        sessionId: session.id,
        sessionTitle: session.title,
        sessionCwd: session.cwd,
      })),
      methods: EXTRACTION_METHODS,
    }
  }

  function workspaceRefFor(session, registryWorkspaces) {
    const cwd = session.cwd || ''
    const bySession = registryWorkspaces.find((w) => Array.isArray(w.sessionIds) && w.sessionIds.includes(session.id))
    const byPath = registryWorkspaces.find((w) => samePath(w.path, cwd))
    const workspace = bySession || byPath
    if (workspace) {
      return {
        id: `ws:${workspace.id}`,
        title: workspace.title || (workspace.path ? path.basename(workspace.path) : '工作区'),
        path: workspace.path || '',
        isVirtual: false,
      }
    }
    if (!cwd) return { id: virtualIdForCwd(''), title: '未知工作区', path: '', isVirtual: true }
    return { id: virtualIdForCwd(cwd), title: path.basename(cwd) || cwd, path: cwd, isVirtual: true }
  }

  async function collectWorkspaces({ fresh = false, currentSessionId = '' } = {}) {
    const now = Date.now()
    const withCurrent = (data) => (
      currentSessionId
        ? {
            ...data,
            workspaces: data.workspaces.map((workspace) => ({
              ...workspace,
              containsSession: Array.isArray(workspace.sessionIds) && workspace.sessionIds.includes(currentSessionId),
            })),
          }
        : data
    )
    if (!fresh && workspaceCache && now - workspaceCache.at < WORKSPACE_TTL) return withCurrent(workspaceCache.data)

    const registryWorkspaces = await getRegistryWorkspaces()
    const records = await ctx.sessionQuery.listSessions()
    const details = new Map()
    const errors = []

    const ids = []
    for (const record of records) {
      const id = record?.header?.id
      if (id && !ids.includes(id)) ids.push(id)
    }

    // Fetch session data with a small worker pool so one big profile does not issue hundreds of
    // simultaneous reads.
    let cursor = 0
    async function worker() {
      while (cursor < ids.length) {
        const id = ids[cursor++]
        try {
          details.set(id, await getSessionData(id, fresh))
        } catch (error) {
          errors.push({ sessionId: id, message: String(error?.message || error) })
        }
      }
    }
    await Promise.all(Array.from({ length: Math.min(4, Math.max(1, ids.length)) }, () => worker()))

    const buckets = new Map()
    for (const w of registryWorkspaces) {
      const bucket = {
        id: `ws:${w.id}`,
        registryId: w.id,
        title: w.title || (w.path ? path.basename(w.path) : '工作区'),
        path: w.path || '',
        isVirtual: false,
        explicitIds: new Set(Array.isArray(w.sessionIds) ? w.sessionIds : []),
        sessionIds: new Set(Array.isArray(w.sessionIds) ? w.sessionIds : []),
        updatedAt: typeof w.updatedAt === 'number' ? w.updatedAt : 0,
      }
      buckets.set(bucket.id, bucket)
    }

    const bucketByPath = new Map()
    for (const bucket of buckets.values()) {
      if (bucket.path) bucketByPath.set(pathKey(bucket.path), bucket)
    }

    for (const record of records) {
      const id = record?.header?.id
      if (!id) continue
      const data = details.get(id)
      const cwd = data?.cwd || record?.header?.cwd || ''
      let bucket = null
      for (const candidate of buckets.values()) {
        if (candidate.explicitIds.has(id)) { bucket = candidate; break }
      }
      if (!bucket && cwd) bucket = bucketByPath.get(pathKey(cwd)) || null
      if (!bucket) {
        const key = virtualIdForCwd(cwd)
        bucket = buckets.get(key)
        if (!bucket) {
          bucket = {
            id: key,
            registryId: null,
            title: cwd ? (path.basename(cwd) || cwd) : '未知工作区',
            path: cwd,
            isVirtual: true,
            explicitIds: new Set(),
            sessionIds: new Set(),
            updatedAt: 0,
          }
          buckets.set(key, bucket)
          if (cwd) bucketByPath.set(pathKey(cwd), bucket)
        }
      }
      bucket.sessionIds.add(id)
    }

    const workspaces = []
    for (const bucket of buckets.values()) {
      const sessionIds = [...bucket.sessionIds]
      const sessions = sessionIds.map((id) => details.get(id)).filter(Boolean)
      const union = new Map()
      let artifactSessionCount = 0
      let updatedAt = bucket.updatedAt
      for (const session of sessions) {
        if (session.artifacts.length > 0) artifactSessionCount += 1
        if (session.updatedAt) updatedAt = Math.max(updatedAt, session.updatedAt)
        for (const artifact of session.artifacts) {
          const key = pathKey(artifact.path)
          const previous = union.get(key)
          if (!previous || (previous.origin !== 'created' && artifact.origin === 'created')) union.set(key, artifact)
        }
      }
      const unionArtifacts = [...union.values()]
      workspaces.push({
        id: bucket.id,
        title: bucket.title,
        path: bucket.path,
        isVirtual: bucket.isVirtual,
        fileCount: unionArtifacts.length,
        createdFileCount: unionArtifacts.filter((a) => a.origin === 'created').length,
        artifactSessionCount,
        sessionCount: sessionIds.length,
        sessionIds,
        updatedAt: updatedAt || 0,
        containsSession: currentSessionId ? sessionIds.includes(currentSessionId) : false,
      })
    }

    workspaces.sort((a, b) => {
      if ((a.fileCount > 0) !== (b.fileCount > 0)) return a.fileCount > 0 ? -1 : 1
      if (b.fileCount !== a.fileCount) return b.fileCount - a.fileCount
      if ((b.updatedAt || 0) !== (a.updatedAt || 0)) return (b.updatedAt || 0) - (a.updatedAt || 0)
      return a.title.localeCompare(b.title)
    })

    const data = { workspaces, errors, methods: EXTRACTION_METHODS }
    workspaceCache = { at: Date.now(), data }
    return withCurrent(data)
  }

  async function buildWorkspaceDetail(workspaceId, { fresh = false } = {}) {
    const overview = await collectWorkspaces({ fresh })
    const workspace = overview.workspaces.find((w) => w.id === workspaceId)
    if (!workspace) return null
    const sessions = []
    for (const sessionId of workspace.sessionIds) {
      let data
      try {
        data = await getSessionData(sessionId, fresh)
      } catch {
        continue
      }
      if (!data || data.artifacts.length === 0) continue
      sessions.push(decorateSession(data, {
        id: workspace.id,
        title: workspace.title,
        path: workspace.path,
        isVirtual: workspace.isVirtual,
      }))
    }
    sessions.sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0))
    return {
      ...workspace,
      sessions,
      emptySessionCount: Math.max(0, workspace.sessionCount - sessions.length),
      methods: EXTRACTION_METHODS,
    }
  }

  async function handleRequest(req, res) {
    const url = new URL(req.url || '/', `http://${req.headers?.host || '127.0.0.1'}`)
    const subpath = url.pathname.startsWith(ROUTE_PREFIX) ? url.pathname.slice(ROUTE_PREFIX.length) : url.pathname
    const q = url.searchParams

    try {
      if (req.method === 'GET' && (subpath === '/session' || subpath === '/session/')) {
        const sessionId = q.get('id') || ''
        if (!sessionId) return sendJson(res, 400, { ok: false, error: 'missing_session_id' })
        const fresh = q.get('fresh') === '1'
        const data = await getSessionData(sessionId, fresh)
        const registryWorkspaces = await getRegistryWorkspaces()
        const decorated = decorateSession(data, workspaceRefFor(data, registryWorkspaces))
        if (q.get('summary') === '1') {
          return sendJson(res, 200, {
            ok: true,
            session: {
              id: decorated.id,
              title: decorated.title,
              cwd: decorated.cwd,
              workspace: decorated.workspace,
              summary: decorated.summary,
              updatedAt: decorated.updatedAt,
            },
          })
        }
        return sendJson(res, 200, { ok: true, session: decorated })
      }

      if (req.method === 'GET' && (subpath === '/workspaces' || subpath === '/workspaces/')) {
        const overview = await collectWorkspaces({
          fresh: q.get('fresh') === '1',
          currentSessionId: q.get('currentSessionId') || '',
        })
        return sendJson(res, 200, { ok: true, ...overview })
      }

      if (req.method === 'GET' && (subpath === '/workspace' || subpath === '/workspace/')) {
        const workspaceId = q.get('id') || ''
        if (!workspaceId) return sendJson(res, 400, { ok: false, error: 'missing_workspace_id' })
        const detail = await buildWorkspaceDetail(workspaceId, { fresh: q.get('fresh') === '1' })
        if (!detail) return sendJson(res, 404, { ok: false, error: 'workspace_not_found' })
        return sendJson(res, 200, { ok: true, workspace: detail })
      }

      if (req.method === 'POST' && (subpath === '/open' || subpath === '/open/')) {
        const body = await readJson(req)
        const sessionId = typeof body.sessionId === 'string' ? body.sessionId : ''
        const target = typeof body.path === 'string' ? body.path : ''
        const action = body.action === 'reveal' ? 'reveal' : 'open'
        if (!sessionId) return sendJson(res, 400, { ok: false, error: 'missing_session_id' })
        if (!target) return sendJson(res, 400, { ok: false, error: 'missing_path' })
        let data = await getSessionData(sessionId, false)
        let artifact = data.artifacts.find((a) => samePath(a.path, target))
        if (!artifact) {
          // The client may be looking at a file created after the cached snapshot was taken.
          data = await getSessionData(sessionId, true)
          artifact = data.artifacts.find((a) => samePath(a.path, target))
        }
        if (!artifact) return sendJson(res, 404, { ok: false, error: 'artifact_not_found' })

        // The cache can be a few seconds old. Do not ask the desktop to open a
        // path that has disappeared since the snapshot was taken.
        let stillExists = false
        try { stillExists = fs.statSync(artifact.path).isFile() } catch { stillExists = false }
        if (!stillExists) {
          data = await getSessionData(sessionId, true)
          artifact = data.artifacts.find((a) => samePath(a.path, target))
          if (!artifact) return sendJson(res, 404, { ok: false, error: 'artifact_not_found' })
        }

        const desktopFiles = ctx.get('desktopFiles')
        let canOpen = false
        try { canOpen = Boolean(desktopFiles && typeof desktopFiles.open === 'function' && desktopFiles.canOpen?.()) } catch { canOpen = false }
        if (!canOpen) {
          return sendJson(res, 501, {
            ok: false,
            error: 'desktop_open_unavailable',
            message: '当前 DSH 运行环境没有提供系统文件打开服务（desktopFiles）。',
          })
        }
        await desktopFiles.open({ path: artifact.path, action }, AbortSignal.timeout(20_000))
        return sendJson(res, 200, { ok: true, path: artifact.path, action })
      }

      return sendJson(res, 404, { ok: false, error: 'not_found' })
    } catch (error) {
      const message = String(error?.message || error)
      const status = /not found|no such session|ENOENT/i.test(message) ? 404 : 500
      return sendJson(res, status, { ok: false, error: 'request_failed', message })
    }
  }

  // Exact routes are used instead of one prefix route so this plugin cannot
  // collide with a stale prefix left behind by an earlier in-place reload.
  // The exact table wins over the prefix table; the shared handler still
  // derives the endpoint from the request pathname.
  const disposeRoutes = ['/session', '/workspaces', '/workspace', '/open'].map((endpoint) =>
    ctx.webServer.register({
      kind: 'exact',
      path: `${ROUTE_PREFIX}${endpoint}`,
      handler: handleRequest,
    }),
  )
  ctx.effect(() => () => {
    for (const disposeRoute of disposeRoutes) {
      try { disposeRoute() } catch { /* route already removed */ }
    }
  })
}
