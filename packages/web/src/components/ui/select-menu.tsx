import { useEffect, useId, useRef, useState } from 'react'
import { ChevronDown, type LucideIcon } from 'lucide-react'
import { Menu } from './menu.js'
import './select-menu.css'

export interface SelectMenuOption<T extends string> {
  value: T
  label: string
  icon?: LucideIcon
  description?: string
  disabled?: boolean
}

export function SelectMenu<T extends string>({ value, options, onChange, ariaLabel, placeholder = '请选择', disabled, size, className, id, fullWidth, autoFocus, invalid }: {
  value: T | undefined
  options: ReadonlyArray<SelectMenuOption<T>>
  onChange: (value: T) => void
  ariaLabel: string
  placeholder?: string
  disabled?: boolean
  size?: 'sm'
  className?: string
  id?: string
  fullWidth?: boolean
  autoFocus?: boolean
  invalid?: boolean
}) {
  const anchor = useRef<HTMLButtonElement>(null)
  const menuId = useId()
  const [open, setOpen] = useState(false)
  const label = options.find(option => option.value === value)?.label ?? placeholder
  const blocked = disabled || !options.some(option => !option.disabled)
  const expanded = open && !blocked
  useEffect(() => { if (blocked) setOpen(false) }, [blocked])
  return <>
    <button
      id={id}
      ref={anchor}
      type="button"
      autoFocus={autoFocus}
      className={`btn ui-select-menu${fullWidth ? ' ui-select-full' : ''}${size ? ' btn-sm' : ''}${className ? ` ${className}` : ''}`}
      aria-label={`${ariaLabel}：${label}`}
      aria-invalid={invalid || undefined}
      title={label}
      aria-haspopup="menu"
      aria-expanded={expanded}
      aria-controls={expanded ? menuId : undefined}
      disabled={blocked}
      onClick={() => setOpen(!expanded)}
      onKeyDown={event => {
        if (event.key !== 'ArrowDown' && event.key !== 'ArrowUp') return
        event.preventDefault()
        setOpen(true)
      }}
    >
      <span className="truncate">{label}</span>
      <ChevronDown aria-hidden />
    </button>
    <Menu id={menuId} open={expanded} onClose={() => setOpen(false)} anchor={anchor} ariaLabel={ariaLabel} matchWidth wrapLabels
      items={options.map(({ value: id, ...option }) => ({ ...option, id, checked: id === value, onSelect: () => { if (id !== value) onChange(id) } }))} />
  </>
}
