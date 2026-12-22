import type { ComponentType, ReactNode } from 'react'

type IconComponent = ComponentType<{ 'aria-hidden'?: boolean }>

/** 设置页纵向栈容器：统一卡片与区块之间的垂直节奏，并约束宽表格不撑破列宽。 */
export function SettingsStack({
  children,
  gap = 'md',
  className,
}: {
  children: ReactNode
  gap?: 'md' | 'lg'
  className?: string
}) {
  return (
    <div className={['settings-stack', gap === 'lg' ? 'is-lg' : '', className].filter(Boolean).join(' ')}>
      {children}
    </div>
  )
}

/** 设置页标准卡片：统一标题栏、左右内边距对齐和可换行头部，避免各 Tab 跨组件借用业务类名。 */
export function SettingsCard({
  title,
  icon: Icon,
  badge,
  actions,
  ariaLabel,
  padded = true,
  className,
  bodyClassName,
  children,
}: {
  title?: ReactNode
  icon?: IconComponent
  badge?: ReactNode
  actions?: ReactNode
  ariaLabel?: string
  padded?: boolean
  className?: string
  bodyClassName?: string
  children: ReactNode
}) {
  const hasHead = Boolean(title || badge || actions)
  return (
    <section className={['card settings-card', className].filter(Boolean).join(' ')} aria-label={ariaLabel}>
      {hasHead && (
        <div className="card-head settings-card-head">
          {title && (
            <h2 className="card-title settings-card-title">
              {Icon && <Icon aria-hidden />}
              {title}
            </h2>
          )}
          {badge}
          {actions && (
            <>
              <span className="spacer" />
              {actions}
            </>
          )}
        </div>
      )}
      {padded ? (
        <div className={['settings-card-body', bodyClassName].filter(Boolean).join(' ')}>{children}</div>
      ) : (
        children
      )}
    </section>
  )
}

/** 设置页主列 + 右侧说明栏分栏容器。 */
export function SettingsSplit({
  children,
  aside,
  className,
}: {
  children: ReactNode
  aside: ReactNode
  className?: string
}) {
  return (
    <div className={['space-split', className].filter(Boolean).join(' ')}>
      {children}
      <aside className="space-aside">{aside}</aside>
    </div>
  )
}
