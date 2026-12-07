# @meshonal/mobile（iOS & Android）

Meshonal 手机端伴侣 App，基于 **Expo / React Native**（一套 TypeScript 代码覆盖 iPhone 与 Android），设计见 [docs/design/47-手机端App.md](../../docs/design/47-手机端App.md)。

## 已实现功能（MVP-1）

- **一次性二维码扫码配对 & 直连自托管 Hub**：支持局域网、Tailscale 或公网 HTTPS；令牌前缀 `mt_`，服务端仅落盘 SHA-256 哈希，手机端存于系统钥匙串（iOS Keychain / Android Keystore），随时可在电脑端或另一台手机上吊销。
- **个人管家 & 我的设备 Agent 实时流式对话**：
  - 底部「跟谁对话」面板切换个人管家或你账号下的 Mac / Linux 电脑与 Claude Code / Codex / Antigravity 等 Agent；
  - 支持选择授权目录、工作方式（直接改 / 独立 worktree / 只读）与模型；
  - 实时流式输出（RN `XMLHttpRequest.onprogress` 逐帧接收）、可折叠思考摘要、工具动作行、可视化块（提示、指标、清单与追问按钮；表格、泳道、条形图、时间线暂不渲染）、内嵌提案审批卡（批准 / 拒绝 / 撤销，删除类需输入目标确认）与随时停止打断；
  - 前后台自动切换（退后台断流省电，回前台自动重连并静默补拉完整对话）。
- **可选退后台推送**：支持 Expo Push（iOS APNs / Android FCM）或自建推送网关（`MESHONAL_MOBILE_PUSH_URL`），载荷只含短状态与 `threadId`，绝不泄露代码与正文。

## 真机快速联调

### 1. 让手机能访问 Hub

非回环监听时控制台 API 必须有身份网关或内置登录（[设计 17](../../docs/design/17-文件系统与沙箱.md)），所以**不要**在单人本机模式下直接 `serve --host 0.0.0.0`：那样连本机控制台也会 401，生不出配对码。二选一：

- **单人本机模式（推荐）**：Hub 保持默认回环监听，用 Tailscale 把它暴露成 HTTPS（顺带解决 iOS / Android 拦截明文 HTTP 的问题）：
  ```bash
  npm run meshonal -- serve                # 默认 127.0.0.1:4870
  tailscale serve --bg 4870                # 得到 https://<机器名>.<tailnet>.ts.net
  ```
  经反代进来的请求没有手机令牌一律 401，只有配对兑换和带 `mt_` 令牌的请求能用。
- **局域网直连**：先按 [设计 44](../../docs/design/44-内置登录与团队账号.md) 启用内置登录，再 `serve --host 0.0.0.0`，在控制台登录后配对。身份网关部署时，网关要放行带 `Authorization: Bearer mt_...` 的 `/api/*` 和 `/api/mobile/pair/exchange`。

### 2. 生成一次性配对二维码（5 分钟有效，扫一次作废）

- **Web 控制台**：「我的设备 → 配对手机」或「账号 → 扫码配对手机」，把地址改成第 1 步手机能访问的地址后点「刷新二维码」（配了 `MESHONAL_PUBLIC_URL` 时默认就用它）；
- **CLI**（只对本机回环监听的 Hub 有效）：
  ```bash
  npm run meshonal -- mobile pair --url https://<机器名>.<tailnet>.ts.net
  ```

### 3. 启动 App

```bash
npx tsc -b packages/core       # 仓库根目录执行：tsconfig 从 packages/core/dist 取协议类型
cd packages/mobile
npm install
npx expo start
```

用手机上的 **Expo Go** 扫终端里的 Expo 二维码打开 App，再在 App 里「扫描配对二维码」扫第 2 步的码。从系统相机或其他 App 打开 `meshonal://pair` 链接只会预填配对页，需要你核对 Hub 地址后手动点「连接 Hub」。

### 推送

推送走 Expo Push，需要 EAS 项目：在 `packages/mobile` 运行 `npx eas init`（写入 `extra.eas.projectId`），Android 还要在 EAS 配好 FCM 凭据，然后重新打包。没有 projectId 时 App 会直接提示无法开启推送；Expo Go 在 Android 上不支持远程推送，要用自己打的包。服务端可用 `MESHONAL_MOBILE_PUSH=off` 关闭，或用 `MESHONAL_MOBILE_PUSH_URL` 指向自建网关。

### 明文 HTTP

能用 HTTPS 就用 HTTPS。Android 正式包默认禁止明文 HTTP，本工程用 `plugins/with-android-cleartext.js` 放开，以便连 `http://局域网 IP`；iOS 正式包对 `http://` 加域名的地址（如 `http://xxx.ts.net`）会被 ATS 拦截。

## 打包独立安装包（iOS `.ipa` / Android `.apk`）

- **云构建（推荐，不依赖本机 Xcode / Android Studio）**：
  ```bash
  cd packages/mobile
  npx eas login
  npx eas build -p android --profile preview   # 输出可直接安装的 Android APK
  npx eas build -p ios --profile preview       # 输出 iOS Ad-Hoc / TestFlight 包
  ```
- **本地构建**（需先在本机安装完整 Xcode 与 Android Studio / SDK）：
  ```bash
  cd packages/mobile
  npx expo prebuild
  npx expo run:ios
  npx expo run:android
  ```

## 校验命令

```bash
cd packages/mobile
npm run typecheck   # TypeScript 严格检查
npm test            # 核心单测 + 真实 @meshonal/server 端到端闭环测试（根目录 npx vitest run 也会收进来）
```
