import { Fragment } from 'react'

const URL_RE = /(https?:\/\/[^\s"'<>，。；、（）()]+)/

/** 纯文本里的网址变成可点的链接，显示时省掉协议头；其余原样。 */
export function LinkedText({ children }: { children: string }) {
  return children.split(URL_RE).map((part, i) => (i % 2 ? <a key={i} href={part} target="_blank" rel="noreferrer" className="text-link">{part.replace(/^https?:\/\//, '')}</a> : <Fragment key={i}>{part}</Fragment>))
}
