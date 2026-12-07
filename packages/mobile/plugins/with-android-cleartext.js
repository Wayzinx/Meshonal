// Android 9+ 的正式包（含 EAS preview APK）默认禁止明文 HTTP，自托管 Hub 常用 http://局域网 IP，
// 不放开会在发版包里报 "Network request failed"。能用 HTTPS（如 tailscale serve）时仍优先 HTTPS。
const { withAndroidManifest } = require('expo/config-plugins')

module.exports = function withAndroidCleartext(config) {
  return withAndroidManifest(config, (cfg) => {
    const app = cfg.modResults.manifest.application?.[0]
    if (app) app.$['android:usesCleartextTraffic'] = 'true'
    return cfg
  })
}
