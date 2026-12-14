// يجمع الملفين النهائيين فقط في مجلد release حتى لا تختلط عليك ملفات dist
//   Ajazat-Portable-x.y.z.exe  → نسخة تفتح مباشرة بدون تنصيب (للتجربة أو للنقل بفلاش)
//   Ajazat-Setup-x.y.z.exe     → نسخة تنصيب للزبائن
// ملاحظة: مجلد dist/win-unpacked مؤقت للبناء فقط — الـ exe الموجود بداخله لا يعمل لوحده إذا نُقل.
const fs = require('fs')
const path = require('path')
const root = path.join(__dirname, '..')
const dist = path.join(root, 'dist')
const out = path.join(root, 'release')
const version = require(path.join(root, 'package.json')).version
fs.mkdirSync(out, { recursive: true })
const wanted = [`Ajazat-Portable-${version}.exe`, `Ajazat-Setup-${version}.exe`]
let n = 0
for (const f of wanted) {
  const src = path.join(dist, f)
  if (fs.existsSync(src)) { fs.copyFileSync(src, path.join(out, f)); n++; console.log('  ✔ release/' + f) }
}
console.log(n ? `\nجاهز: ${n} ملف في مجلد release` : 'لم يتم العثور على ملفات البناء')
