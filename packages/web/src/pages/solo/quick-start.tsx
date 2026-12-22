import { ArrowUpRight, FlaskConical, GitBranch, Laptop, MessagesSquare } from 'lucide-react'
import { Link } from '../../lib/router'
import { useSource } from '../../api'
import { Dialog } from '../../components/ui'
import { DeliveryPractice } from './delivery-practice.js'

/** 切换到只读示例必须整页导航，数据源在应用初始化时绑定。 */
export function QuickStart({ onClose }: { onClose: () => void }) {
  const ds = useSource()
  return (
    <Dialog open title="快速上手 · 优惠券过期提醒" description="本地练习，无需模型。不会发起请求、共享对话或写入真实数据。" onClose={onClose}>
      <DeliveryPractice>
        <nav className="solo-start" aria-label="开始使用 Meshonal">
          <a href="/req/REQ-004?mock=1">
            <GitBranch aria-hidden />
            <span><strong>查看只读示例</strong>在「优惠券过期前 24 小时提醒」里点「去裁决」，查看设计评审失败的证据和处理选项。</span>
            <ArrowUpRight aria-hidden />
          </a>
          {ds.mock ? (
            <a href="/personal?drawer=guide&mock=0">
              <Laptop aria-hidden />
              <span><strong>退出演示，连接自己的 Hub</strong>在快速上手里展开实际入口，选择「接入我的电脑」。</span>
              <ArrowUpRight aria-hidden />
            </a>
          ) : (
            <Link to="/personal?drawer=devices">
              <Laptop aria-hidden />
              <span><strong>接入我的电脑</strong>选择设备和 Agent，先在自己的目录里验证想法。换设备时，点回复下面的「带上下文继续」。</span>
              <ArrowUpRight aria-hidden />
            </Link>
          )}
          <Link to="/steward?room=team">
            <MessagesSquare aria-hidden />
            <span><strong>团队讨论与派工</strong>空间成员可见。在个人回复下点「提交到空间」，核对需求和验收标准后，可以先留草稿，也可以启动流水线。</span>
            <ArrowUpRight aria-hidden />
          </Link>
          <Link to="/eval?tab=suites">
            <FlaskConical aria-hidden />
            <span><strong>验证这次改动</strong>将问题保存成用例，补充期望输出。用同一套题和检查项跑两次，再对比结果。</span>
            <ArrowUpRight aria-hidden />
          </Link>
        </nav>
      </DeliveryPractice>
    </Dialog>
  )
}
