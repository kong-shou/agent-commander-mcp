/**
 * dsh-commander-bridge — a tiny loopback HTTP control plane that runs inside
 * the DeepSeek Harness desktop profile (same instance 小鲸鱼 normally uses).
 *
 * It exposes the host's own services (modeled on how dsh-webchat drives DSH):
 *   GET  /health
 *   GET  /state?sessionId=              running + last assistant reply + model
 *   POST /send                          { sessionId, text, mode? } /compact 等斜杠命令自动分流
 *   POST /abort                         { sessionId }
 *   GET  /models?sessionId=             模型目录 + 当前选择
 *   POST /model                         { sessionId, provider, model, reasoningEffort? }
 *   GET  /workspaces
 *   POST /workspace/create              { path, title? }
 *   POST /session/create                { cwd? | workspaceId?, agentPreset?, title?, provider?, model?, reasoningEffort? }
 *   GET  /commands?sessionId=           斜杠命令 + ~/.dsh/skills 技能
 *   GET  /subagent                       { enabled, maxDepth, maxActiveSubagents, ns, revision }
 *   POST /subagent                      { enabled?, maxDepth?, maxActiveSubagents? }
 *
 * Listens on 127.0.0.1 only. Writes a descriptor (port/pid, no secret) to
 * $DSH_HOME/commander-bridge.json and ~/.dsh/commander-bridge.json.
 * Nothing here runs until the DSH desktop app restarts with this plugin loaded.
 */
import http from 'node:http'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import crypto from 'node:crypto'
import { createRequire } from 'node:module'
import { pathToFileURL } from 'node:url'
import { fileURLToPath } from 'node:url'

export const name = 'commander-bridge'
export const inject = ['sessions', 'sessionController', 'workspaceRegistry', 'commands', 'agents', 'settings', 'llm', 'agentDefaultModel', 'subagents', 'sessionTitle', 'agentPresets', 'hmr']

const VERSION = '1.1.3'
const DEFAULT_PORT = 8788
const HOME = process.env.DSH_HOME || path.join(os.homedir(), '.dsh')
const DESCRIPTOR_FILES = [
  path.join(HOME, 'commander-bridge.json'),
  path.join(os.homedir(), '.dsh', 'commander-bridge.json'),
]

const state = {
  ctx: null,
  server: null,
  port: 0,
  startedAt: 0,
  lastReply: new Map(),
  lastTurnStart: new Map(),
  lastTurnEnd: new Map(),
  turnEndReason: new Map(),
  lastRequestId: new Map(),
  turnRequestId: new Map(),
  turnId: new Map(),
  errors: new Map(),
  permissionPresets: null,
}

function svc(ctx, key) {
  try {
    const direct = ctx?.[key] || ctx?.get?.(key)
    if (direct) return direct
  } catch {}
  if (key === 'permissionPresets' && state.permissionPresets) return state.permissionPresets
  return null
}

function sendJson(res, code, obj) {
  if (res.writableEnded) return
  const text = JSON.stringify(obj)
  res.writeHead(code, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
  res.end(text)
}

async function readJson(req) {
  const chunks = []
  for await (const c of req) chunks.push(c)
  try { return JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}') } catch { return {} }
}

function errText(err) {
  return String(err?.message || err || 'unknown error')
}

/** Canonicalize permission preset aliases (full/all/完全权限 → danger-full-access, etc.). */
export function normalizePermission(value) {
  const raw = String(value ?? '').trim()
  if (!raw) return ''
  const key = raw.toLowerCase()
  switch (key) {
    case 'full':
    case 'all':
    case '完全权限':
    case 'danger-full-access':
      return 'danger-full-access'
    case 'workspace':
    case 'workspace-write':
      return 'workspace-write'
    case 'readonly':
    case 'read-only':
      return 'read-only'
    case 'auto':
      return 'auto'
    case 'default':
      return 'default'
    default:
      return key
  }
}

function permissionValue(value) {
  if (value === null || value === undefined) return null
  if (typeof value === 'string') return normalizePermission(value) || null
  if (typeof value === 'object') {
    for (const field of [value.current, value.preset, value.id, value.name, value.key, value.value, value.slug]) {
      if (field === undefined || field === null) continue
      const name = permissionValue(field)
      if (name) return name
    }
  }
  return null
}

async function readPermissionCatalog(pp) {
  if (!pp || typeof pp.catalog !== 'function') return []
  try {
    const cat = await pp.catalog()
    let list = []
    if (Array.isArray(cat)) list = cat
    else if (Array.isArray(cat?.presets)) list = cat.presets
    else if (Array.isArray(cat?.options)) list = cat.options
    else if (Array.isArray(cat?.items)) list = cat.items
    else if (cat && typeof cat === 'object') list = Object.values(cat)
    const names = []
    for (const item of list) {
      const name = permissionValue(item)
      if (name && !names.includes(name)) names.push(name)
    }
    return names
  } catch {
    return []
  }
}

function readDefaultPreset(pp) {
  if (!pp) return null
  try {
    const raw = typeof pp.defaultPreset === 'function' ? pp.defaultPreset() : pp.defaultPreset
    return permissionValue(raw)
  } catch {
    return null
  }
}

async function readCurrentFromPresets(pp, targets) {
  if (!pp || typeof pp.current !== 'function') return null
  const tried = new Set()
  for (const target of targets) {
    if (target === undefined || target === null || tried.has(target)) continue
    tried.add(target)
    try {
      const raw = await pp.current(target)
      const name = permissionValue(raw)
      if (name) return name
    } catch {}
  }
  return null
}

function commandResultText(payload) {
  if (payload === null || payload === undefined) return ''
  if (typeof payload === 'string') return payload
  if (typeof payload !== 'object') return String(payload)
  if (typeof payload.text === 'string') return payload.text
  if (typeof payload.message === 'string') return payload.message
  if (typeof payload.output === 'string') return payload.output
  if (typeof payload.content === 'string') return payload.content
  if (Array.isArray(payload.content)) {
    return payload.content.map((c) => (typeof c === 'string' ? c : c?.text || '')).join('\n')
  }
  if (payload.result !== undefined) return commandResultText(payload.result)
  if (payload.data !== undefined) return commandResultText(payload.data)
  return ''
}

function parsePermissionText(text) {
  const raw = String(text || '')
  let current = null
  const patterns = [
    /current\s+preset(?:\s+is)?\s*[:：=]?\s*([A-Za-z0-9_-]+)/i,
    /current\s*[:：=]\s*([A-Za-z0-9_-]+)/i,
    /(?:当前预设|当前权限|预设|权限)[^\n:：=]*[:：=]\s*([A-Za-z0-9_-]+)/i,
    /(?:preset|permission)\s*[:：=]\s*([A-Za-z0-9_-]+)/i,
  ]
  for (const re of patterns) {
    const match = raw.match(re)
    if (match) {
      current = normalizePermission(match[1])
      break
    }
  }
  let options = []
  const available = raw.match(/(?:available|可选|选项)\s*[:：]\s*([^)\]\n]+)/i)
  if (available) {
    options = available[1]
      .split(/[,，|/\s]+/)
      .map((s) => normalizePermission(s.trim()))
      .filter(Boolean)
  }
  if (!options.length) {
    const paren = raw.match(/\(([^)]+)\)/)
    if (paren && /read-only|workspace-write|danger-full-access|auto/i.test(paren[1])) {
      options = paren[1]
        .split(/[,，|/\s]+/)
        .map((s) => normalizePermission(s.trim()))
        .filter(Boolean)
    }
  }
  options = [...new Set(options)]
  let defaultPreset = null
  const def = raw.match(/default(?:\s+preset)?\s*[:：=]\s*([A-Za-z0-9_-]+)/i)
  if (def) defaultPreset = normalizePermission(def[1])
  return { current, options, defaultPreset }
}

async function executePermissionCommand(ctx, agent, line) {
  const commands = svc(ctx, 'commands')
  if (!commands || typeof commands.execute !== 'function') throw new Error('commands service unavailable')
  const exec = await commands.execute(agent, line, [], AbortSignal.timeout(120000))
  if (!exec) throw new Error('unknown_command')
  if (exec.result && exec.result.kind === 'error') {
    throw new Error(commandResultText(exec) || 'permission command failed')
  }
  return commandResultText(exec)
}

function permissionTargets(agent, sessionId) {
  const targets = []
  if (agent) {
    targets.push(agent)
    if (agent.session) targets.push(agent.session)
  }
  targets.push(sessionId)
  return targets
}

async function setPermissionForSession(ctx, sessionId, permissionValueRaw) {
  const preset = normalizePermission(permissionValueRaw)
  if (!preset || preset === 'default') return { current: preset || null, skipped: true }
  const agent = await resolveLiveAgent(ctx, sessionId)
  const pp = svc(ctx, 'permissionPresets')
  const targets = permissionTargets(agent, sessionId)
  if (pp && typeof pp.set === 'function') {
    let setOk = false
    for (const target of targets) {
      try {
        const result = await pp.set(target, preset)
        if (result !== false) {
          setOk = true
          break
        }
      } catch {}
    }
    if (setOk) {
      const current = (await readCurrentFromPresets(pp, targets)) || preset
      return { current }
    }
  }
  const text = await executePermissionCommand(ctx, agent, `/permission ${preset}`)
  const parsed = parsePermissionText(text)
  return { current: parsed.current || preset }
}

function isAbortMarked(value) {
  return Boolean(
    value &&
      typeof value === 'object' &&
      (value.interrupted === true || value.aborted === true || value.cancelled === true || value.canceled === true)
  )
}

/** Extract final assistant text / reasoning from an assistant/message payload (same shape dsh-webchat uses). */
function extractReply(data) {
  if (isAbortMarked(data) || isAbortMarked(data?.message)) return null
  const msg = data?.message
  if (!msg || typeof msg !== 'object') return null
  if (msg.role && String(msg.role) !== 'assistant') return null
  const blocks = Array.isArray(msg.content) ? msg.content : []
  if (!blocks.length) return null
  const tooling = blocks.some((b) => b && /tool/i.test(String(b.type || '')))
  const text = blocks
    .filter((b) => b && String(b.type) === 'text' && typeof b.text === 'string')
    .map((b) => b.text)
    .join('')
    .trim()
  if (!text) return tooling ? { toolOnly: true } : null
  return { text, tooling }
}

function eventData(event) {
  return event && event.data && typeof event.data === 'object' ? event.data : {}
}

function pickRequestId(event) {
  const d = eventData(event)
  const v = d.requestId ?? d.request?.id ?? d.turn?.requestId ?? event?.requestId ?? null
  return v === null || v === undefined || String(v).trim() === '' ? null : String(v)
}

function pickTurnId(event) {
  const d = eventData(event)
  const turn = d.turn
  const v =
    d.turnId ??
    (turn && typeof turn === 'object' ? turn.id ?? turn.turnId : typeof turn === 'string' ? turn : null) ??
    event?.turnId ??
    null
  return v === null || v === undefined || String(v).trim() === '' ? null : String(v)
}

function pickTurnReason(event) {
  const d = eventData(event)
  return d.reason ?? (d.turn && typeof d.turn === 'object' ? d.turn.reason : null) ?? d.turnEnd?.reason ?? event?.reason ?? null
}

function recordTurnMeta(sid, event) {
  const requestId = pickRequestId(event)
  const turnId = pickTurnId(event)
  if (requestId) {
    state.lastRequestId.set(sid, requestId)
    state.turnRequestId.set(sid, requestId)
  }
  if (turnId) state.turnId.set(sid, turnId)
}

function normalizeTurnEndReason(raw) {
  let value = raw
  if (value && typeof value === 'object') {
    value = value.reason ?? value.kind ?? value.type ?? value.status ?? value.message ?? null
  }
  const key = String(value ?? '').trim().toLowerCase()
  if (!key) return null
  if (key === 'aborted' || key === 'cancelled' || key === 'canceled' || key === 'interrupted') return 'cancelled'
  if (key === 'blocked' || key === 'error' || key === 'failed') return 'error'
  return key
}

function handleEvent(session, event) {
  const sid = String(session?.id ?? session?.header?.id ?? '')
  if (!sid || !event) return
  const et = String(event.type || '')
  const now = Date.now()
  if (et === 'turn/start') {
    state.lastTurnStart.set(sid, now)
    state.lastReply.delete(sid)
    state.errors.delete(sid)
    state.turnEndReason.delete(sid)
    recordTurnMeta(sid, event)
  } else if (et === 'turn/end') {
    state.lastTurnEnd.set(sid, now)
    const reason = normalizeTurnEndReason(pickTurnReason(event))
    if (reason) state.turnEndReason.set(sid, reason)
    else state.turnEndReason.delete(sid)
    recordTurnMeta(sid, event)
    if (reason === 'error') {
      const d = eventData(event)
      const message =
        d.error?.message ||
        (typeof d.error === 'string' ? d.error : null) ||
        d.message ||
        (d.reason && typeof d.reason === 'object' ? d.reason.message : null) ||
        'turn ended with error'
      state.errors.set(sid, String(message))
    }
  } else if (et === 'assistant/message') {
    if (isAbortMarked(event)) return
    const got = extractReply(event.data)
    if (got && !got.toolOnly && got.text) state.lastReply.set(sid, { text: got.text, at: now })
  } else if (et === 'agent/error') {
    const d = event.data || {}
    state.errors.set(sid, String(d.error?.message || d.error || d.message || 'agent error'))
  }
}

function parseModelRef(value) {
  if (value === null || value === undefined) return null
  if (typeof value === 'string') {
    let s = value.trim()
    if (!s) return null
    let effort = null
    const pm = s.match(/^(.*?)\s*\(([^()]*)\)\s*$/)
    if (pm && pm[1].trim()) {
      s = pm[1].trim()
      effort = pm[2].trim() || null
    }
    const slash = s.indexOf('/')
    if (slash > 0) {
      const provider = s.slice(0, slash).trim()
      const model = s.slice(slash + 1).trim()
      if (provider && model) {
        return { provider, model, ...(effort ? { reasoningEffort: effort } : {}) }
      }
    }
    return { provider: null, model: s, ...(effort ? { reasoningEffort: effort } : {}) }
  }
  if (typeof value !== 'object') return null
  if (
    value.selected !== undefined &&
    value.provider === undefined &&
    value.providerId === undefined &&
    value.model === undefined &&
    value.modelId === undefined
  ) {
    return parseModelRef(value.selected)
  }
  const provider = value.provider ?? value.providerId ?? value.providerID ?? null
  const model = value.model ?? value.modelId ?? value.modelID ?? value.id ?? null
  if (provider === null && model === null) return null
  const effort = value.reasoningEffort ?? value.reasoning_effort ?? value.effort ?? null
  return {
    provider: provider !== null && provider !== undefined ? String(provider).trim() : null,
    model: model !== null && model !== undefined ? String(model).trim() : null,
    ...(effort !== null && effort !== undefined && String(effort).trim() !== ''
      ? { reasoningEffort: String(effort).trim() }
      : {}),
  }
}

function sameModelSelection(actual, want) {
  if (!actual || !actual.provider || !actual.model) return false
  if (actual.provider !== want.provider || actual.model !== want.model) return false
  if (want.reasoningEffort && String(actual.reasoningEffort || '') !== String(want.reasoningEffort)) return false
  return true
}

function formatModelRefText(ref) {
  if (!ref) return '(none)'
  const base = ref.provider && ref.model ? `${ref.provider}/${ref.model}` : ref.model || ref.provider || '(none)'
  return ref.reasoningEffort ? `${base} (${ref.reasoningEffort})` : base
}

function resolveActualModel(ctx, sessionId, rawSelected) {
  const actual = parseModelRef(rawSelected)
  const fallback = parseModelRef(modelOf(ctx, sessionId))
  if (!actual) return fallback
  if (fallback) {
    if (!actual.provider) actual.provider = fallback.provider
    if (!actual.model) actual.model = fallback.model
    if (!actual.reasoningEffort && fallback.reasoningEffort) actual.reasoningEffort = fallback.reasoningEffort
  }
  return actual
}

function modelOf(ctx, sid) {
  try {
    const agents = svc(ctx, 'agents')
    const agent = agents?.get?.(sid)
    const cur = agent?.model?.current?.()
    if (cur && cur.provider && cur.model) {
      const out = { provider: cur.provider, model: cur.model }
      if (cur.reasoningEffort) out.reasoningEffort = cur.reasoningEffort
      return out
    }
  } catch {}
  try {
    const def = svc(ctx, 'agentDefaultModel')?.currentSelection?.()
    if (def && def.provider && def.model) {
      const out = { provider: def.provider, model: def.model }
      if (def.reasoningEffort) out.reasoningEffort = def.reasoningEffort
      return out
    }
  } catch {}
  return null
}

async function buildModelCatalog(ctx) {
  const sc = svc(ctx, 'sessionController')
  if (typeof sc?.modelCatalog === 'function') {
    const cat = await sc.modelCatalog()
    if (cat && Array.isArray(cat.groups)) return cat
  }
  const rs = svc(ctx, 'remote')?.session
  if (typeof rs?.modelCatalog === 'function') {
    const cat = await rs.modelCatalog()
    if (cat && Array.isArray(cat.groups)) return cat
  }
  const llm = svc(ctx, 'llm')
  if (!llm || typeof llm.listProviders !== 'function' || typeof llm.listModels !== 'function') {
    return { default: svc(ctx, 'agentDefaultModel')?.currentSelection?.() ?? null, groups: [], failures: [], fallback: true }
  }
  const providers = llm.listProviders() || []
  const items = await Promise.all(providers.map(async (provider) => {
    try {
      const models = (await llm.listModels(provider.id)) || []
      const entries = await Promise.all(models.map(async (model) => {
        let reasoning
        if (typeof llm.resolveModelInfo === 'function') {
          try {
            const resolved = await llm.resolveModelInfo(provider.id, model.id)
            if (resolved?.reasoning && Array.isArray(resolved.reasoning.efforts)) {
              reasoning = {
                efforts: resolved.reasoning.efforts.map((ef) => ({
                  id: ef.id,
                  name: ef.name,
                  ...(ef.description === undefined ? {} : { description: ef.description }),
                })),
                ...(resolved.reasoning.defaultEffort === undefined ? {} : { defaultEffort: resolved.reasoning.defaultEffort }),
              }
            }
          } catch {}
        }
        return {
          id: model.id,
          name: model.name || model.id,
          ...(model.description === undefined ? {} : { description: model.description }),
          ...(reasoning === undefined ? {} : { reasoning }),
          ...(model.badge === undefined ? {} : { badge: model.badge }),
        }
      }))
      return { kind: 'group', group: { id: provider.id, name: provider.name || provider.id, models: entries } }
    } catch (error) {
      return { kind: 'failure', failure: { id: provider.id, name: provider.name || provider.id, message: errText(error) } }
    }
  }))
  const groups = items.filter((x) => x.kind === 'group' && x.group.models.length > 0).map((x) => x.group)
  const failures = items.filter((x) => x.kind === 'failure').map((x) => x.failure)
  let defSel = null
  try { defSel = svc(ctx, 'agentDefaultModel')?.currentSelection?.() ?? null } catch {}
  return { default: defSel, routableProviders: groups.map((g) => g.id), groups, failures }
}

async function selectModel(ctx, want) {
  const sc = svc(ctx, 'sessionController')
  if (typeof sc?.selectModel === 'function') return await sc.selectModel(want)
  const rs = svc(ctx, 'remote')?.session
  if (typeof rs?.selectModel === 'function') return await rs.selectModel(want)
  throw new Error('当前 DSH 不支持切换模型')
}

function listWorkspaces(ctx) {
  const reg = svc(ctx, 'workspaceRegistry')
  if (!reg) return { workspaces: [], ready: false }
  try {
    const workspaces = (reg.list() || []).map((w) => ({
      id: String(w.id),
      title: String(w.title || ''),
      path: String(w.path || ''),
      createdAt: w.createdAt || '',
      updatedAt: w.updatedAt || '',
      sessionIds: Array.isArray(w.sessionIds) ? w.sessionIds.map(String) : [],
    }))
    return { workspaces, ready: true }
  } catch (e) {
    return { workspaces: [], ready: false, error: errText(e) }
  }
}

function listSkills() {
  const skills = []
  try {
    const sdir = path.join(HOME, 'skills')
    if (fs.existsSync(sdir)) {
      for (const entry of fs.readdirSync(sdir, { withFileTypes: true })) {
        if (!entry.isDirectory()) continue
        const mdPath = path.join(sdir, entry.name, 'SKILL.md')
        if (!fs.existsSync(mdPath)) continue
        const raw = fs.readFileSync(mdPath, 'utf8').slice(0, 4096)
        let skillName = entry.name
        let desc = ''
        const fm = raw.match(/^---\r?\n([\s\S]*?)\r?\n---/)
        if (fm) {
          const nm = fm[1].match(/^name:\s*(.+)$/m)
          const dm = fm[1].match(/^description:\s*(.+)$/m)
          if (nm) skillName = nm[1].trim().replace(/^['"]|['"]$/g, '')
          if (dm) desc = dm[1].trim().replace(/^['"]|['"]$/g, '')
        }
        skills.push({ name: skillName, desc: desc || ('调用 ' + skillName + ' 技能') })
      }
    }
  } catch {}
  return skills
}

function findSubagentForm(ctx) {
  const settings = svc(ctx, 'settings')
  if (!settings || typeof settings.describe !== 'function') return null
  let forms = []
  try { forms = settings.describe() || [] } catch { return null }
  return forms.find((f) => f && f.value && Object.prototype.hasOwnProperty.call(f.value, 'maxDepth') && Object.prototype.hasOwnProperty.call(f.value, 'maxActiveSubagents')) || null
}

function isCommandLine(text) {
  return /^\/[a-z0-9_-]+(?:\s|$)/.test(String(text || '').trim())
}

/**
 * If this HTTP server was started during an in-process HMR plugin reload, every
 * request handler inherits HMR's AsyncLocalStorage marker. Settings writes call
 * configEditor → hmr.runExclusive, which rejects nested transactions. Hop out
 * of that inherited context (the same hmr.executing.exit trick dsh-hmr uses
 * for its own watchers) before mutating settings.
 */
async function runOutsideHmr(ctx, fn) {
  const hmr = svc(ctx, 'hmr')
  if (hmr?.executing && typeof hmr.executing.exit === 'function') {
    return await hmr.executing.exit(fn)
  }
  return await fn()
}

function timeZone() {
  try { return Intl.DateTimeFormat().resolvedOptions().timeZone } catch { return undefined }
}

async function resolveLiveAgent(ctx, sessionId) {
  const sc = svc(ctx, 'sessionController')
  if (!sc || typeof sc.resolveAgent !== 'function') throw new Error('sessionController.resolveAgent unavailable')
  const found = await sc.resolveAgent(sessionId)
  if (!found) throw new Error('session not found')
  if (found.error) throw new Error(found.error.message || String(found.error))
  if (!found.agent) throw new Error('session could not be resumed')
  return found.agent
}

async function handle(req, res) {
  const ctx = state.ctx
  const url = new URL(req.url || '/', 'http://127.0.0.1')
  const p = url.pathname
  const method = req.method || 'GET'
  const sc = svc(ctx, 'sessionController')

  if (method === 'GET' && p === '/health') {
    return sendJson(res, 200, { ok: true, name: 'dsh-commander-bridge', version: VERSION, pid: process.pid, port: state.port, dshHome: HOME, startedAt: state.startedAt })
  }

  if (method === 'GET' && p === '/state') {
    const sessionId = String(url.searchParams.get('sessionId') || '').trim()
    if (!sessionId) return sendJson(res, 400, { ok: false, error: 'missing sessionId' })
    let st
    try { st = await sc.state({ sessionId }, AbortSignal.timeout(8000)) } catch (e) { return sendJson(res, 404, { ok: false, error: errText(e) }) }
    return sendJson(res, 200, {
      ok: true,
      sessionId,
      running: !!st?.running,
      active: !!st?.active,
      queue: st?.queue ?? null,
      pendingInput: st?.pendingInput ?? [],
      cursor: st?.cursor ?? null,
      lastReply: state.lastReply.get(sessionId) || null,
      lastTurnStartAt: state.lastTurnStart.get(sessionId) || null,
      lastTurnEndAt: state.lastTurnEnd.get(sessionId) || null,
      turnEndReason: state.turnEndReason.get(sessionId) || null,
      requestId: state.lastRequestId.get(sessionId) || null,
      turnRequestId: state.turnRequestId.get(sessionId) || null,
      turnId: state.turnId.get(sessionId) || null,
      error: state.errors.get(sessionId) || null,
      model: modelOf(ctx, sessionId),
    })
  }

  if (method === 'GET' && p === '/models') {
    const sid = String(url.searchParams.get('sessionId') || '').trim()
    try {
      const cat = await buildModelCatalog(ctx)
      return sendJson(res, 200, { ok: true, default: cat.default ?? null, groups: cat.groups || [], failures: cat.failures || [], selected: (sid && modelOf(ctx, sid)) || cat.default || null })
    } catch (e) {
      return sendJson(res, 500, { ok: false, error: errText(e), groups: [], selected: null })
    }
  }

  if (method === 'POST' && p === '/model') {
    const body = await readJson(req)
    const sessionId = String(body.sessionId || '').trim()
    const provider = String(body.provider || '').trim()
    const model = String(body.model || '').trim()
    if (!sessionId || !provider || !model) return sendJson(res, 400, { ok: false, error: 'missing sessionId/provider/model' })
    const want = { provider, model }
    if (body.reasoningEffort) want.reasoningEffort = String(body.reasoningEffort)
    try {
      const out = await selectModel(ctx, { sessionId, ...want })
      const rawSelected =
        (out && out.selected !== undefined && out.selected !== null ? out.selected : null) ||
        (out && out.provider && out.model ? out : null) ||
        modelOf(ctx, sessionId) ||
        null
      const actual = resolveActualModel(ctx, sessionId, rawSelected)
      if (!sameModelSelection(actual, want)) {
        return sendJson(res, 500, {
          ok: false,
          error: `model_selection_mismatch: requested ${formatModelRefText(want)}, got ${formatModelRefText(actual)}`,
          selected: actual || rawSelected || null,
          requested: want,
        })
      }
      return sendJson(res, 200, { ok: true, selected: actual })
    } catch (e) {
      return sendJson(res, 500, {
        ok: false,
        error: errText(e),
        selected: parseModelRef(modelOf(ctx, sessionId)) || null,
        requested: want,
      })
    }
  }

  if (method === 'GET' && p === '/workspaces') {
    return sendJson(res, 200, { ok: true, ...listWorkspaces(ctx) })
  }

  if (method === 'POST' && p === '/workspace/create') {
    const body = await readJson(req)
    const dir = String(body.path || '').trim()
    if (!dir) return sendJson(res, 400, { ok: false, error: 'missing path' })
    const reg = svc(ctx, 'workspaceRegistry')
    if (!reg) return sendJson(res, 501, { ok: false, error: 'workspaceRegistry unavailable' })
    try {
      const w = await reg.create(dir, body.title ? String(body.title).trim().slice(0, 60) : undefined)
      return sendJson(res, 200, { ok: true, workspace: { id: String(w.id), title: String(w.title || ''), path: String(w.path || dir) } })
    } catch (e) {
      return sendJson(res, 400, { ok: false, error: errText(e) })
    }
  }

  if (method === 'POST' && p === '/session/create') {
    const body = await readJson(req)
    try {
      const want = {}
      if (body.workspaceId) want.workspaceId = String(body.workspaceId)
      if (body.cwd) want.cwd = String(body.cwd)
      if (body.agentPreset) want.agentPreset = String(body.agentPreset)
      const created = await sc.create(want)
      const sessionId = String(created?.sessionId || created?.session?.id || '')
      if (!sessionId) throw new Error('session create returned no id')
      let cwd = want.cwd || null
      if (!cwd && want.workspaceId) {
        try {
          const reg = svc(ctx, 'workspaceRegistry')
          const workspaces = reg && typeof reg.list === 'function' ? reg.list() || [] : []
          const found = workspaces.find((w) => String(w?.id) === String(want.workspaceId))
          if (found && found.path) cwd = String(found.path)
        } catch {}
      }
      const warnings = []
      let selected = null
      let modelError = null
      const requestedProvider = String(body.provider || '').trim()
      const requestedModel = String(body.model || '').trim()
      if (requestedProvider && requestedModel) {
        const wantModel = { provider: requestedProvider, model: requestedModel }
        if (body.reasoningEffort) wantModel.reasoningEffort = String(body.reasoningEffort)
        try {
          const m = await selectModel(ctx, { sessionId, ...wantModel })
          const rawSelected =
            (m && m.selected !== undefined && m.selected !== null ? m.selected : null) ||
            (m && m.provider && m.model ? m : null) ||
            modelOf(ctx, sessionId) ||
            null
          const actual = resolveActualModel(ctx, sessionId, rawSelected)
          selected = actual || rawSelected || null
          if (!sameModelSelection(actual, wantModel)) {
            modelError = `model_selection_mismatch: requested ${formatModelRefText(wantModel)}, got ${formatModelRefText(actual)}`
            warnings.push('model: ' + modelError)
          }
        } catch (e) {
          modelError = errText(e)
          warnings.push('model: ' + modelError)
          selected = parseModelRef(modelOf(ctx, sessionId)) || null
        }
      }
      let title = null
      if (body.title) {
        try {
          const r = await sc.rename({ sessionId, title: String(body.title).trim().slice(0, 80) })
          title = r?.title || String(body.title)
        } catch (e) { warnings.push('title: ' + errText(e)) }
      }
      let permission = null
      const requestedPermission = body.permission !== undefined && body.permission !== null && String(body.permission).trim() !== ''
        ? normalizePermission(body.permission)
        : null
      if (requestedPermission && requestedPermission !== 'default') {
        try {
          const applied = await setPermissionForSession(ctx, sessionId, requestedPermission)
          permission = applied.current || requestedPermission
        } catch (e) {
          warnings.push('permission: ' + errText(e))
        }
      } else if (requestedPermission === 'default') {
        permission = 'default'
      }
      return sendJson(res, 200, {
        ok: !modelError,
        sessionId,
        agentPreset: created?.agentPreset || null,
        cwd,
        workspaceId: want.workspaceId || null,
        title,
        permission,
        model: selected || modelOf(ctx, sessionId),
        warnings,
        ...(modelError ? { modelError, error: modelError } : {}),
      })
    } catch (e) {
      return sendJson(res, 500, { ok: false, error: errText(e) })
    }
  }

  if (method === 'GET' && p === '/permission') {
    const sessionId = String(url.searchParams.get('sessionId') || '').trim()
    if (!sessionId) return sendJson(res, 400, { ok: false, error: 'missing sessionId' })
    try {
      let agent = null
      let agentError = null
      try { agent = await resolveLiveAgent(ctx, sessionId) } catch (e) { agentError = e }
      const pp = svc(ctx, 'permissionPresets')
      const targets = permissionTargets(agent, sessionId)
      if (pp && typeof pp.current === 'function') {
        const current = await readCurrentFromPresets(pp, targets)
        if (current) {
          const options = await readPermissionCatalog(pp)
          const defaultPreset = readDefaultPreset(pp)
          return sendJson(res, 200, {
            ok: true,
            sessionId,
            current,
            ...(defaultPreset ? { defaultPreset } : {}),
            options,
          })
        }
      }
      if (!agent) throw agentError || new Error('session not found')
      const text = await executePermissionCommand(ctx, agent, '/permission')
      const parsed = parsePermissionText(text)
      const options = parsed.options.length ? parsed.options : await readPermissionCatalog(pp)
      const defaultPreset = readDefaultPreset(pp) || parsed.defaultPreset || null
      return sendJson(res, 200, {
        ok: true,
        sessionId,
        current: parsed.current || null,
        ...(defaultPreset ? { defaultPreset } : {}),
        options,
      })
    } catch (e) {
      return sendJson(res, 500, { ok: false, error: errText(e) })
    }
  }

  if (method === 'POST' && p === '/permission') {
    const body = await readJson(req)
    const sessionId = String(body.sessionId || '').trim()
    const preset = normalizePermission(body.permission)
    if (!sessionId || !preset) return sendJson(res, 400, { ok: false, error: 'missing sessionId/permission' })
    try {
      const applied = await setPermissionForSession(ctx, sessionId, preset)
      return sendJson(res, 200, { ok: true, sessionId, current: applied.current || preset })
    } catch (e) {
      return sendJson(res, 500, { ok: false, error: errText(e) })
    }
  }

  if (method === 'GET' && p === '/commands') {
    const sid = String(url.searchParams.get('sessionId') || '').trim()
    let commands = []
    let warnings = []
    if (sid) {
      try {
        const agent = await resolveLiveAgent(ctx, sid)
        const list = svc(ctx, 'commands')?.list?.(agent) || []
        commands = list.map((c) => ({ name: c.name, description: c.description || '', ...(c.input ? { input: c.input } : {}) }))
      } catch (e) { warnings.push(errText(e)) }
    }
    return sendJson(res, 200, { ok: true, commands, skills: listSkills(), warnings })
  }

  if (method === 'POST' && p === '/send') {
    const body = await readJson(req)
    const sessionId = String(body.sessionId || '').trim()
    const text = String(body.text || '').trim()
    if (!sessionId || !text) return sendJson(res, 400, { ok: false, error: 'missing sessionId/text' })
    if (isCommandLine(text)) {
      try {
        const agent = await resolveLiveAgent(ctx, sessionId)
        const commands = svc(ctx, 'commands')
        if (!commands || typeof commands.execute !== 'function') throw new Error('commands service unavailable')
        const exec = await commands.execute(agent, text, [], AbortSignal.timeout(120000))
        if (!exec) return sendJson(res, 400, { ok: false, error: 'unknown_command', message: '未知命令：' + text.split(/\s+/)[0] })
        return sendJson(res, 200, { ok: exec.result?.kind !== 'error', command: true, sessionId, commandId: exec.commandId, result: exec.result })
      } catch (e) {
        return sendJson(res, 500, { ok: false, error: errText(e) })
      }
    }
    const mode = body.mode === 'steer' ? 'steer' : 'queue'
    const requestId = String(body.requestId || '').trim() || crypto.randomUUID()
    const turnId = String(body.turnId || '').trim() || crypto.randomUUID()
    const ac = new AbortController()
    const timer = setTimeout(() => ac.abort(), 60000)
    try {
      state.lastRequestId.set(sessionId, requestId)
      state.turnRequestId.set(sessionId, requestId)
      state.turnId.set(sessionId, turnId)
      const r = await sc.prompt({ requestId, sessionId, mode, content: [{ type: 'text', text }], clientTimeZone: timeZone() }, ac.signal)
      return sendJson(res, 200, { ok: true, sessionId, accepted: r?.accepted !== false, mode, requestId, turnId })
    } catch (e) {
      return sendJson(res, 400, { ok: false, error: errText(e) })
    } finally {
      clearTimeout(timer)
    }
  }

  if (method === 'POST' && p === '/abort') {
    const body = await readJson(req)
    const sessionId = String(body.sessionId || '').trim()
    if (!sessionId) return sendJson(res, 400, { ok: false, error: 'missing sessionId' })
    try {
      const r = sc.cancel({ sessionId })
      return sendJson(res, 200, { ok: true, accepted: r?.accepted !== false, sessionId })
    } catch (e) {
      return sendJson(res, 400, { ok: false, error: errText(e) })
    }
  }

  if (method === 'GET' && p === '/subagent') {
    const form = findSubagentForm(ctx)
    if (!form) return sendJson(res, 501, { ok: false, error: 'subagent settings unavailable' })
    return sendJson(res, 200, { ok: true, ns: form.ns, revision: form.revision, enabled: Number(form.value.maxDepth) > 0, maxDepth: form.value.maxDepth, maxActiveSubagents: form.value.maxActiveSubagents })
  }

  if (method === 'POST' && p === '/subagent') {
    const body = await readJson(req)
    const settings = svc(ctx, 'settings')
    if (!settings || typeof settings.mutate !== 'function') return sendJson(res, 501, { ok: false, error: 'settings service unavailable' })
    for (let attempt = 0; attempt < 2; attempt++) {
      const form = findSubagentForm(ctx)
      if (!form) return sendJson(res, 501, { ok: false, error: 'subagent settings unavailable' })
      const cur = form.value
      let nextDepth = Number(cur.maxDepth)
      let nextActive = Number(cur.maxActiveSubagents)
      if (body.enabled === false) nextDepth = 0
      if (body.enabled === true && nextDepth === 0) nextDepth = 1
      if (body.maxDepth !== undefined) {
        const n = Number(body.maxDepth)
        if (!Number.isInteger(n) || n < 0 || n > 20) return sendJson(res, 400, { ok: false, error: 'maxDepth must be an integer 0..20 (0 disables delegation)' })
        nextDepth = n
      }
      if (body.maxActiveSubagents !== undefined) {
        const n = Number(body.maxActiveSubagents)
        if (!Number.isInteger(n) || n < 1 || n > 64) return sendJson(res, 400, { ok: false, error: 'maxActiveSubagents must be an integer 1..64' })
        nextActive = n
      }
      const ops = []
      if (nextDepth !== Number(cur.maxDepth)) ops.push({ op: 'set', path: ['maxDepth'], value: nextDepth })
      if (nextActive !== Number(cur.maxActiveSubagents)) ops.push({ op: 'set', path: ['maxActiveSubagents'], value: nextActive })
      if (!ops.length) return sendJson(res, 200, { ok: true, ns: form.ns, revision: form.revision, enabled: nextDepth > 0, maxDepth: nextDepth, maxActiveSubagents: nextActive, changed: false })
      try {
        await runOutsideHmr(ctx, () => settings.mutate(form.ns, ops, form.revision))
        const fresh = findSubagentForm(ctx)
        return sendJson(res, 200, { ok: true, ns: form.ns, revision: fresh?.revision ?? form.revision, enabled: Number((fresh || form).value.maxDepth) > 0, maxDepth: (fresh || form).value.maxDepth, maxActiveSubagents: (fresh || form).value.maxActiveSubagents, changed: true })
      } catch (e) {
        if (attempt === 0 && /changed since it was read|conflict/i.test(errText(e))) continue
        return sendJson(res, 400, { ok: false, error: errText(e) })
      }
    }
    return sendJson(res, 500, { ok: false, error: 'subagent settings update failed' })
  }

  return sendJson(res, 404, { ok: false, error: 'not found', path: p })
}

function writeDescriptors() {
  const info = { name: 'dsh-commander-bridge', version: VERSION, url: `http://127.0.0.1:${state.port}`, port: state.port, pid: process.pid, dshHome: HOME, startedAt: state.startedAt }
  for (const file of DESCRIPTOR_FILES) {
    try {
      fs.mkdirSync(path.dirname(file), { recursive: true })
      fs.writeFileSync(file, JSON.stringify(info, null, 2) + '\n', 'utf8')
    } catch {}
  }
}

function removeDescriptors() {
  for (const file of DESCRIPTOR_FILES) {
    try {
      const info = JSON.parse(fs.readFileSync(file, 'utf8'))
      if (Number(info?.pid) === process.pid) fs.unlinkSync(file)
    } catch {}
  }
}

async function startServer() {
  const srv = http.createServer((req, res) => {
    handle(req, res).catch((err) => {
      try { sendJson(res, 500, { ok: false, error: errText(err) }) } catch {}
    })
  })
  const wantPort = Number(process.env.COMMANDER_BRIDGE_PORT || DEFAULT_PORT) || DEFAULT_PORT
  const listen = (port) => new Promise((resolve, reject) => {
    const onErr = (err) => { srv.removeListener('listening', onOk); reject(err) }
    const onOk = () => { srv.removeListener('error', onErr); resolve() }
    srv.once('error', onErr)
    srv.once('listening', onOk)
    srv.listen(port, '127.0.0.1')
  })
  try {
    await listen(wantPort)
  } catch (err) {
    if (wantPort !== 0) await listen(0)
    else throw err
  }
  state.server = srv
  state.port = srv.address().port
  state.startedAt = Date.now()
  writeDescriptors()
}

async function stopServer() {
  removeDescriptors()
  const srv = state.server
  state.server = null
  if (!srv) return
  await new Promise((resolve) => srv.close(() => resolve()))
}

/* -------------------------------------------------------------------------- */
/* Teammate context hook: inject commander-board deltas as synthetic messages */
/* -------------------------------------------------------------------------- */

const TEAMMATE_SOURCE_KIND = 'commander-bridge'
const DEFAULT_TEAMMATE_WORKER = 'deepseek'

const requireFromHere = createRequire(import.meta.url)
let boardModuleCache
let boardModuleCacheKey = null

/**
 * Lazily (and cached) resolve the shared commander-board module.
 * Order: copy installed next to this file → repo mirrors → explicit env override.
 * Returns the module namespace or null when unavailable. Never throws.
 */
export function loadBoardModule() {
  const envPath = String(process.env.COMMANDER_BOARD_MODULE || '').trim()
  if (boardModuleCache !== undefined && boardModuleCacheKey === envPath) return boardModuleCache
  boardModuleCacheKey = envPath
  boardModuleCache = null
  let here = ''
  try { here = path.dirname(fileURLToPath(import.meta.url)) } catch {}
  const candidates = []
  if (here) {
    candidates.push(
      path.join(here, 'commander-board.mjs'),
      path.resolve(here, '..', '..', 'adapters', 'commander-board.mjs'),
      path.resolve(here, '..', '..', 'plugin', 'lib', 'commander-board.mjs'),
    )
  }
  if (envPath) candidates.push(path.resolve(envPath))
  for (const candidate of candidates) {
    try {
      if (!fs.existsSync(candidate)) continue
      const mod = requireFromHere(candidate)
      if (mod && typeof mod.collectBoardDeltas === 'function' && typeof mod.commitBoardDeltas === 'function') {
        boardModuleCache = mod
        return mod
      }
    } catch {}
  }
  return null
}

/**
 * Async fallback for Node versions where `require()` of an ES module is not
 * available: resolves the same candidates with dynamic import().
 */
async function loadBoardModuleAsync() {
  const sync = loadBoardModule()
  if (sync) return sync
  const envPath = String(process.env.COMMANDER_BOARD_MODULE || '').trim()
  let here = ''
  try { here = path.dirname(fileURLToPath(import.meta.url)) } catch {}
  const candidates = []
  if (here) {
    candidates.push(
      path.join(here, 'commander-board.mjs'),
      path.resolve(here, '..', '..', 'adapters', 'commander-board.mjs'),
      path.resolve(here, '..', '..', 'plugin', 'lib', 'commander-board.mjs'),
    )
  }
  if (envPath) candidates.push(path.resolve(envPath))
  for (const candidate of candidates) {
    try {
      if (!fs.existsSync(candidate)) continue
      const mod = await import(pathToFileURL(candidate).href)
      if (mod && typeof mod.collectBoardDeltas === 'function' && typeof mod.commitBoardDeltas === 'function') {
        boardModuleCache = mod
        boardModuleCacheKey = envPath
        return mod
      }
    } catch {}
  }
  return null
}

function resetBoardModuleCache() {
  boardModuleCache = undefined
  boardModuleCacheKey = null
}

function teammateWarn(ctx, message, err) {
  try {
    ctx?.logger?.warn?.(`commander-bridge: ${message}${err ? ': ' + errText(err) : ''}`)
  } catch {}
}

function defaultWorkerFor() {
  try {
    const raw = String(process.env.COMMANDER_BOARD_WORKER || '').trim()
    return raw || DEFAULT_TEAMMATE_WORKER
  } catch {
    return DEFAULT_TEAMMATE_WORKER
  }
}

function resolveTeammateCwd(ctx, agent, sessionId) {
  const asCwd = (value) => {
    if (typeof value === 'string' && value.trim()) return value
    if (value && typeof value === 'object' && typeof value.path === 'string' && value.path.trim()) return value.path
    return null
  }
  try {
    const wd = ctx?.get?.('workingDirectory') ?? ctx?.workingDirectory ?? null
    if (wd && typeof wd.get === 'function') {
      const value = asCwd(wd.get(agent?.session))
      if (value) return value
    }
  } catch {}
  try {
    const value = asCwd(agent?.session?.header?.cwd)
    if (value) return value
  } catch {}
  try {
    const value = asCwd(ctx?.sessions?.get?.(agent?.id ?? sessionId)?.header?.cwd)
    if (value) return value
  } catch {}
  return undefined
}

/** Stable short token for one delta, used to dedupe across resume/crash. */
function deltaToken(delta) {
  const entries = Array.isArray(delta?.pending?.entries) ? delta.pending.entries : []
  const payload = entries.map((entry) => ({
    repoRoot: entry?.repoRoot ?? '',
    messageIds: Array.isArray(entry?.messageIds) ? entry.messageIds : [],
    nextClaims: entry?.nextClaims && typeof entry.nextClaims === 'object' ? entry.nextClaims : {},
    nextAlerts: Array.isArray(entry?.nextAlerts) ? entry.nextAlerts : [],
  }))
  return crypto.createHash('sha256').update(JSON.stringify(payload)).digest('hex').slice(0, 24)
}

/**
 * Every event list a live session exposes. `snapshotEvents()` is the 1.1.3
 * accessor; `log` / `data.events` are tolerated so that a host without
 * `snapshotEvents` keeps the resume-dedupe instead of silently losing it.
 */
function sessionEventsOf(session) {
  try {
    const snapshot = session?.snapshotEvents?.()
    if (Array.isArray(snapshot)) return snapshot
  } catch {}
  try {
    if (Array.isArray(session?.log)) return session.log
  } catch {}
  try {
    if (Array.isArray(session?.data?.events)) return session.data.events
  } catch {}
  return []
}

/**
 * Every id one subject exposes. Works for both an agent (`agent.id` plus
 * `agent.session.*`) and a session (`session.id` plus `session.header.id`), so
 * the two sides of the hook can never disagree about the key.
 */
function sessionIdsOf(subject) {
  const ids = []
  const push = (value) => {
    if (value === undefined || value === null) return
    const id = typeof value === 'string' ? value : String(value)
    if (id && !ids.includes(id)) ids.push(id)
  }
  try {
    push(subject?.id)
    push(subject?.header?.id)
    push(subject?.session?.id)
    push(subject?.session?.header?.id)
  } catch {}
  return ids
}

/** Every place a host has recorded the committed message id for one event. */
function eventMessageIds(event) {
  const ids = []
  const push = (value) => {
    if (value === undefined || value === null) return
    const id = typeof value === 'string' ? value : String(value)
    if (id && !ids.includes(id)) ids.push(id)
  }
  try {
    push(event?.data?.id)
    push(event?.data?.message?.id)
    push(event?.data?.messageId)
    push(event?.message?.id)
    push(event?.messageId)
    push(event?.id)
  } catch {}
  return ids
}

/**
 * `session/event` is documented as `(session, event)`; tolerate the reverse
 * order and a single `{ session, event }` argument as well.
 */
function normalizeSessionEventArgs(first, second) {
  const isEvent = (value) => Boolean(value) && typeof value === 'object' && typeof value.type === 'string'
  if (isEvent(first) && !isEvent(second)) return { session: second ?? null, event: first }
  if (isEvent(second)) return { session: first ?? null, event: second }
  if (first && typeof first === 'object' && isEvent(first.event)) {
    return { session: first.session ?? first.subject ?? null, event: first.event }
  }
  return { session: first ?? null, event: second ?? null }
}

/** True when this session's own log already holds the delta with this token. */
function sessionHasBridgeToken(session, token) {
  if (!token) return false
  for (const event of sessionEventsOf(session)) {
    if (event?.type !== 'user/message') continue
    const source = event?.data?.source
    if (source?.kind === TEAMMATE_SOURCE_KIND && source?.token === token) return true
  }
  return false
}

/** True when this session's own log already holds this synthetic message id. */
function sessionHasMessageId(session, messageId) {
  if (!messageId) return false
  for (const event of sessionEventsOf(session)) {
    if (event?.type !== 'user/message') continue
    if (eventMessageIds(event).includes(messageId)) return true
  }
  return false
}

/**
 * Wire the `agent/pre-step` delta injection and the post-commit `session/event`
 * read-state commit into a DSH context. Returns a disposer. Fail-open: any
 * board/commit failure only logs a warning and leaves the decision untouched.
 *
 * deps = { collectDeltas, commitDeltas, workerFor } (all optional; defaults use
 * the lazily loaded commander-board module / env worker identity).
 */
export function installTeammateContextHook(ctx, deps = {}) {
  const collectDeltas = typeof deps?.collectDeltas === 'function'
    ? deps.collectDeltas
    : async (options) => {
        const board = await loadBoardModuleAsync()
        if (!board) return null
        return board.collectBoardDeltas(options)
      }
  const commitDeltas = typeof deps?.commitDeltas === 'function'
    ? deps.commitDeltas
    : async (delta) => {
        const board = await loadBoardModuleAsync()
        if (!board) return null
        return board.commitBoardDeltas(delta)
      }
  const workerFor = typeof deps?.workerFor === 'function' ? deps.workerFor : defaultWorkerFor

  /**
   * Pending deliveries. Correlated by the session object first — the way the
   * DSH agent loop correlates its own listener (`if (subject !== session)
   * return`) — and by every id an agent/session exposes after that, so an
   * id-view difference between `agent/pre-step` and `session/event` can never
   * lose the read-state commit.
   */
  const pendings = new Set()
  const byObject = new WeakMap()
  const byId = new Map()
  const disposers = []

  const commitSafely = (delta) => {
    try {
      const result = commitDeltas(delta)
      if (result && typeof result.then === 'function') {
        return result.then(undefined, (err) => teammateWarn(ctx, 'commitBoardDeltas failed', err))
      }
    } catch (err) {
      teammateWarn(ctx, 'commitBoardDeltas failed', err)
    }
  }

  const addPending = (ids, session, pending) => {
    pending.ids = Array.isArray(ids) ? ids.slice() : []
    pending.session = session && typeof session === 'object' ? session : null
    pendings.add(pending)
    if (pending.session) {
      try { byObject.set(pending.session, pending) } catch {}
    }
    for (const id of pending.ids) byId.set(id, pending)
    return pending
  }

  const dropPending = (pending) => {
    if (!pending) return
    pendings.delete(pending)
    for (const id of pending.ids || []) {
      if (byId.get(id) === pending) byId.delete(id)
    }
    if (pending.session) {
      try {
        if (byObject.get(pending.session) === pending) byObject.delete(pending.session)
      } catch {}
    }
  }

  const findBySubject = (subject) => {
    if (!subject) return null
    if (typeof subject === 'object') {
      try {
        const hit = byObject.get(subject)
        if (hit) return hit
      } catch {}
    }
    for (const id of sessionIdsOf(subject)) {
      const hit = byId.get(id)
      if (hit) return hit
    }
    return null
  }

  const findByMessageId = (messageIds) => {
    if (!Array.isArray(messageIds) || messageIds.length === 0) return null
    for (const pending of pendings) {
      if (messageIds.includes(pending.messageId)) return pending
    }
    return null
  }

  /**
   * Commit and forget every pending whose synthetic message is already in the
   * session log. This is the self-healing path for a host that appended the
   * message without ever delivering a matching `session/event`.
   */
  const reconcileDelivered = async (session) => {
    if (!session || pendings.size === 0) return false
    let committed = false
    for (const pending of Array.from(pendings)) {
      if (!sessionHasMessageId(session, pending.messageId)) continue
      dropPending(pending)
      await commitSafely(pending.delta)
      committed = true
    }
    return committed
  }

  const onPreStep = async (payload, next) => {
    const decision = await next()
    try {
      if (!decision || decision.kind !== 'enter') return decision
      if (!Array.isArray(decision.messages)) return decision
      if (payload?.signal?.aborted) return decision
      const agent = payload?.agent || null
      const session = agent?.session || payload?.session || null
      const sessionIds = sessionIdsOf(agent)
      const sessionId = sessionIds[0] || sessionIdsOf(session)[0] || ''
      if (!sessionId && !session) return decision

      // A previous delivery may have committed without its event reaching us:
      // the log itself is the source of truth.
      await reconcileDelivered(session)

      // At most one pending delivery per session.
      if (findBySubject(agent) || findBySubject(session)) return decision

      let worker
      try {
        worker = String(workerFor() || DEFAULT_TEAMMATE_WORKER)
      } catch (err) {
        teammateWarn(ctx, 'workerFor failed', err)
        return decision
      }
      if (!worker) return decision
      const cwd = resolveTeammateCwd(ctx, agent, sessionId)
      const delta = await collectDeltas({ worker, cwd, commit: false })
      if (!delta || delta.changed !== true || !delta.text) return decision
      if (payload?.signal?.aborted) return decision

      const token = deltaToken(delta)
      if (sessionHasBridgeToken(session, token)) {
        // Already delivered before a crash/resume: only finish the read-state commit.
        await commitSafely(delta)
        return decision
      }

      const message = {
        id: crypto.randomUUID(),
        role: 'user',
        content: [{ type: 'text', text: String(delta.text) }],
        source: { kind: TEAMMATE_SOURCE_KIND, token },
      }
      addPending(sessionIds.length > 0 ? sessionIds : sessionIdsOf(session), session, {
        messageId: message.id,
        delta,
        token,
        worker,
      })
      return { ...decision, messages: [...decision.messages, message] }
    } catch (err) {
      teammateWarn(ctx, 'pre-step board delta injection failed', err)
      return decision
    }
  }

  const onSessionEvent = (...args) => {
    try {
      const { session, event } = normalizeSessionEventArgs(args[0], args[1])
      if (!event || typeof event.type !== 'string') return
      const messageIds = eventMessageIds(event)
      const pending = findBySubject(session) || findByMessageId(messageIds)
      if (!pending) return
      const type = event.type
      if (type === 'user/message') {
        // Only the committed synthetic message finishes the delivery.
        if (!messageIds.includes(pending.messageId)) return
        dropPending(pending)
        commitSafely(pending.delta)
        return
      }
      if (type === 'turn/end' || type === 'turn/abort' || type === 'session/close') {
        // The turn is over. Commit only when the log proves the append landed;
        // otherwise drop the pending so a later step retries the delivery.
        const delivered = sessionHasMessageId(session, pending.messageId)
        dropPending(pending)
        if (delivered) commitSafely(pending.delta)
      }
    } catch (err) {
      teammateWarn(ctx, 'session/event teammate hook failed', err)
    }
  }

  try {
    if (typeof ctx?.on === 'function') {
      const offPre = ctx.on('agent/pre-step', onPreStep, { prepend: true })
      if (typeof offPre === 'function') disposers.push(offPre)
      const offSession = ctx.on('session/event', onSessionEvent)
      if (typeof offSession === 'function') disposers.push(offSession)
    }
  } catch (err) {
    teammateWarn(ctx, 'failed to register teammate context hook', err)
  }

  return () => {
    while (disposers.length) {
      const off = disposers.pop()
      try { off() } catch {}
    }
    for (const pending of Array.from(pendings)) dropPending(pending)
  }
}

export function apply(ctx) {
  state.ctx = ctx
  try {
    if (ctx && typeof ctx.inject === 'function') {
      ctx.inject(['permissionPresets'], (sub) => {
        try {
          const pp = sub?.permissionPresets || sub?.get?.('permissionPresets') || null
          state.permissionPresets = pp
          if (sub && typeof sub.effect === 'function') {
            sub.effect(() => () => {
              if (state.permissionPresets === pp) state.permissionPresets = null
            })
          }
        } catch {}
      })
    }
  } catch {}
  try {
    if (!ctx || typeof ctx.effect !== 'function') return
    ctx.effect(() => {
      let offMsg = null
      try {
        if (typeof ctx.on === 'function') {
          offMsg = ctx.on('session/event', (session, event) => {
            try { handleEvent(session, event) } catch {}
          })
        }
      } catch (err) {
        try { ctx.logger?.warn?.('commander-bridge: failed to register session listener: ' + errText(err)) } catch {}
      }
      let offTeammate = null
      try {
        // Registered unconditionally: the default collect/commit resolve the
        // board module lazily (sync require or async import fallback), and a
        // missing module simply yields no delta.
        if (typeof ctx.on === 'function') {
          offTeammate = installTeammateContextHook(ctx)
        }
      } catch (err) {
        try { ctx.logger?.warn?.('commander-bridge: teammate context hook unavailable: ' + errText(err)) } catch {}
      }
      void startServer().catch((err) => {
        try { ctx.logger?.warn?.('commander-bridge: failed to start: ' + errText(err)) } catch {}
      })
      return () => {
        try { offMsg?.() } catch {}
        try { offTeammate?.() } catch {}
        void stopServer()
      }
    })
  } catch (err) {
    try { ctx?.logger?.warn?.('commander-bridge: effect registration failed: ' + errText(err)) } catch {}
  }
}

/** Test seam: drive the HTTP handler without Cordis. */
export const __testing = {
  handle,
  state,
  handleEvent,
  extractReply,
  isCommandLine,
  installTeammateContextHook,
  loadBoardModule,
  resetBoardModuleCache,
}
