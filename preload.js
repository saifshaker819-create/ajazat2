const { contextBridge, ipcRenderer } = require('electron')

contextBridge.exposeInMainWorld('electronAPI', {
  // إشعار التحديث
  update: {
    check:       () => ipcRenderer.invoke('update:check'),
    open:        () => ipcRenderer.invoke('update:open'),
    onAvailable: cb => { ipcRenderer.on('update:available', (e, info) => cb(info)) },
  },

  // نافذة التحكم
  minimize:    () => ipcRenderer.send('window-minimize'),
  maximize:    () => ipcRenderer.send('window-maximize'),
  close:       () => ipcRenderer.send('window-close'),
  isMaximized: () => ipcRenderer.invoke('window-is-maximized'),

  // نظام النسخ الاحتياطي
  backup: {
    chooseFolder:  ()                          => ipcRenderer.invoke('backup-choose-folder'),
    save:          (folderPath, fileName, data) => ipcRenderer.invoke('backup-save', { folderPath, fileName, data }),
    listFiles:     (folderPath)                => ipcRenderer.invoke('backup-list-files', folderPath),
    readFile:      (folderPath, fileName)      => ipcRenderer.invoke('backup-read-file', { folderPath, fileName }),
    prune:         (folderPath, keep)          => ipcRenderer.invoke('backup-prune', { folderPath, keep }),
    openFolder:    (folderPath)                => ipcRenderer.invoke('backup-open-folder', folderPath),
    checkFolder:   (folderPath)                => ipcRenderer.invoke('backup-check-folder', folderPath),
  },

  // التفعيل الدائم (محفوظ على القرص في 3 أماكن)
  license: {
    get: ()                   => ipcRenderer.sendSync('license-get'),
    set: (type, activatedAt)  => ipcRenderer.sendSync('license-set', { type, activatedAt }),
  },

  // المزامنة عبر الشبكة المحلية
  sync: {
    getConfig:     ()       => ipcRenderer.sendSync('sync-get-config'),
    setConfig:     (cfg)    => ipcRenderer.invoke('sync-set-config', cfg),
    status:        ()       => ipcRenderer.invoke('sync-status'),
    discover:      ()       => ipcRenderer.invoke('sync-discover'),
    pair:          (args)   => ipcRenderer.invoke('sync-pair', args),
    start:         ()       => ipcRenderer.invoke('sync-start'),
    unpair:        ()       => ipcRenderer.invoke('sync-unpair'),
    revokeAll:     ()       => ipcRenderer.invoke('sync-revoke-all'),
    syncNow:       ()       => ipcRenderer.invoke('sync-now'),
    firewallCheck: ()       => ipcRenderer.invoke('sync-firewall-check'),
    firewallFix:   ()       => ipcRenderer.invoke('sync-firewall-fix'),
    safetyBackup:  (data)   => ipcRenderer.invoke('sync-safety-backup', { data }),
    localChanged:  ()       => ipcRenderer.send('sync-local-change'),
    rendererReady: ()       => ipcRenderer.send('sync-renderer-ready'),
    onRpc: (handler) => ipcRenderer.on('sync-rpc', async (e, { id, method, params }) => {
      try {
        const result = await handler(method, params)
        ipcRenderer.send('sync-rpc-reply', { id, result })
      } catch (err) {
        ipcRenderer.send('sync-rpc-reply', { id, error: String((err && err.message) || err) })
      }
    }),
    onStatus: (cb) => ipcRenderer.on('sync-status', (e, st) => cb(st)),
  }
})
