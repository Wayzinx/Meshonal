export function revealMenuItem(list: HTMLElement | null, row: Element | null | undefined) {
  if (!list || !row) return
  const bounds = list.getBoundingClientRect(), item = row.getBoundingClientRect()
  // 只滚动选项区，不能让整页滚动移走浮层的触发器。
  if (item.top < bounds.top) list.scrollTop -= bounds.top - item.top
  else if (item.bottom > bounds.bottom) list.scrollTop += item.bottom - bounds.bottom
}
