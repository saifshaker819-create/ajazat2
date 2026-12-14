'use strict'
// ==================== المزامنة عبر الشبكة المحلية (LAN) ====================
// الحاسبة رقم 1 = سيرفر دائم (HTTP + SSE على المنفذ 47800، واكتشاف UDP على 47801)
// الحاسبات 2..9 = عملاء يتصلون بالسيرفر تلقائياً عبر نفس الراوتر.
// قاعدة البيانات نفسها تبقى في واجهة البرنامج (IndexedDB)، وهذا الملف مسؤول عن النقل فقط.
const http   = require('http')
const dgram  = require('dgram')
const crypto = require('crypto')
const os     = require('os')
const fs     = require('fs')
const path   = require('path')
const { execFile, spawn } = require('child_process')

const APP_TAG  = 'ajazat-sync-v1'
const TCP_PORT = Number(process.env.AJAZAT_SYNC_PORT) || 47800
const UDP_PORT = Number(process.env.AJAZAT_UDP_PORT)  || 47801
const BATCH_LIMIT = 400          // عدد السجلات في الدفعة الواحدة
const BATCH_BYTES = 4 * 1024 * 1024
const MAX_BODY    = 256 * 1024 * 1024

function nowIso() { return new Date().toISOString() }

class SyncMain {
  constructor(app, ipcMain, getWin) {
    this.app = app
    this.ipcMain = ipcMain
    this.getWin = getWin
    this.cfgPath = path.join(app.getPath('userData'), 'sync-config.json')
    this.cfg = this._loadCfg()
    this.rendererReady = false
    this.rpcSeq = 0
    this.pending = new Map()

    // server state
    this.server = null
    this.udp = null
    this.sseClients = new Set()
    this.peers = new Map()          // pcNo -> { host, lastSeen, live }
    this.nonces = new Map()
    this.serverQueue = Promise.resolve()

    // client state
    this.clientTimer = null
    this.connected = false
    this.host = null
    this.sseReq = null
    this.sseLastData = 0
    this.syncTimer = null
    this.syncRunning = false
    this.syncAgain = false
    this.lastSyncAt = null
    this.lastVerifyAt = 0
    this.verified = null
    this.mismatchCount = 0
    this.lastError = null
    this.firewallOk = null

    this._registerIpc()
  }

  // ---------- config ----------
  _loadCfg() {
    const def = { pcNo: 1, enabled: false, serverId: null, serverTokens: [], token: null,
                  pairedServerId: null, serverHost: null, serverName: null }
    try {
      const d = JSON.parse(fs.readFileSync(this.cfgPath, 'utf8'))
      return { ...def, ...d }
    } catch (e) { return def }
  }
  _saveCfg() {
    try {
      fs.mkdirSync(path.dirname(this.cfgPath), { recursive: true })
      const tmp = this.cfgPath + '.tmp'
      fs.writeFileSync(tmp, JSON.stringify(this.cfg, null, 2), 'utf8')
      fs.renameSync(tmp, this.cfgPath)
    } catch (e) { console.error('sync cfg save', e) }
  }
  get role() {
    if (!this.cfg.enabled) return 'off'
    return this.cfg.pcNo === 1 ? 'server' : 'client'
  }
  publicCfg() {
    return { pcNo: this.cfg.pcNo, enabled: !!this.cfg.enabled, role: this.role,
             paired: !!this.cfg.token, serverHost: this.cfg.serverHost, serverName: this.cfg.serverName,
             port: TCP_PORT }
  }

  // ---------- renderer RPC ----------
  _rpc(method, params, timeout = 180000) {
    return new Promise((resolve, reject) => {
      const win = this.getWin()
      if (!this.rendererReady || !win || win.isDestroyed()) return reject(new Error('renderer-not-ready'))
      const id = ++this.rpcSeq
      const t = setTimeout(() => { this.pending.delete(id); reject(new Error('rpc-timeout:' + method)) }, timeout)
      this.pending.set(id, { resolve, reject, t })
      win.webContents.send('sync-rpc', { id, method, params })
    })
  }
  _rendererGone() {
    this.rendererReady = false
    for (const [, p] of this.pending) { clearTimeout(p.t); p.reject(new Error('renderer-reloaded')) }
    this.pending.clear()
  }

  _status(extra = {}) {
    const st = {
      role: this.role, pcNo: this.cfg.pcNo, enabled: !!this.cfg.enabled, paired: !!this.cfg.token,
      connected: this.role === 'server' ? !!this.server : this.connected,
      host: this.host || this.cfg.serverHost, serverName: this.cfg.serverName,
      lastSyncAt: this.lastSyncAt, verified: this.verified, lastError: this.lastError,
      firewallOk: this.firewallOk, port: TCP_PORT,
      localIps: this._localIps(),
      peers: [...this.peers.entries()].map(([pc, p]) => ({ pcNo: pc, host: p.host, lastSeen: p.lastSeen, live: p.live > 0 })),
      ...extra
    }
    return st
  }
  _emitStatus(extra) {
    const win = this.getWin()
    if (win && !win.isDestroyed() && this.rendererReady) win.webContents.send('sync-status', this._status(extra))
  }

  _localIps() {
    const out = []
    const ifs = os.networkInterfaces()
    for (const name of Object.keys(ifs)) for (const a of ifs[name] || []) {
      if (a.family === 'IPv4' && !a.internal) out.push(a.address)
    }
    return out
  }
  _broadcastAddrs() {
    const out = new Set(['255.255.255.255'])
    const ifs = os.networkInterfaces()
    for (const name of Object.keys(ifs)) for (const a of ifs[name] || []) {
      if (a.family !== 'IPv4' || a.internal || !a.netmask) continue
      const ip = a.address.split('.').map(Number), m = a.netmask.split('.').map(Number)
      out.add(ip.map((v, i) => (v & m[i]) | (~m[i] & 255)).join('.'))
    }
    for (const h of (process.env.AJAZAT_DISCOVER_HOSTS || '').split(',').filter(Boolean)) out.add(h)
    return [...out]
  }

  // ---------- lifecycle ----------
  start() {
    this.stop()
    if (this.role === 'server') this._startServer()
    else if (this.role === 'client') this._startClient()
    this._emitStatus()
  }
  stop() {
    this._stopServer()
    this._stopClient()
  }

  // ======================================================================
  //                                SERVER
  // ======================================================================
  _startServer() {
    if (!this.cfg.serverId) { this.cfg.serverId = crypto.randomBytes(12).toString('hex'); this._saveCfg() }
    this.server = http.createServer((req, res) => this._handle(req, res).catch(err => {
      try { this._json(res, 500, { error: String(err && err.message || err) }) } catch (e) {}
    }))
    this.server.keepAliveTimeout = 65000
    this.server.on('error', (e) => {
      this.lastError = e.code === 'EADDRINUSE' ? `المنفذ ${TCP_PORT} مستخدم من برنامج آخر` : String(e.message)
      this.server = null
      this._emitStatus()
      setTimeout(() => { if (this.role === 'server' && !this.server) this._startServer() }, 5000)
    })
    this.server.listen(TCP_PORT, '0.0.0.0', () => { this.lastError = null; this._emitStatus() })

    this.udp = dgram.createSocket({ type: 'udp4', reuseAddr: true })
    this.udp.on('error', () => {})
    this.udp.on('message', (msg, rinfo) => {
      try {
        const m = JSON.parse(msg.toString('utf8'))
        if (m.app !== APP_TAG || m.t !== 'discover') return
        const reply = Buffer.from(JSON.stringify({ app: APP_TAG, t: 'here', serverId: this.cfg.serverId,
          port: TCP_PORT, name: os.hostname(), pcNo: 1 }))
        this.udp.send(reply, rinfo.port, rinfo.address)
      } catch (e) {}
    })
    try { this.udp.bind(UDP_PORT, '0.0.0.0') } catch (e) {}

    this.sseBeat = setInterval(() => {
      for (const c of this.sseClients) { try { c.res.write(': ping\n\n') } catch (e) {} }
      const cutoff = Date.now() - 5 * 60000
      for (const [n, t] of this.nonces) if (t.at < cutoff) this.nonces.delete(n)
    }, 15000)
    this.checkFirewall()
  }
  _stopServer() {
    if (this.sseBeat) { clearInterval(this.sseBeat); this.sseBeat = null }
    for (const c of this.sseClients) { try { c.res.end() } catch (e) {} }
    this.sseClients.clear()
    if (this.server) { try { this.server.close() } catch (e) {} ; this.server = null }
    if (this.udp) { try { this.udp.close() } catch (e) {} ; this.udp = null }
  }

  _json(res, code, obj) {
    const body = Buffer.from(JSON.stringify(obj), 'utf8')
    res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8', 'Content-Length': body.length })
    res.end(body)
  }
  _readBody(req) {
    return new Promise((resolve, reject) => {
      const chunks = []; let size = 0
      req.on('data', c => { size += c.length; if (size > MAX_BODY) { reject(new Error('body-too-large')); req.destroy() } else chunks.push(c) })
      req.on('end', () => { try { resolve(chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : {}) } catch (e) { reject(e) } })
      req.on('error', reject)
    })
  }
  _auth(req) {
    const tok = req.headers['x-sync-token']
    if (!tok) return null
    return this.cfg.serverTokens.find(t => t.token === tok) || null
  }
  _touchPeer(pcNo, req, liveDelta = 0) {
    const host = (req.socket.remoteAddress || '').replace(/^::ffff:/, '')
    const p = this.peers.get(pcNo) || { host, lastSeen: null, live: 0 }
    p.host = host; p.lastSeen = nowIso(); p.live = Math.max(0, p.live + liveDelta)
    this.peers.set(pcNo, p)
  }
  _serial(fn) {
    const run = this.serverQueue.then(fn, fn)
    this.serverQueue = run.catch(() => {})
    return run
  }
  _notifyPeers(exceptPc) {
    for (const c of this.sseClients) {
      if (c.pcNo === exceptPc) continue
      try { c.res.write('data: changed\n\n') } catch (e) {}
    }
  }

  async _handle(req, res) {
    const url = new URL(req.url, 'http://x')
    const p = url.pathname

    if (req.method === 'GET' && p === '/hello') {
      return this._json(res, 200, { app: APP_TAG, serverId: this.cfg.serverId, name: os.hostname(), pcNo: 1 })
    }

    if (req.method === 'POST' && p === '/pair/challenge') {
      const nonce = crypto.randomBytes(16).toString('hex')
      this.nonces.set(nonce, { at: Date.now() })
      return this._json(res, 200, { nonce, serverId: this.cfg.serverId })
    }

    if (req.method === 'POST' && p === '/pair') {
      const b = await this._readBody(req)
      const n = this.nonces.get(b.nonce)
      this.nonces.delete(b.nonce)
      if (!n) return this._json(res, 400, { error: 'انتهت صلاحية الطلب، أعد المحاولة' })
      const pcNo = Number(b.pcNo)
      if (!(pcNo >= 2 && pcNo <= 9)) return this._json(res, 400, { error: 'رقم الحاسبة غير صالح' })
      let hash = null
      try { hash = await this._rpc('getAccountHash', { username: String(b.username || '') }) } catch (e) {}
      const ok = hash && b.proof && crypto.timingSafeEqual(
        Buffer.from(crypto.createHmac('sha256', hash).update(b.nonce).digest('hex')),
        Buffer.from(String(b.proof).padEnd(64, '0').slice(0, 64)))
      if (!ok) return this._json(res, 403, { error: 'اسم المستخدم أو كلمة المرور غير صحيحة على الحاسبة رقم 1' })
      const token = crypto.randomBytes(24).toString('hex')
      this.cfg.serverTokens = this.cfg.serverTokens.filter(t => !(t.pcNo === pcNo && t.hostname === b.hostname))
      this.cfg.serverTokens.push({ token, pcNo, hostname: String(b.hostname || ''), created: nowIso() })
      if (this.cfg.serverTokens.length > 30) this.cfg.serverTokens = this.cfg.serverTokens.slice(-30)
      this._saveCfg()
      this._touchPeer(pcNo, req)
      let info = {}
      try { info = await this._rpc('dataInfo', {}) } catch (e) {}
      this._emitStatus()
      return this._json(res, 200, { ok: true, token, serverId: this.cfg.serverId, name: os.hostname(), info })
    }

    const tk = this._auth(req)
    if (!tk) return this._json(res, 401, { error: 'unauthorized' })

    if (req.method === 'GET' && p === '/events') {
      res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', Connection: 'keep-alive' })
      res.write(': hello\n\n')
      const c = { res, pcNo: tk.pcNo }
      this.sseClients.add(c)
      this._touchPeer(tk.pcNo, req, +1)
      this._emitStatus()
      req.on('close', () => { this.sseClients.delete(c); this._touchPeer(tk.pcNo, req, -1); this._emitStatus() })
      return
    }

    if (req.method === 'POST' && p === '/sync') {
      const b = await this._readBody(req)
      const out = await this._serial(async () => {
        let applied = 0
        if (Array.isArray(b.changes) && b.changes.length) {
          const r = await this._rpc('applyRemote', { changes: b.changes, fromPc: tk.pcNo })
          applied = r.applied || 0
        }
        const info = await this._rpc('serverInfo', {})
        const reset = !!(b.knownDbId && b.knownDbId !== info.dbId)
        const since = reset ? 0 : (Number(b.cursor) || 0)
        // في المزامنة الكاملة تُرسل كل السجلات (بكل دفعاتها) حتى التي كتبتها الحاسبة الطالبة نفسها —
        // حتى تُستعاد أي سجلات فقدتها. في المزامنة العادية تُستثنى سجلاتها (توفيراً).
        const full = !!b.full || since === 0
        const col = await this._rpc('collect', { since, limit: BATCH_LIMIT, maxBytes: BATCH_BYTES, excludeBy: full ? null : tk.pcNo })
        return { applied, reset, dbId: info.dbId, changes: reset ? [] : col.changes,
                 cursor: reset ? 0 : col.cursor, more: reset ? true : col.more }
      })
      this._touchPeer(tk.pcNo, req)
      if (out.applied) this._notifyPeers(tk.pcNo)
      this._emitStatus()
      return this._json(res, 200, out)
    }

    if (req.method === 'GET' && p === '/digest') {
      const d = await this._serial(() => this._rpc('digest', {}))
      this._touchPeer(tk.pcNo, req)
      return this._json(res, 200, d)
    }

    return this._json(res, 404, { error: 'not-found' })
  }

  // ======================================================================
  //                                CLIENT
  // ======================================================================
  _startClient() {
    this.pairing = false
    this.clientTimer = setInterval(() => this._clientTick(), 4000)
    this.clientKick = setTimeout(() => this._clientTick(), 300)
  }
  _stopClient() {
    if (this.clientTimer) { clearInterval(this.clientTimer); this.clientTimer = null }
    if (this.clientKick) { clearTimeout(this.clientKick); this.clientKick = null }
    if (this.syncTimer) { clearTimeout(this.syncTimer); this.syncTimer = null }
    this._closeSSE()
    this.connected = false
  }

  _req(host, method, p, body, timeout = 20000) {
    return new Promise((resolve, reject) => {
      const data = body ? Buffer.from(JSON.stringify(body), 'utf8') : null
      const headers = { 'Content-Type': 'application/json' }
      if (data) headers['Content-Length'] = data.length
      if (this.cfg.token) headers['x-sync-token'] = this.cfg.token
      const r = http.request({ host, port: TCP_PORT, method, path: p, headers, timeout }, (res) => {
        const chunks = []
        res.on('data', c => chunks.push(c))
        res.on('end', () => {
          let j = null
          try { j = JSON.parse(Buffer.concat(chunks).toString('utf8')) } catch (e) {}
          if (res.statusCode >= 200 && res.statusCode < 300) resolve(j)
          else { const err = new Error((j && j.error) || ('HTTP ' + res.statusCode)); err.status = res.statusCode; reject(err) }
        })
        res.on('error', reject)
      })
      r.on('timeout', () => r.destroy(new Error('timeout')))
      r.on('error', reject)
      if (data) r.write(data)
      r.end()
    })
  }

  discover(waitMs = 2500) {
    return new Promise((resolve) => {
      const found = new Map()
      let sock
      try { sock = dgram.createSocket({ type: 'udp4', reuseAddr: true }) } catch (e) { return resolve([]) }
      const done = () => { try { sock.close() } catch (e) {} ; resolve([...found.values()]) }
      sock.on('error', () => done())
      sock.on('message', (msg, rinfo) => {
        try {
          const m = JSON.parse(msg.toString('utf8'))
          if (m.app === APP_TAG && m.t === 'here' && m.serverId)
            found.set(m.serverId, { serverId: m.serverId, host: rinfo.address, name: m.name, port: m.port })
        } catch (e) {}
      })
      sock.bind(0, () => {
        try { sock.setBroadcast(true) } catch (e) {}
        const pkt = Buffer.from(JSON.stringify({ app: APP_TAG, t: 'discover' }))
        const send = () => { for (const a of this._broadcastAddrs()) { try { sock.send(pkt, UDP_PORT, a) } catch (e) {} } }
        send(); setTimeout(send, 700); setTimeout(send, 1500)
        setTimeout(done, waitMs)
      })
    })
  }

  async _clientTick() {
    if (this.role !== 'client' || !this.clientTimer || this.pairing) return
    if (!this.cfg.token) { this.connected = false; this._emitStatus(); return }
    if (!this.rendererReady) return
    if (!this.connected) { await this._connect(); return }
    // SSE صامت لفترة طويلة = الاتصال مقطوع
    if (this.sseLastData && Date.now() - this.sseLastData > 45000) { this._dropConnection('انقطع الاتصال بالسيرفر'); return }
    if (!this.lastSyncAt || Date.now() - Date.parse(this.lastSyncAt) > 30000) this._scheduleSync(0)
  }

  async _connect() {
    if (this._connecting) return
    this._connecting = true
    try {
      let host = null
      const tryHost = async (h) => {
        try {
          const hello = await this._req(h, 'GET', '/hello', null, 3000)
          return hello && hello.serverId === this.cfg.pairedServerId
        } catch (e) { return false }
      }
      if (this.cfg.serverHost && await tryHost(this.cfg.serverHost)) host = this.cfg.serverHost
      if (!host) {
        const list = await this.discover(2000)
        const m = list.find(s => s.serverId === this.cfg.pairedServerId)
        if (m && await tryHost(m.host)) host = m.host
      }
      if (!host) {
        this.connected = false
        this.lastError = 'جاري البحث عن الحاسبة رقم 1 على الشبكة...'
        this._emitStatus()
        return
      }
      if (host !== this.cfg.serverHost) { this.cfg.serverHost = host; this._saveCfg() }
      this.host = host
      this.connected = true
      this.lastError = null
      this._openSSE()
      this._emitStatus()
      this._scheduleSync(0)
    } finally { this._connecting = false }
  }

  _dropConnection(msg) {
    this.connected = false
    this._closeSSE()
    this.lastError = msg || null
    this._emitStatus()
  }

  _openSSE() {
    this._closeSSE()
    const req = http.request({ host: this.host, port: TCP_PORT, method: 'GET', path: '/events',
      headers: { 'x-sync-token': this.cfg.token, Accept: 'text/event-stream' } }, (res) => {
      if (res.statusCode === 401) { this._unauthorized(); return }
      if (res.statusCode !== 200) { this._dropConnection('خطأ في الاتصال'); return }
      this.sseLastData = Date.now()
      let buf = ''
      res.setEncoding('utf8')
      res.on('data', (chunk) => {
        this.sseLastData = Date.now()
        buf += chunk
        let i
        while ((i = buf.indexOf('\n\n')) >= 0) {
          const ev = buf.slice(0, i); buf = buf.slice(i + 2)
          if (ev.includes('data: changed')) this._scheduleSync(120)
        }
      })
      res.on('end', () => { if (this.sseReq === req) this._dropConnection('انقطع الاتصال بالسيرفر') })
      res.on('error', () => {})
    })
    req.on('error', () => { if (this.sseReq === req) this._dropConnection('انقطع الاتصال بالسيرفر') })
    req.setTimeout(0)
    req.end()
    this.sseReq = req
  }
  _closeSSE() {
    if (this.sseReq) { const r = this.sseReq; this.sseReq = null; try { r.destroy() } catch (e) {} }
    this.sseLastData = 0
  }

  _unauthorized() {
    this.cfg.token = null
    this._saveCfg()
    this._dropConnection('تم إلغاء الربط من الحاسبة رقم 1 — أعد الربط')
  }

  _scheduleSync(delay) {
    if (this.role !== 'client' || !this.connected) return
    if (this.syncTimer) return
    this.syncTimer = setTimeout(() => { this.syncTimer = null; this.runSync().catch(() => {}) }, delay)
  }

  async runSync(force = false) {
    if (this.role !== 'client' || !this.cfg.token) return { ok: false, error: 'غير مربوط' }
    if (this.pairing) return { ok: false, error: 'بانتظار إكمال الربط' }
    if (!this.connected) { await this._connect(); if (!this.connected) return { ok: false, error: this.lastError || 'غير متصل' } }
    if (this.syncRunning) { this.syncAgain = true; return { ok: true, queued: true } }
    this.syncRunning = true
    this._emitStatus({ syncing: true })
    let pushed = 0, pulled = 0
    try {
      for (let guard = 0; guard < 2000; guard++) {
        const prep = await this._rpc('clientPrepare', { limit: BATCH_LIMIT, maxBytes: BATCH_BYTES })
        const resp = await this._req(this.host, 'POST', '/sync', {
          pcNo: this.cfg.pcNo, cursor: prep.serverCursor, knownDbId: prep.serverDbId, changes: prep.changes, full: !!prep.fullPull
        }, 180000)
        pushed += prep.changes.length
        if (resp.reset) {
          await this._rpc('clientReset', { serverDbId: resp.dbId })
          continue
        }
        const r = await this._rpc('clientCommit', {
          changes: resp.changes, pushCursor: prep.pushCursor, pushDone: !prep.more,
          serverCursor: resp.cursor, serverDbId: resp.dbId, pullDone: !resp.more
        })
        pulled += r.applied || 0
        if (!prep.more && !resp.more) break
      }
      this.lastSyncAt = nowIso()
      this.lastError = null
      if (force || Date.now() - this.lastVerifyAt > 60000) await this._verify()
      return { ok: true, pushed, pulled, verified: this.verified }
    } catch (e) {
      if (e.status === 401) this._unauthorized()
      else if (e.message && /ECONNREFUSED|ECONNRESET|EHOSTUNREACH|ENETUNREACH|timeout|socket hang up/i.test(e.message)) this._dropConnection('انقطع الاتصال بالسيرفر')
      else this.lastError = 'خطأ مزامنة: ' + e.message
      return { ok: false, error: this.lastError || e.message }
    } finally {
      this.syncRunning = false
      this._emitStatus({ syncing: false, lastPushed: pushed, lastPulled: pulled })
      if (this.syncAgain) { this.syncAgain = false; this._scheduleSync(50) }
    }
  }

  // فحص التطابق: بصمة كل السجلات على الحاسبتين. عند اختلاف متكرر → إعادة مزامنة كاملة
  async _verify() {
    this.lastVerifyAt = Date.now()
    const [local, remote] = await Promise.all([
      this._rpc('digest', {}),
      this._req(this.host, 'GET', '/digest', null, 60000)
    ])
    if (local.hash === remote.hash) {
      this.mismatchCount = 0
      this.verified = { ok: true, at: nowIso(), counts: local.counts }
      return
    }
    this.mismatchCount++
    this.verified = { ok: false, at: nowIso(), counts: local.counts, remoteCounts: remote.counts }
    if (this.mismatchCount >= 2) {
      this.mismatchCount = 0
      await this._rpc('clientReset', { serverDbId: remote.dbId || null })
    }
    this.lastVerifyAt = Date.now() - 50000 // أعد الفحص بعد ~10 ثوانٍ
    this.syncAgain = true
  }

  // ---------- pairing ----------
  async pair({ host, username, passHash }) {
    if (this.cfg.pcNo === 1) return { ok: false, error: 'هذه الحاسبة رقم 1 (السيرفر). اختر رقماً آخر للحاسبة' }
    host = String(host || '').trim()
    if (!host) return { ok: false, error: 'لم يتم تحديد عنوان الحاسبة رقم 1' }
    const savedToken = this.cfg.token
    this.cfg.token = null
    this._stopClient()
    this.pairing = true   // لا مزامنة حتى يختار المستخدم (دمج / استبدال) ويُستدعى start()
    try {
      const ch = await this._req(host, 'POST', '/pair/challenge', {}, 5000)
      const proof = crypto.createHmac('sha256', passHash).update(ch.nonce).digest('hex')
      const r = await this._req(host, 'POST', '/pair', { nonce: ch.nonce, username, proof, pcNo: this.cfg.pcNo, hostname: os.hostname() }, 15000)
      this.cfg.token = r.token
      this.cfg.pairedServerId = r.serverId
      this.cfg.serverHost = host
      this.cfg.serverName = r.name
      this.cfg.enabled = true
      this._saveCfg()
      this.host = host
      return { ok: true, serverName: r.name, serverInfo: r.info || {} }
    } catch (e) {
      this.cfg.token = savedToken
      this.pairing = false
      if (this.role === 'client') this._startClient()
      const msg = e.status ? e.message : 'تعذّر الوصول إلى الحاسبة رقم 1 — تأكد أنها شغّالة والبرنامج مفتوح عليها وعلى نفس الراوتر'
      return { ok: false, error: msg }
    }
  }

  // ---------- firewall (Windows) ----------
  checkFirewall() {
    if (process.platform !== 'win32') { this.firewallOk = true; return Promise.resolve(true) }
    return new Promise((resolve) => {
      execFile('netsh', ['advfirewall', 'firewall', 'show', 'rule', 'name=Ajazat Sync TCP'], { windowsHide: true }, (err) => {
        this.firewallOk = !err
        this._emitStatus()
        resolve(this.firewallOk)
      })
    })
  }
  fixFirewall() {
    if (process.platform !== 'win32') return Promise.resolve({ ok: true })
    const exe = process.execPath
    const q = s => "'" + String(s).replace(/'/g, "''") + "'"
    const ps = [
      "$ErrorActionPreference = 'SilentlyContinue'",
      "Get-NetFirewallRule -DisplayName 'Ajazat Sync*' | Remove-NetFirewallRule",
      `New-NetFirewallRule -DisplayName 'Ajazat Sync TCP' -Direction Inbound -Protocol TCP -LocalPort ${TCP_PORT} -Action Allow -Profile Any | Out-Null`,
      `New-NetFirewallRule -DisplayName 'Ajazat Sync UDP' -Direction Inbound -Protocol UDP -LocalPort ${UDP_PORT} -Action Allow -Profile Any | Out-Null`,
      `$p = ${q(exe)}`,
      "Get-NetFirewallApplicationFilter -Program $p | Get-NetFirewallRule | Where-Object { $_.Action -eq 'Block' } | Remove-NetFirewallRule",
      "New-NetFirewallRule -DisplayName 'Ajazat Sync App' -Direction Inbound -Program $p -Action Allow -Profile Any | Out-Null"
    ].join('\r\n')
    const file = path.join(os.tmpdir(), 'ajazat-firewall.ps1')
    try { fs.writeFileSync(file, '﻿' + ps, 'utf8') } catch (e) { return Promise.resolve({ ok: false, error: e.message }) }
    return new Promise((resolve) => {
      const inner = `-NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -File "${file}"`
      const outer = `Start-Process -FilePath powershell.exe -Verb RunAs -Wait -WindowStyle Hidden -ArgumentList ${q(inner)}`
      const child = spawn('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-Command', outer], { windowsHide: true })
      child.on('error', (e) => resolve({ ok: false, error: e.message }))
      child.on('exit', async () => {
        const ok = await this.checkFirewall()
        resolve({ ok, error: ok ? null : 'لم يتم منح الإذن (اضغط "نعم" في نافذة Windows)' })
      })
    })
  }

  // ---------- IPC ----------
  _registerIpc() {
    const ipc = this.ipcMain
    ipc.on('sync-rpc-reply', (e, { id, result, error }) => {
      const p = this.pending.get(id)
      if (!p) return
      this.pending.delete(id); clearTimeout(p.t)
      if (error) p.reject(new Error(error)); else p.resolve(result)
    })
    ipc.on('sync-renderer-ready', () => {
      this.rendererReady = true
      this.start()
    })
    ipc.on('sync-get-config', (e) => { e.returnValue = this.publicCfg() })
    ipc.on('sync-local-change', () => {
      if (this.role === 'server') this._notifyPeers(null)
      else if (this.role === 'client') this._scheduleSync(250)
    })
    ipc.handle('sync-status', () => this._status())
    ipc.handle('sync-set-config', (e, { pcNo, enabled }) => {
      pcNo = Number(pcNo)
      if (!(pcNo >= 1 && pcNo <= 9)) return { ok: false, error: 'رقم غير صالح' }
      const prevRole = this.role, prevPc = this.cfg.pcNo
      if (pcNo !== prevPc) {
        // تغيير الرقم يلغي الربط السابق
        this.cfg.token = null; this.cfg.pairedServerId = null; this.cfg.serverName = null
      }
      this.cfg.pcNo = pcNo
      this.cfg.enabled = !!enabled
      this._saveCfg()
      this.start()
      return { ok: true, cfg: this.publicCfg(), prevRole }
    })
    ipc.handle('sync-discover', async () => this.discover(2500))
    ipc.handle('sync-pair', async (e, args) => this.pair(args))
    ipc.handle('sync-start', () => { this.start(); return { ok: true } })
    ipc.handle('sync-unpair', () => {
      this.cfg.token = null; this.cfg.pairedServerId = null; this.cfg.serverName = null
      this._saveCfg(); this.start(); return { ok: true }
    })
    ipc.handle('sync-revoke-all', () => {
      this.cfg.serverTokens = []; this._saveCfg()
      for (const c of this.sseClients) { try { c.res.end() } catch (e) {} }
      this.peers.clear(); this._emitStatus(); return { ok: true }
    })
    ipc.handle('sync-now', async () => {
      if (this.role === 'server') { this._notifyPeers(null); return { ok: true, server: true } }
      this.lastVerifyAt = 0
      return this.runSync(true)
    })
    ipc.handle('sync-firewall-check', () => this.checkFirewall())
    ipc.handle('sync-firewall-fix', () => this.fixFirewall())
    ipc.handle('sync-safety-backup', (e, { data }) => {
      try {
        const dir = path.join(this.app.getPath('userData'), 'sync-backups')
        fs.mkdirSync(dir, { recursive: true })
        const f = path.join(dir, `before-sync_${new Date().toISOString().replace(/[:.]/g, '-')}.json`)
        fs.writeFileSync(f, data, 'utf8')
        return { ok: true, file: f }
      } catch (err) { return { ok: false, error: err.message } }
    })
  }
}

module.exports = { SyncMain, TCP_PORT, UDP_PORT }
