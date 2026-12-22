import { ArrowUpRight, Github, MessageCircle } from 'lucide-react'
import { SettingsCard } from './layout.js'

const guides = 'https://github.com/Wayzinx/Meshonal/blob/main/examples/team-delivery/'

export function OtherChannels() {
  return (
    <>
      <SettingsCard title="GitHub Issue" icon={Github}>
        <div className="settings-prose">
          <p>在已绑定仓库的 Issue 评论里 @机器人，可以讨论、发起编排或派活。管理员在 Hub 配置仓库、成员和回调地址。</p>
        </div>
        <div className="settings-card-actions">
          <a className="btn btn-sm" href={guides + 'github.md'} target="_blank" rel="noreferrer">
            查看 GitHub 接入步骤
            <ArrowUpRight aria-hidden />
          </a>
        </div>
      </SettingsCard>
      <SettingsCard title="个人微信" icon={MessageCircle}>
        <div className="settings-prose">
          <p>在微信扫码授权后，由管理员在 Hub 将该微信账号绑定到一个空间成员。私聊机器人时，消息会进入空间讨论，对其他成员可见。</p>
        </div>
        <div className="settings-card-actions">
          <a className="btn btn-sm" href={guides + 'wechat.md'} target="_blank" rel="noreferrer">
            查看微信接入步骤
            <ArrowUpRight aria-hidden />
          </a>
        </div>
      </SettingsCard>
    </>
  )
}
