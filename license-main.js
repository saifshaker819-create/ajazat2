'use strict'
// ==================== حفظ التفعيل الدائم ====================
// التفعيل يُحفظ في 3 أماكن مختلفة على القرص (موقّعة بـ HMAC) بدل ذاكرة المتصفح فقط.
// إذا ضاع أحدها (انقطاع كهرباء / تنظيف / إعادة تنصيب) يُستعاد من الباقي ويُصلَح تلقائياً.
const fs     = require('fs')
const path   = require('path')
const os     = require('os')
const crypto = require('crypto')

const SECRET = 'ajz-lic-7f3c91e2-SsAaIiFf-perm-v2'
const FILE   = 'license.dat'

function _sign(type, activatedAt) {
  return crypto.createHmac('sha256', SECRET).update(`${type}|${activatedAt}`).digest('hex')
}

function _locations(app) {
  const list = [path.join(app.getPath('userData'), FILE)]
  const programData = process.env.ProgramData || process.env.ALLUSERSPROFILE
  if (programData) list.push(path.join(programData, 'AjazatLeaves', FILE))
  const localApp = process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local')
  list.push(path.join(localApp, 'AjazatLeaves', FILE))
  if (process.platform !== 'win32') list.push(path.join(os.homedir(), '.ajazat-leaves', FILE))
  return [...new Set(list)]
}

function _readOne(p) {
  try {
    const d = JSON.parse(fs.readFileSync(p, 'utf8'))
    if (!d || !d.type || !d.activatedAt || d.sig !== _sign(d.type, d.activatedAt)) return null
    if (d.type !== 'perm' && d.type !== 'week' && d.type !== 'trial') return null
    return { type: d.type, activatedAt: d.activatedAt }
  } catch (e) { return null }
}

function _writeOne(p, lic) {
  try {
    fs.mkdirSync(path.dirname(p), { recursive: true })
    const body = JSON.stringify({ ...lic, sig: _sign(lic.type, lic.activatedAt) })
    const tmp = p + '.tmp'
    fs.writeFileSync(tmp, body, 'utf8')
    fs.renameSync(tmp, p)
    return true
  } catch (e) { return false }
}

// الأفضل: الدائمي يغلب الأسبوعي، والأسبوعي يغلب التجريبي.
// بين الأسبوعيين الأحدث، وبين التجريبيين الأقدم (حتى لا تُمدَّد التجربة بحذف إحدى النسخ)
const _RANK = { trial: 1, week: 2, perm: 3 }
function _best(list) {
  let best = null
  for (const l of list) {
    if (!l) continue
    if (!best) { best = l; continue }
    if (_RANK[l.type] > _RANK[best.type]) { best = l; continue }
    if (l.type === best.type) {
      if (l.type === 'week' && l.activatedAt > best.activatedAt) best = l
      if (l.type === 'trial' && l.activatedAt < best.activatedAt) best = l
    }
  }
  return best
}

function getLicense(app) {
  const locs = _locations(app)
  const found = locs.map(_readOne)
  const best = _best(found)
  if (best) {
    // إصلاح النسخ المفقودة أو التالفة تلقائياً
    locs.forEach((p, i) => {
      const f = found[i]
      if (!f || f.type !== best.type || f.activatedAt !== best.activatedAt) _writeOne(p, best)
    })
  }
  return best
}

function setLicense(app, type, activatedAt) {
  if (type !== 'perm' && type !== 'week' && type !== 'trial') return getLicense(app)
  const current = getLicense(app)
  if (current && current.type === 'perm' && type !== 'perm') return current // لا تنزيل من دائمي إلى أسبوعي
  if (type === 'trial' && current) return current // التجربة تبدأ مرة واحدة فقط ولا تُعاد
  const lic = { type, activatedAt: Number(activatedAt) || Date.now() }
  let ok = 0
  for (const p of _locations(app)) if (_writeOne(p, lic)) ok++
  return ok ? lic : null
}

function register(app, ipcMain) {
  ipcMain.on('license-get', (e) => { try { e.returnValue = getLicense(app) } catch (err) { e.returnValue = null } })
  ipcMain.on('license-set', (e, { type, activatedAt }) => {
    try { e.returnValue = setLicense(app, type, activatedAt) } catch (err) { e.returnValue = null }
  })
}

module.exports = { register, getLicense, setLicense }
