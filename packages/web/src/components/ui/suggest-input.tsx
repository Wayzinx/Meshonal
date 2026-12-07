import { useEffect, useId, useRef, useState, type ComponentPropsWithoutRef } from 'react'
import { revealMenuItem } from './menu-scroll.js'
import { Popover } from './popover.js'

type Suggestion = { value: string; label?: string }
type Props = Omit<ComponentPropsWithoutRef<'input'>, 'onChange' | 'value' | 'list' | 'type'> & {
  value: string
  onChange: (value: string) => void
  suggestions: Suggestion[]
}

export function SuggestInput({ value, onChange, suggestions, onFocus, onBlur, onKeyDown, ...input }: Props) {
  const anchor = useRef<HTMLInputElement>(null)
  const list = useRef<HTMLDivElement>(null)
  const id = useId()
  const [visible, setVisible] = useState(false)
  const [active, setActive] = useState(-1)
  const query = value.trim().toLowerCase()
  const items = suggestions.filter(s => s.value !== value && (s.value.toLowerCase().includes(query) || s.label?.toLowerCase().includes(query)))
  const open = visible && !input.disabled && items.length > 0
  useEffect(() => {
    if (open) revealMenuItem(list.current, list.current?.children[active])
  }, [open, active])
  const pick = (item: Suggestion) => {
    onChange(item.value)
    setVisible(false)
    setActive(-1)
  }
  return <>
    <input {...input} ref={anchor} role="combobox" aria-autocomplete="list" aria-expanded={open} aria-controls={open ? id : undefined}
      aria-activedescendant={open && items[active] ? `${id}-${active}` : undefined} value={value}
      onFocus={event => { setVisible(true); setActive(-1); onFocus?.(event) }}
      onBlur={event => { setVisible(false); onBlur?.(event) }}
      onChange={event => { setVisible(true); setActive(-1); onChange(event.target.value) }}
      onKeyDown={event => {
        if (event.nativeEvent.isComposing) return
        if (items.length && (event.key === 'ArrowDown' || event.key === 'ArrowUp')) {
          event.preventDefault()
          const down = event.key === 'ArrowDown'
          setVisible(true)
          setActive(i => (i < 0 || !open) ? (down ? 0 : items.length - 1) : (i + (down ? 1 : -1) + items.length) % items.length)
        } else if (open && event.key === 'Enter' && items[active]) {
          event.preventDefault()
          pick(items[active])
        } else onKeyDown?.(event)
      }} />
    <Popover anchor={anchor} open={open} onClose={() => setVisible(false)} matchWidth>
      <div id={id} ref={list} className="ov-menu-list" role="listbox" aria-label="输入建议" aria-hidden={!open || undefined}>
        {items.map((item, index) => <div key={item.value} id={`${id}-${index}`} role="option" aria-selected={index === active}
          className={`ov-mi${index === active ? ' on' : ''}`} onMouseDown={event => event.preventDefault()} onClick={() => pick(item)}>
          <span className="ov-mi-label truncate">{item.value}</span>{item.label && <span className="ov-mi-hint">{item.label}</span>}
        </div>)}
      </div>
    </Popover>
  </>
}
