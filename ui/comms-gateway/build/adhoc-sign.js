// macOS only: give the app an ad-hoc signature. Apple Silicon refuses to start an app with no valid signature at all ("is damaged");
// an ad-hoc one is enough to start it (the first time: right-click, Open). Real distribution needs an Apple Developer ID certificate.
const { execFileSync } = require('node:child_process')
const path = require('node:path')
exports.default = async function (ctx) {
  if (ctx.electronPlatformName !== 'darwin') return
  const app = path.join(ctx.appOutDir, `${ctx.packager.appInfo.productFilename}.app`)
  execFileSync('codesign', ['--force', '--deep', '--sign', '-', app], { stdio: 'inherit' })
}
