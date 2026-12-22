import { useSyncExternalStore } from 'react'
import { BookOpen, Cpu, GitFork, LayoutGrid, Lightbulb, MessageSquare, Puzzle, ScrollText, UserRoundCog, Users, Waypoints, Workflow } from 'lucide-react'
import { useAsync, useSource } from '../../api'
import { useCrumbs } from '../../components/layout'
import { ErrorState, PageHeader, Skeleton, TabPanel, Tabs, useStewardSuggestions } from '../../components/ui'
import { StewardEditButton } from './ask-steward'
import { actingUser, subscribeActingUser } from '../../lib/acting-user.js'
import { setQuery, useLocation } from '../../lib/router'
import { FilesTab } from './files-tab'
import { FeishuTab } from './feishu-tab.js'
import { OtherChannels } from './other-channels.js'
import { SkillsTab } from './skills-tab'
import { KnowledgeTab } from './knowledge-tab'
import { LessonsTab } from './lessons-tab'
import { MembersTab } from './members-tab'
import { QualityTab } from './quality-tab'
import { ReposTab } from './repos-tab'
import { RuntimeTab } from './runtime-tab'
import { SchedulingTab } from './scheduling/index.js'
import { SharedTab } from './shared-tab'
import { WorkflowsTab } from './workflows-tab'
import { SettingsViewer } from './access'
import './settings.css'
import './space.css'

const TABS = ['members', 'repos', 'skills', 'agents', 'scheduling', 'shared', 'workflows', 'knowledge', 'lessons', 'runtime', 'quality', 'feishu'] as const
type Tab = (typeof TABS)[number]

const TAB_HINT: Record<Tab, string> = {
  members: '谁在这个空间里、各自负责什么职责；待办按职责派发。',
  repos: '交付会改动的代码仓库，以及每个仓库的安装、构建和测试命令。',
  skills: '每个技能是一个文件夹：SKILL.md 加参考资料、脚本和模板；可以从 Git 仓库或本地导入，改完对新运行生效。',
  agents: '每个角色用什么跑、用哪些技能和知识库、能写哪些路径。没单独指定用什么跑的，跟随「调度」里的默认。',
  scheduling: '活派给谁、同时干几个、用不了时换谁。按固定规则挑，每次为什么这么挑都写在节点上。',
  shared: '代码仓库、技能、知识库都挂在空间上，所有角色共用；这里一张表看全每个角色实际用了哪些。',
  workflows: '这个空间可用的流水线；新建需求时按需求内容自动选。',
  knowledge: '这个空间绑定的知识库，以及每个知识库给哪些角色用。',
  lessons: '从过往运行里沉淀下来的经验，Agent 在相似场景会参考。',
  runtime: '选择执行设备，查看它的 Harness 和自带模型。',
  quality: '查看日志是否健康、运行记录是否已同步，按需校验或修复。',
  feishu: '把团队使用的消息渠道接入当前空间的总管。',
}

/**
 * 空间设置（D 组）：成员 / 代码仓库 / 技能 / 角色 / workflow / 知识库 / 经验 / 模型与 harness / 质量日志。
 * 能直接改的都在页面上改（写回空间配置并留审计）；还不能直接改的给"让管家帮我改"，不教人改文件。
 */
export function SettingsPage() {
  const { query, spaceId } = useLocation()
  const root = useSource()
  const source = spaceId ? root.forSpace(spaceId) : root
  const user = useSyncExternalStore(subscribeActingUser, () => actingUser(spaceId))
  const raw = query.get('tab')
  const me = useAsync(() => source.me(), [spaceId, user])
  const canManageFeishu = !me.error && me.data?.member?.role === 'owner'
  const checkingFeishuAccess = raw === 'feishu' && (me.error || !me.data)
  const tab: Tab = TABS.includes(raw as Tab) && (raw !== 'feishu' || canManageFeishu) ? (raw as Tab) : 'members'
  const q = useAsync((ds) => ds.space(), [])
  const sp = q.data
  const bindings = useAsync((ds) => ds.knowledgeBindings().catch(() => undefined), [tab === 'knowledge'])
  // 身份加载期间或失败时保持只读，角色门槛以服务端为准
  // 角色列表含插件 / 内置角色：Tab 徽标、角色 Tab、共享资源 Tab 用同一份；接口不可用（老版本服务端）时退回空间档案
  const roles = useAsync((ds) => ds.agentRoles(), [])
  useCrumbs([{ label: '空间设置' }], [])
  const suggestions = useStewardSuggestions(`settings-${tab === 'runtime' ? 'models' : tab}`)

  return (
    <div className="page settings">
      <PageHeader
        eyebrow={sp ? sp.name : <Skeleton w={96} h={10} />}
        title="空间设置"
        description={sp ? TAB_HINT[tab] : <Skeleton w={360} h={12} style={{ marginTop: 6 }} />}
        suggestions={suggestions}
        actions={<StewardEditButton ask="帮我改一下空间设置：" size="md" />}
      />
      {q.error && !sp ? (
        <div className="card">
          <ErrorState error={q.error} onRetry={q.reload} />
        </div>
      ) : (
        <SettingsViewer.Provider value={me.data}>
          <Tabs
            idPrefix="space-settings"
            ariaLabel="空间设置分区"
            value={tab}
            onChange={(t) => setQuery({ tab: t === 'members' ? undefined : t, name: undefined })}
            tabs={[
              { id: 'members', label: '成员', icon: Users, count: sp?.members.length },
              { id: 'repos', label: '代码仓库', icon: GitFork, count: sp?.repos.length },
              { id: 'skills', label: '技能', icon: Puzzle, count: sp?.skills.length },
              { id: 'agents', label: '角色', icon: UserRoundCog, count: roles.data?.length ?? (roles.error ? sp?.agents.length : undefined) },
              { id: 'scheduling', label: '调度', icon: Waypoints },
              { id: 'shared', label: '共享资源', icon: LayoutGrid },
              { id: 'workflows', label: '流水线', icon: Workflow, count: sp?.workflows.length },
              { id: 'knowledge', label: '知识库', icon: BookOpen, count: bindings.data?.length },
              { id: 'lessons', label: '经验', icon: Lightbulb },
              { id: 'runtime', label: '模型与 Harness', icon: Cpu },
              { id: 'quality', label: '质量日志', icon: ScrollText },
              ...(canManageFeishu ? [{ id: 'feishu', label: '消息渠道', icon: MessageSquare }] : []),
            ]}
          />
          {checkingFeishuAccess ? (
            me.error ? <ErrorState title="无法确认空间身份" error={me.error} onRetry={me.reload} /> : <Skeleton w="100%" h={80} />
          ) : <TabPanel key={tab} id={`space-settings-panel-${tab}`} labelledBy={`space-settings-tab-${tab}`} className="space-tab-body">
            {tab === 'members' && <MembersTab space={sp} onSaved={q.reload} />}
            {tab === 'repos' && <ReposTab space={sp} onChanged={q.reload} />}
            {tab === 'skills' && <SkillsTab space={sp} onChanged={q.reload} />}
            {tab === 'agents' && <FilesTab kind="agent" space={sp} roles={roles} onChanged={q.reload} />}
            {tab === 'scheduling' && <SchedulingTab roles={roles} />}
            {tab === 'shared' && <SharedTab space={sp} roles={roles} />}
            {tab === 'workflows' && <WorkflowsTab space={sp} />}
            {tab === 'knowledge' && <KnowledgeTab space={sp} />}
            {tab === 'lessons' && <LessonsTab space={sp} />}
            {tab === 'runtime' && <RuntimeTab />}
            {tab === 'quality' && <QualityTab />}
            {tab === 'feishu' && canManageFeishu && <>
              {!source.mock && <p className="settings-scope-note">这里配置空间消息。要让成员登录控制台，请前往 <a href="/login/setup">Hub 登录设置</a>。</p>}
              <FeishuTab key={JSON.stringify([spaceId, user])} source={source} members={sp?.members} /><OtherChannels />
            </>}
          </TabPanel>}
        </SettingsViewer.Provider>
      )}
    </div>
  )
}
