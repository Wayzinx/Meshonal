import { devNull } from 'node:os'
import { defineConfig } from 'vitest/config'

export default defineConfig({
  test: {
    include: ['packages/*/src/**/*.test.ts', 'packages/*/test/**/*.test.ts'],
    exclude: ['**/node_modules/**'],
    // 很多用例会拉起子进程（CLI / harness 适配器），机器负载高时 5s 默认值会偶发超时。
    testTimeout: 20_000,
    env: {
      // 不让开发机上的 cca 账号（~/.claude-accounts）混进 harness 注册表
      MESHONAL_CLAUDE_ACCOUNTS: 'off',
      // 临时仓库不读开发机的 git 设置：全局提交钩子会让每次提交多花几秒，结果也会因人而异
      GIT_CONFIG_GLOBAL: devNull,
      GIT_CONFIG_NOSYSTEM: '1',
    },
  },
})
