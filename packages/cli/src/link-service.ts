import { execFile } from 'node:child_process'
import { mkdir, realpath, rm, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'
import { promisify } from 'node:util'
import { parsePositiveInt, UsageError, type ParsedCli } from './args.js'
import { teamEndpoint, teamId } from './team-transport.js'
import { workerDirectories } from './worker-harness.js'

const execFileAsync = promisify(execFile)

export interface LinkServiceOptions {
  hub: string
  space: string
  node: string
  project: string
  harness?: string
  tags?: string[]
  agents?: string[]
  dirs?: string[]
  workspaceRoots?: string[]
  concurrency?: number
  worktree?: boolean
  scriptPath?: string
  dryRun?: boolean
  platform?: NodeJS.Platform
  home?: string
}

const xmlEscape = (value: string) => value
  .replaceAll('&', '&amp;')
  .replaceAll('<', '&lt;')
  .replaceAll('>', '&gt;')
  .replaceAll('"', '&quot;')
  .replaceAll("'", '&apos;')

const systemdQuote = (value: string) => `"${value.replaceAll('\\', '\\\\').replaceAll('"', '\\"')}"`

const safeUnit = (value: string) => value.replace(/[^A-Za-z0-9._-]/g, '_')

// 安装时设置的路径配置要带进服务：否则常驻进程找不到配对时写下的凭据（MESHONAL_LINK_DIR）或运维指定的 Codex 目录
const CARRIED_ENV = ['MESHONAL_LINK_DIR', 'MESHONAL_WORKER_CODEX_HOME', 'MESHONAL_SECRETS_FILE'] as const

export function linkServiceEnv(pathEnv: string, env: NodeJS.ProcessEnv = process.env): Record<string, string> {
  const out: Record<string, string> = { PATH: pathEnv, MESHONAL_LINK_MANAGED: '1' }
  for (const key of CARRIED_ENV) {
    const value = env[key]
    if (value) out[key] = value
  }
  return out
}

export function buildLinkServiceArgs(options: LinkServiceOptions): string[] {
  const script = options.scriptPath ?? resolve(process.argv[1] ?? join(homedir(), 'Downloads', 'meshonal-link.mjs'))
  const args = [
    process.execPath,
    script,
    '--hub', options.hub,
    '--space', options.space,
    '--node', options.node,
    '--project', options.project,
  ]
  if (options.harness && options.harness !== 'codex') args.push('--harness', options.harness)
  for (const tag of options.tags ?? []) args.push('--tag', tag)
  for (const agent of options.agents ?? []) args.push('--agent', agent)
  for (const dir of options.dirs ?? []) args.push('--dir', resolve(dir))
  for (const root of options.workspaceRoots ?? []) args.push('--workspace-root', resolve(root))
  if (options.concurrency !== undefined) args.push('--concurrency', String(options.concurrency))
  if (options.worktree) args.push('--worktree')
  return args
}

export function renderLaunchdPlist(label: string, programArgs: string[], cwd: string, logDir: string, env: Record<string, string>): string {
  const argsXml = programArgs.map(arg => `    <string>${xmlEscape(arg)}</string>`).join('\n')
  const envXml = Object.entries(env).map(([key, value]) => `    <key>${xmlEscape(key)}</key>\n    <string>${xmlEscape(value)}</string>`).join('\n')
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>${xmlEscape(label)}</string>
  <key>ProgramArguments</key>
  <array>
${argsXml}
  </array>
  <key>WorkingDirectory</key>
  <string>${xmlEscape(cwd)}</string>
  <key>EnvironmentVariables</key>
  <dict>
${envXml}
  </dict>
  <key>RunAtLoad</key>
  <true/>
  <key>KeepAlive</key>
  <true/>
  <key>StandardOutPath</key>
  <string>${xmlEscape(join(logDir, `${label}.log`))}</string>
  <key>StandardErrorPath</key>
  <string>${xmlEscape(join(logDir, `${label}.err.log`))}</string>
</dict>
</plist>
`
}

export function renderSystemdUnit(description: string, programArgs: string[], cwd: string, env: Record<string, string>): string {
  const execStart = programArgs.map(systemdQuote).join(' ')
  // Environment= 会展开 % 说明符，值里的 % 要写成 %%
  const envLines = Object.entries(env).map(([key, value]) => `Environment=${systemdQuote(`${key}=${value.replaceAll('%', '%%')}`)}`).join('\n')
  return `[Unit]
Description=${description}
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
WorkingDirectory=${cwd}
${envLines}
ExecStart=${execStart}
Restart=always
RestartSec=5

[Install]
WantedBy=default.target
`
}

export async function installLinkService(options: LinkServiceOptions): Promise<{
  platform: 'mac' | 'linux'
  serviceName: string
  unitPath: string
  logPath?: string
  activated: boolean
  note?: string
}> {
  const platform = options.platform ?? process.platform
  if (platform !== 'darwin' && platform !== 'linux') {
    throw new UsageError('后台服务安装目前仅支持 macOS (launchd) 和 Linux (systemd --user)')
  }
  teamEndpoint({ hub: options.hub, space: options.space, node: options.node })
  const { cwd, home: resolvedHome } = await workerDirectories(options.project)
  const home = options.home ? await realpath(options.home) : resolvedHome
  const programArgs = buildLinkServiceArgs({ ...options, project: cwd })
  const env = linkServiceEnv(process.env.PATH ?? '/usr/local/bin:/usr/bin:/bin')
  const linkDir = process.env.MESHONAL_LINK_DIR ?? join(home, '.meshonal-link')
  const logDir = join(linkDir, 'logs')

  if (platform === 'darwin') {
    const label = `dev.meshonal.link.${safeUnit(options.space)}.${safeUnit(options.node)}`
    const agentsDir = join(home, 'Library', 'LaunchAgents')
    const unitPath = join(agentsDir, `${label}.plist`)
    const content = renderLaunchdPlist(label, programArgs, cwd, logDir, env)
    await mkdir(agentsDir, { recursive: true })
    await mkdir(logDir, { recursive: true, mode: 0o700 })
    await writeFile(unitPath, content, { mode: 0o644 })
    if (options.dryRun) {
      return { platform: 'mac', serviceName: label, unitPath, logPath: join(logDir, `${label}.log`), activated: false, note: 'dry-run 模式未加载 launchctl' }
    }
    const uid = process.getuid?.()
    try {
      if (uid !== undefined) {
        await execFileAsync('launchctl', ['bootout', `gui/${uid}`, unitPath], { timeout: 10_000 }).catch(() => {})
        await execFileAsync('launchctl', ['bootstrap', `gui/${uid}`, unitPath], { timeout: 10_000 })
      } else {
        await execFileAsync('launchctl', ['load', '-w', unitPath], { timeout: 10_000 })
      }
      return { platform: 'mac', serviceName: label, unitPath, logPath: join(logDir, `${label}.log`), activated: true }
    } catch (error) {
      return {
        platform: 'mac', serviceName: label, unitPath, logPath: join(logDir, `${label}.log`), activated: false,
        note: `已写入 LaunchAgent，但自动加载失败（${error instanceof Error ? error.message : String(error)}）；请手动运行：launchctl load -w '${unitPath}'`,
      }
    }
  }

  const serviceName = `meshonal-link-${safeUnit(options.space)}-${safeUnit(options.node)}.service`
  const unitDir = join(home, '.config', 'systemd', 'user')
  const unitPath = join(unitDir, serviceName)
  const content = renderSystemdUnit(`Meshonal Link (${options.space}/${options.node})`, programArgs, cwd, env)
  await mkdir(unitDir, { recursive: true })
  await writeFile(unitPath, content, { mode: 0o644 })
  if (options.dryRun) {
    return { platform: 'linux', serviceName, unitPath, activated: false, note: 'dry-run 模式未启用 systemd --user' }
  }
  try {
    await execFileAsync('systemctl', ['--user', 'daemon-reload'], { timeout: 10_000 })
    await execFileAsync('systemctl', ['--user', 'enable', '--now', serviceName], { timeout: 10_000 })
    return { platform: 'linux', serviceName, unitPath, activated: true }
  } catch (error) {
    return {
      platform: 'linux', serviceName, unitPath, activated: false,
      note: `已写入 systemd 用户服务，但当前会话无法连接 systemd --user（${error instanceof Error ? error.message : String(error)}）；可手动运行：systemctl --user enable --now ${serviceName}`,
    }
  }
}

export async function uninstallLinkService(options: {
  space: string
  node: string
  dryRun?: boolean
  platform?: NodeJS.Platform
  home?: string
}): Promise<{ serviceName: string; unitPath: string; removed: boolean }> {
  const platform = options.platform ?? process.platform
  if (platform !== 'darwin' && platform !== 'linux') {
    throw new UsageError('后台服务卸载目前仅支持 macOS 和 Linux')
  }
  if (!teamId(options.space) || !teamId(options.node)) throw new UsageError('空间或节点 ID 不合法')
  const home = options.home ? await realpath(options.home) : await realpath(homedir())
  if (platform === 'darwin') {
    const label = `dev.meshonal.link.${safeUnit(options.space)}.${safeUnit(options.node)}`
    const unitPath = join(home, 'Library', 'LaunchAgents', `${label}.plist`)
    if (!options.dryRun) {
      const uid = process.getuid?.()
      if (uid !== undefined) await execFileAsync('launchctl', ['bootout', `gui/${uid}`, unitPath], { timeout: 10_000 }).catch(() => {})
      else await execFileAsync('launchctl', ['unload', '-w', unitPath], { timeout: 10_000 }).catch(() => {})
      await rm(unitPath, { force: true })
    }
    return { serviceName: label, unitPath, removed: !options.dryRun }
  }
  const serviceName = `meshonal-link-${safeUnit(options.space)}-${safeUnit(options.node)}.service`
  const unitPath = join(home, '.config', 'systemd', 'user', serviceName)
  if (!options.dryRun) {
    await execFileAsync('systemctl', ['--user', 'disable', '--now', serviceName], { timeout: 10_000 }).catch(() => {})
    await rm(unitPath, { force: true })
    await execFileAsync('systemctl', ['--user', 'daemon-reload'], { timeout: 10_000 }).catch(() => {})
  }
  return { serviceName, unitPath, removed: !options.dryRun }
}

export async function runLinkServiceCommand(action: 'install-service' | 'uninstall-service', { options, positionals }: ParsedCli): Promise<number> {
  const { hub, space, node, project, harness, tag, agent, dir, workspaceRoots, concurrency, worktree, dryRun } = options
  if (action === 'uninstall-service') {
    if (positionals.length || !space || node?.length !== 1 || !node[0]) {
      throw new UsageError('用法：node meshonal-link.mjs uninstall-service --space ID --node ID [--dry-run]')
    }
    const result = await uninstallLinkService({ space, node: node[0], dryRun })
    console.log(dryRun ? `[dry-run] 将卸载服务 ${result.serviceName}（${result.unitPath}）` : `已卸载后台服务 ${result.serviceName}（${result.unitPath}）`)
    return 0
  }
  if (positionals.length || !hub || !space || node?.length !== 1 || !node[0] || !project) {
    throw new UsageError('用法：node meshonal-link.mjs install-service --hub URL --space ID --node ID --project DIR [--harness auto|codex|...] [--tag T]... [--agent id=cmd]... [--dir 目录]... [--workspace-root 目录]... [--concurrency N] [--worktree] [--dry-run]')
  }
  const parsedConcurrency = concurrency !== undefined ? parsePositiveInt(concurrency, '--concurrency') : undefined
  const result = await installLinkService({
    hub, space, node: node[0], project, harness: harness ?? 'auto',
    tags: tag, agents: agent, dirs: dir, workspaceRoots, concurrency: parsedConcurrency, worktree, dryRun,
  })
  console.log(`服务文件：${result.unitPath}`)
  if (result.logPath) console.log(`日志路径：${result.logPath}`)
  if (result.activated) console.log(`已安装并启动后台常驻服务：${result.serviceName}`)
  else if (result.note) console.log(result.note)
  return 0
}
