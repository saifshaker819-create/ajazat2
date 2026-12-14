'use strict';
// ════════════════════════════════════════════════════════════
//  إشعار التحديث: يفحص آخر إصدار منشور على موقع ALNOOR ويُبلغ الواجهة
//  • لا يحتاج أي توكن داخل البرنامج (الموقع هو من يقرأ GitHub).
//  • لا يثبّت شيئاً تلقائياً: عند الضغط على "تنزيل" يُفتح رابط التنزيل في المتصفح.
//  • أي فشل بالشبكة يُتجاهل بصمت ولا يؤثر على عمل البرنامج.
// ════════════════════════════════════════════════════════════
const { app, ipcMain, shell, net } = require('electron');

const SITE = 'https://alnoor-iota.vercel.app';
const FIRST_CHECK_MS = 10 * 1000;
const EVERY_MS = 6 * 60 * 60 * 1000;

function parseVer(v) {
  const m = /^v?(\d+(?:\.\d+){0,3})$/.exec(String(v || '').trim());
  return m ? m[1].split('.').map(Number) : null;
}
function isNewer(a, b) { // هل a أحدث من b ؟
  const x = parseVer(a), y = parseVer(b);
  if (!x || !y) return false;
  for (let i = 0; i < Math.max(x.length, y.length); i++) {
    const p = x[i] || 0, q = y[i] || 0;
    if (p !== q) return p > q;
  }
  return false;
}

// key: مفتاح البرنامج في الموقع (archive | ajazat) ، send(info): يرسل للواجهة
function init({ key, send }) {
  // للاختبار فقط (وليس في النسخة المثبّتة): تغيير عنوان الموقع
  const base = (!app.isPackaged && process.env.UPDATE_API_BASE) || SITE;
  let latest = null;

  async function check() {
    try {
      const res = await net.fetch(`${base}/api/release?app=${encodeURIComponent(key)}`,
        { headers: { 'User-Agent': 'alnoor-app-updater' }, signal: AbortSignal.timeout(10000) });
      if (!res.ok) return latest;
      const j = await res.json();
      if (j && isNewer(j.version, app.getVersion())) {
        const fresh = !latest || latest.version !== String(j.version);
        latest = { version: String(j.version), current: app.getVersion(), url: `${base}/api/download?app=${encodeURIComponent(key)}` };
        if (fresh) { try { send(latest); } catch (e) {} }
      }
    } catch (e) { /* لا إنترنت أو الموقع غير متاح */ }
    return latest;
  }

  ipcMain.handle('update:check', async () => latest || (await check()));
  ipcMain.handle('update:open', async () => {
    if (!latest) return false;
    try { await shell.openExternal(latest.url); return true; } catch (e) { return false; }
  });

  setTimeout(check, FIRST_CHECK_MS);
  setInterval(check, EVERY_MS).unref?.();
  return { check };
}

module.exports = { init, isNewer };
