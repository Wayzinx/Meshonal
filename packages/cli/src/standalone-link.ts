import { parseCliArgs } from './args.js'
import { runLinkCommand } from './link.js'
import { runLinkServiceCommand } from './link-service.js'
import { runWorkerCommand } from './worker.js'

const usage = `用法：
  1) 首次配对或前台运行（默认）：
     node meshonal-link.mjs --hub URL --space ID --node ID [--harness auto|内置AgentID] [--project DIR] [--tag LABEL]... [--agent id=cmd]... [--dir DIR]... [--workspace-root DIR]... [--concurrency N] [--worktree] [--relink]
  2) 直接通过 stdin 传入 token 运行（SSH 托管直连使用）：
     node meshonal-link.mjs worker --hub URL --space ID --node ID --harness auto|... --project DIR [--tag LABEL]... [--dir DIR]... [--workspace-root DIR]... [--concurrency N] [--worktree]
  3) 安装 / 卸载后台常驻服务（Mac launchd / Linux systemd --user，先完成一次配对）：
     node meshonal-link.mjs install-service --hub URL --space ID --node ID [--harness auto|...] [--project DIR] [--tag LABEL]... [--dir DIR]... [--workspace-root DIR]... [--concurrency N] [--worktree] [--dry-run]
     node meshonal-link.mjs uninstall-service --space ID --node ID [--dry-run]
  --workspace-root 上报指定专用目录下一级非隐藏子目录，不跟随符号链接；含主目录和 --dir 合计最多 16 项。`

try {
  const raw = process.argv.slice(2)
  const first = raw[0]
  const mode = first === 'worker' || first === 'install-service' || first === 'uninstall-service' ? first : 'link'
  const rest = mode === 'link' ? raw : raw.slice(1)
  const cli = parseCliArgs([mode, ...rest])
  if (cli.options.help) console.log(usage)
  else if (mode === 'worker') {
    cli.options.project ??= process.cwd()
    process.exitCode = await runWorkerCommand(cli)
  } else if (mode === 'install-service' || mode === 'uninstall-service') {
    cli.options.project ??= process.cwd()
    process.exitCode = await runLinkServiceCommand(mode, cli)
  } else {
    cli.options.project ??= process.cwd()
    process.exitCode = await runLinkCommand(cli)
  }
} catch (error) {
  console.error(error instanceof Error ? error.message : '连接 Hub 失败')
  process.exitCode = 1
}
