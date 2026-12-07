import { paintCodeLanguageIcon } from '../../lib/tool-icons'

/** 扫描常见的顶层围栏，只插入展示标签，不改原来的代码和换行 */
export function decorateCodeBlocks(markdown: string): string {
  if (!markdown.includes('```') && !markdown.includes('~~~')) return markdown

  let fence: string | undefined
  let inComment = false
  let previousLineBlank = true

  return markdown.replace(/([^\r\n]*)(\r\n|[\r\n]|$)/g, (raw: string, line: string, newline: string) => {
    const needsBlankLine = !previousLineBlank
    previousLineBlank = /^[ \t]*$/.test(line)

    if (!fence && (inComment || /^ {0,3}<!--/.test(line))) {
      inComment = !line.includes('-->')
      return raw
    }

    const match = /^( {0,3})(`{3,}|~{3,})(.*)$/.exec(line)
    if (!match) return raw
    const indent = match[1]!
    const marker = match[2]!
    const info = match[3]!
    if (fence) {
      if (marker[0] === fence[0] && marker.length >= fence.length && /^[ \t]*$/.test(info)) fence = undefined
      return raw
    }
    if (marker[0] === '`' && info.includes('`')) return raw
    fence = marker

    // 流式输出时，等开头围栏的语言标签完整后再显示图标
    const language = info.trim().split(/\s+/, 1)[0]
    const icon = newline && language ? paintCodeLanguageIcon(language) : undefined
    return icon ? `${needsBlankLine ? newline : ''}${indent}${icon} ${language}${newline}${raw}` : raw
  })
}
