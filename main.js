const { app, BrowserWindow, ipcMain, shell, dialog, screen } = require('electron')
const path = require('path')
const fs   = require('fs')

// مسار بيانات بديل (للاختبار فقط) — يجب أن يُضبط قبل أي استخدام لـ userData
if (process.env.AJAZAT_USERDATA) app.setPath('userData', process.env.AJAZAT_USERDATA)

const license = require('./license-main')
const updater = require('./updater')
const { SyncMain } = require('./sync-main')

let mainWindow

// ===== منع تشغيل البرنامج مرتين =====
// تشغيل نسختين بنفس الوقت يقفل قاعدة البيانات وذاكرة التفعيل على النسخة الثانية
// (فتظهر فارغة وتطلب رمز التفعيل من جديد) — لذلك النسخة الثانية تُغلق وتُظهر الأولى.
const gotLock = app.requestSingleInstanceLock()
if (!gotLock) {
  app.quit()
} else {
  app.on('second-instance', () => {
    if (mainWindow) {
      if (mainWindow.isMinimized()) mainWindow.restore()
      mainWindow.show()
      mainWindow.focus()
    }
  })
}

license.register(app, ipcMain)
let syncMain = null

function createWindow() {
  // حجم النافذة حسب المساحة الفعلية للشاشة (بعد التكبير وشريط المهام) — لا تتجاوز الشاشة أبداً
  const wa = screen.getPrimaryDisplay().workAreaSize
  const winW = Math.min(1400, wa.width)
  const winH = Math.min(900, wa.height)
  const smallScreen = wa.width < 1300 || wa.height < 800
  mainWindow = new BrowserWindow({
    width: winW,
    height: winH,
    center: true,
    minWidth: Math.min(800, wa.width),
    minHeight: Math.min(540, wa.height),
    frame: false,
    titleBarStyle: 'hidden',
    icon: path.join(__dirname, 'icon.ico'),
    webPreferences: {
      nodeIntegration: false,
      contextIsolation: true,
      preload: path.join(__dirname, 'preload.js')
    },
    backgroundColor: '#dbeafe',
    show: false
  })

  mainWindow.loadFile('index.html')

  // عند إعادة تحميل الواجهة: أوقف طلبات المزامنة المعلّقة حتى تجهز الواجهة من جديد
  mainWindow.webContents.on('did-start-loading', () => { if (syncMain) syncMain._rendererGone() })

  mainWindow.once('ready-to-show', () => {
    if (smallScreen) mainWindow.maximize()   // الشاشات الصغيرة: ملء الشاشة تلقائياً
    mainWindow.show()
  })

  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    // النوافذ الداخلية (تقارير الطباعة / عرض المرفقات) تُفتح كنافذة Electron حقيقية
    // وليست عبر النظام، حتى لا تظهر رسالة "You'll need a new app"
    if (url.startsWith('blob:') || url.startsWith('data:') || url.startsWith('about:')) {
      return {
        action: 'allow',
        overrideBrowserWindowOptions: {
          width: 1000,
          height: 720,
          autoHideMenuBar: true,
          backgroundColor: '#ffffff',
          webPreferences: { contextIsolation: true, nodeIntegration: false }
        }
      }
    }
    // الروابط الخارجية الحقيقية (http/https) تُفتح في المتصفح
    if (url.startsWith('http://') || url.startsWith('https://')) {
      shell.openExternal(url)
    }
    return { action: 'deny' }
  })
}

app.whenReady().then(() => {
  if (!gotLock) return
  syncMain = new SyncMain(app, ipcMain, () => mainWindow)
  createWindow()
  // إشعار التحديث (يفحص موقع ALNOOR ويُظهر شريط تحديث بالواجهة)
  updater.init({ key: 'ajazat', send: info => { if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send('update:available', info) } })
})
app.on('window-all-closed', () => app.quit())
app.on('before-quit', () => { try { if (syncMain) syncMain.stop() } catch (e) {} })

// ===== نافذة التحكم =====
ipcMain.on('window-minimize', () => mainWindow.minimize())
ipcMain.on('window-maximize', () => {
  if (mainWindow.isMaximized()) mainWindow.unmaximize()
  else mainWindow.maximize()
})
ipcMain.on('window-close', () => mainWindow.close())
ipcMain.handle('window-is-maximized', () => mainWindow.isMaximized())

// ===== نظام النسخ الاحتياطي =====

// اختيار مجلد
ipcMain.handle('backup-choose-folder', async () => {
  const result = await dialog.showOpenDialog(mainWindow, {
    title: 'اختر مجلد النسخ الاحتياطي',
    properties: ['openDirectory', 'createDirectory']
  })
  if (result.canceled || !result.filePaths.length) return null
  return result.filePaths[0]
})

// حفظ نسخة احتياطية
ipcMain.handle('backup-save', async (event, { folderPath, fileName, data }) => {
  try {
    if (!fs.existsSync(folderPath)) {
      fs.mkdirSync(folderPath, { recursive: true })
    }
    const filePath = path.join(folderPath, fileName)
    fs.writeFileSync(filePath, data, 'utf8')
    return { ok: true, filePath }
  } catch (e) {
    return { ok: false, error: e.message }
  }
})

// قراءة ملفات المجلد (لاستعادة النسخ)
ipcMain.handle('backup-list-files', async (event, folderPath) => {
  try {
    if (!fs.existsSync(folderPath)) return { ok: false, files: [] }
    const files = fs.readdirSync(folderPath)
      .filter(f => f.startsWith('backup_') && f.endsWith('.json'))
      .sort()
      .reverse()
    return { ok: true, files }
  } catch (e) {
    return { ok: false, files: [], error: e.message }
  }
})

// قراءة ملف نسخة احتياطية
ipcMain.handle('backup-read-file', async (event, { folderPath, fileName }) => {
  try {
    const filePath = path.join(folderPath, fileName)
    const data = fs.readFileSync(filePath, 'utf8')
    return { ok: true, data }
  } catch (e) {
    return { ok: false, error: e.message }
  }
})

// حذف ملفات قديمة
ipcMain.handle('backup-prune', async (event, { folderPath, keep }) => {
  try {
    const files = fs.readdirSync(folderPath)
      .filter(f => f.startsWith('backup_') && f.endsWith('.json'))
      .sort()
    const toDelete = files.slice(0, Math.max(0, files.length - keep))
    for (const f of toDelete) {
      fs.unlinkSync(path.join(folderPath, f))
    }
    return { ok: true }
  } catch (e) {
    return { ok: false, error: e.message }
  }
})

// فتح مجلد في مستكشف الملفات
ipcMain.handle('backup-open-folder', async (event, folderPath) => {
  if (folderPath && fs.existsSync(folderPath)) {
    shell.openPath(folderPath)
    return { ok: true }
  }
  return { ok: false }
})

// التحقق من وجود المجلد
ipcMain.handle('backup-check-folder', async (event, folderPath) => {
  if (!folderPath) return { ok: false }
  return { ok: fs.existsSync(folderPath) }
})
