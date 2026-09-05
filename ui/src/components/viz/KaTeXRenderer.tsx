/**
 * KaTeX renderer for LaTeX equations.
 * Handles both inline ($...$) and display ($$...$$) math.
 */
import { useEffect, useRef } from 'react'
import katex from 'katex'
import 'katex/dist/katex.min.css'

interface KaTeXProps {
  latex: string
  display?: boolean
}

export function KaTeXRenderer({ latex, display = true }: KaTeXProps) {
  const ref = useRef<HTMLDivElement>(null)

  useEffect(() => {
    if (!ref.current || !latex) return
    try {
      katex.render(latex, ref.current, {
        displayMode: display,
        throwOnError: false,
        trust: true,
        strict: false,
      })
    } catch (e) {
      console.warn('KaTeX render error:', e)
      if (ref.current) {
        ref.current.textContent = latex
      }
    }
  }, [latex, display])

  return <div ref={ref} className={display ? 'dd-katex-display' : 'dd-katex-inline'} />
}

/**
 * Renders text with mixed prose and LaTeX.
 * Splits on $...$ (inline) and $$...$$ (display) delimiters.
 */
export function MixedMathRenderer({ text }: { text: string }) {
  if (!text) return null

  const mathBlocks: { type: 'inline' | 'display'; value: string }[] = []
  let placeholderCounter = 0
  let tokenizedText = text

  // Extract display math ($$...$$ and \[...\])
  tokenizedText = tokenizedText.replace(/\$\$([\s\S]*?)\$\$/g, (_match, p1) => {
    const placeholder = `__MATH_DISPLAY_${placeholderCounter}__`
    mathBlocks[placeholderCounter] = { type: 'display', value: p1 }
    placeholderCounter++
    return placeholder
  })
  tokenizedText = tokenizedText.replace(/\\\[([\s\S]*?)\\\]/g, (_match, p1) => {
    const placeholder = `__MATH_DISPLAY_${placeholderCounter}__`
    mathBlocks[placeholderCounter] = { type: 'display', value: p1 }
    placeholderCounter++
    return placeholder
  })

  // Extract inline math ($...$ and \(...\))
  tokenizedText = tokenizedText.replace(/\$([^\$\n]+?)\$/g, (_match, p1) => {
    const placeholder = `__MATH_INLINE_${placeholderCounter}__`
    mathBlocks[placeholderCounter] = { type: 'inline', value: p1 }
    placeholderCounter++
    return placeholder
  })
  tokenizedText = tokenizedText.replace(/\\\(([\s\S]*?)\\\)/g, (_match, p1) => {
    const placeholder = `__MATH_INLINE_${placeholderCounter}__`
    mathBlocks[placeholderCounter] = { type: 'inline', value: p1 }
    placeholderCounter++
    return placeholder
  })

  // Split and render
  const regex = /(__MATH_(?:INLINE|DISPLAY)_\d+__)/g
  const parts = tokenizedText.split(regex)

  return (
    <span>
      {parts.map((part, index) => {
        const match = part.match(/__MATH_(INLINE|DISPLAY)_(\d+)__/)
        if (match) {
          const type = match[1].toLowerCase() as 'inline' | 'display'
          const id = parseInt(match[2], 10)
          const mathVal = mathBlocks[id].value
          return <KaTeXRenderer key={index} latex={mathVal} display={type === 'display'} />
        }
        return <span key={index}>{part}</span>
      })}
    </span>
  )
}

/**
 * Renders text with block-level markdown and KaTeX equations.
 */
export function MarkdownMathRenderer({ text }: { text: string }) {
  if (!text) return null

  // 1. Extract math blocks and replace with placeholders
  const mathBlocks: { type: 'inline' | 'display'; value: string }[] = []
  let placeholderCounter = 0
  
  let tokenizedText = text
  
  // Extract display math ($$...$$ and \[...\])
  tokenizedText = tokenizedText.replace(/\$\$([\s\S]*?)\$\$/g, (_match, p1) => {
    const placeholder = `__MATH_DISPLAY_${placeholderCounter}__`
    mathBlocks[placeholderCounter] = { type: 'display', value: p1 }
    placeholderCounter++
    return placeholder
  })
  tokenizedText = tokenizedText.replace(/\\\[([\s\S]*?)\\\]/g, (_match, p1) => {
    const placeholder = `__MATH_DISPLAY_${placeholderCounter}__`
    mathBlocks[placeholderCounter] = { type: 'display', value: p1 }
    placeholderCounter++
    return placeholder
  })
  
  // Extract inline math ($...$ and \(...\))
  tokenizedText = tokenizedText.replace(/\$([^\$\n]+?)\$/g, (_match, p1) => {
    const placeholder = `__MATH_INLINE_${placeholderCounter}__`
    mathBlocks[placeholderCounter] = { type: 'inline', value: p1 }
    placeholderCounter++
    return placeholder
  })
  tokenizedText = tokenizedText.replace(/\\\(([\s\S]*?)\\\)/g, (_match, p1) => {
    const placeholder = `__MATH_INLINE_${placeholderCounter}__`
    mathBlocks[placeholderCounter] = { type: 'inline', value: p1 }
    placeholderCounter++
    return placeholder
  })

  // Helper for inline text formatting: links, bold, italic, code, linebreaks
  const renderTextFormatting = (str: string, baseKey: string): React.ReactNode[] => {
    // Matches: <br...>, [text](url), <https://...>, raw https?://..., **bold**, *italic*, `code`
    const inlineRegex = /(<br\s*\/?>|\[[^\]]+\]\(https?:\/\/[^\s\)]+\)|<https?:\/\/[^>]+>|https?:\/\/[^\s<>()]+|\*\*[^*]+\*\*|\*[^*]+\*|`[^`]+`)/gi
    const parts = str.split(inlineRegex)

    return parts.filter(p => p !== '').map((part, idx) => {
      const key = `${baseKey}-${idx}`

      // <br> or <br/>
      if (/^<br\s*\/?>$/i.test(part)) {
        return <br key={key} />
      }

      // Markdown link [text](url)
      const mdLinkMatch = part.match(/^\[([^\]]+)\]\((https?:\/\/[^\s\)]+)\)$/)
      if (mdLinkMatch) {
        return (
          <a
            key={key}
            href={mdLinkMatch[2]}
            target="_blank"
            rel="noopener noreferrer"
            className="md-link"
          >
            {mdLinkMatch[1]}
          </a>
        )
      }

      // Autolink <url>
      const autoLinkMatch = part.match(/^<(https?:\/\/[^>]+)>$/)
      if (autoLinkMatch) {
        return (
          <a
            key={key}
            href={autoLinkMatch[1]}
            target="_blank"
            rel="noopener noreferrer"
            className="md-link"
          >
            {autoLinkMatch[1]}
          </a>
        )
      }

      // Raw URL
      if (/^https?:\/\/[^\s<>()]+$/.test(part)) {
        return (
          <a
            key={key}
            href={part}
            target="_blank"
            rel="noopener noreferrer"
            className="md-link"
          >
            {part}
          </a>
        )
      }

      // Bold **text**
      if (part.startsWith('**') && part.endsWith('**') && part.length >= 4) {
        const inner = part.slice(2, -2)
        return (
          <strong key={key}>
            {renderTextFormatting(inner, `${key}-b`)}
          </strong>
        )
      }

      // Italic *text*
      if (part.startsWith('*') && part.endsWith('*') && part.length >= 2) {
        const inner = part.slice(1, -1)
        return (
          <em key={key}>
            {renderTextFormatting(inner, `${key}-i`)}
          </em>
        )
      }

      // Inline code `code`
      if (part.startsWith('`') && part.endsWith('`') && part.length >= 2) {
        return (
          <code key={key} className="inline-code">
            {part.slice(1, -1)}
          </code>
        )
      }

      // Plain text
      return <span key={key}>{part}</span>
    })
  }

  // Helper to substitute placeholders back and parse inline formatting
  const renderInlineWithMath = (str: string): React.ReactNode[] => {
    const regex = /(__MATH_(?:INLINE|DISPLAY)_\d+__)/g
    const parts = str.split(regex)

    return parts.flatMap((part, index) => {
      const match = part.match(/__MATH_(INLINE|DISPLAY)_(\d+)__/)
      if (match) {
        const type = match[1].toLowerCase() as 'inline' | 'display'
        const id = parseInt(match[2], 10)
        const mathVal = mathBlocks[id].value
        return <KaTeXRenderer key={index} latex={mathVal} display={type === 'display'} />
      }

      return renderTextFormatting(part, `${index}`)
    })
  }

  // Helper for checking markdown table delimiter
  const isTableDelimiter = (str: string): boolean => {
    if (!str) return false
    const trimmed = str.trim()
    if (!trimmed.includes('-')) return false
    const cells = trimmed.split('|').map(c => c.trim()).filter(c => c.length > 0)
    if (cells.length === 0) return false
    return cells.every(c => /^:?-+:?$/.test(c))
  }

  // Helper to extract table cells from a pipe row
  const parseTableRow = (str: string): string[] => {
    let trimmed = str.trim()
    if (trimmed.startsWith('|')) trimmed = trimmed.slice(1)
    if (trimmed.endsWith('|')) trimmed = trimmed.slice(0, -1)
    return trimmed.split('|').map(c => c.trim())
  }

  // 2. Parse block level (headings, paragraphs, lists, code blocks, tables)
  const lines = tokenizedText.split('\n')

  interface Block {
    type: 'p' | 'h1' | 'h2' | 'h3' | 'h4' | 'ul' | 'ol' | 'spacer' | 'code' | 'table' | 'blockquote' | 'hr'
    content: string | string[]
    language?: string
    headers?: string[]
    alignments?: ('left' | 'center' | 'right')[]
    rows?: string[][]
  }

  const blocks: Block[] = []
  let currentList: { type: 'ul' | 'ol'; items: string[] } | null = null
  let inCodeBlock = false
  let codeLines: string[] = []
  let codeLanguage = ''

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]
    const trimmed = line.trim()

    // Check code block tag
    if (trimmed.startsWith('```')) {
      if (inCodeBlock) {
        blocks.push({ type: 'code', content: codeLines.join('\n'), language: codeLanguage })
        codeLines = []
        codeLanguage = ''
        inCodeBlock = false
      } else {
        if (currentList) {
          blocks.push({ type: currentList.type, content: currentList.items })
          currentList = null
        }
        codeLanguage = trimmed.slice(3).trim()
        inCodeBlock = true
      }
      continue
    }

    if (inCodeBlock) {
      codeLines.push(line)
      continue
    }

    // Check if start of a table
    if (trimmed.includes('|') && i + 1 < lines.length && isTableDelimiter(lines[i + 1])) {
      if (currentList) {
        blocks.push({ type: currentList.type, content: currentList.items })
        currentList = null
      }

      const headers = parseTableRow(trimmed)
      const delimRow = parseTableRow(lines[i + 1])
      const alignments: ('left' | 'center' | 'right')[] = delimRow.map(d => {
        if (d.startsWith(':') && d.endsWith(':')) return 'center'
        if (d.endsWith(':')) return 'right'
        return 'left'
      })

      const rows: string[][] = []
      let rowIdx = i + 2

      while (rowIdx < lines.length) {
        const candidate = lines[rowIdx].trim()
        // If empty line, check if the line after it continues the table
        if (!candidate) {
          if (rowIdx + 1 < lines.length && lines[rowIdx + 1].trim().includes('|')) {
            rowIdx++
            continue
          }
          break
        }
        // Stop if not a table row or another block started
        if (!candidate.includes('|') || candidate.startsWith('```') || candidate.startsWith('#')) {
          break
        }

        const rawCells = parseTableRow(candidate)
        // Normalize cells count to headers.length
        while (rawCells.length < headers.length) {
          rawCells.push('')
        }
        rows.push(rawCells.slice(0, Math.max(headers.length, rawCells.length)))
        rowIdx++
      }

      blocks.push({
        type: 'table',
        content: '',
        headers,
        alignments,
        rows,
      })

      i = rowIdx - 1
      continue
    }

    // Horizontal rule
    if (trimmed === '---' || trimmed === '***' || trimmed === '___') {
      if (currentList) {
        blocks.push({ type: currentList.type, content: currentList.items })
        currentList = null
      }
      blocks.push({ type: 'hr', content: '' })
      continue
    }

    // Blockquote
    if (trimmed.startsWith('> ') || trimmed === '>') {
      if (currentList) {
        blocks.push({ type: currentList.type, content: currentList.items })
        currentList = null
      }
      blocks.push({ type: 'blockquote', content: trimmed.replace(/^>\s?/, '') })
      continue
    }

    if (!trimmed) {
      if (currentList) {
        blocks.push({ type: currentList.type, content: currentList.items })
        currentList = null
      }
      blocks.push({ type: 'spacer', content: '' })
      continue
    }

    // Check unordered list item
    if (trimmed.startsWith('* ') || trimmed.startsWith('- ')) {
      const itemText = trimmed.slice(2)
      if (currentList && currentList.type === 'ul') {
        currentList.items.push(itemText)
      } else {
        if (currentList) {
          blocks.push({ type: currentList.type, content: currentList.items })
        }
        currentList = { type: 'ul', items: [itemText] }
      }
      continue
    }

    // Check ordered list item
    const numListMatch = trimmed.match(/^(\d+)\.\s(.*)/)
    if (numListMatch) {
      const itemText = numListMatch[2]
      if (currentList && currentList.type === 'ol') {
        currentList.items.push(itemText)
      } else {
        if (currentList) {
          blocks.push({ type: currentList.type, content: currentList.items })
        }
        currentList = { type: 'ol', items: [itemText] }
      }
      continue
    }

    // If it's not a list item, flush any current list
    if (currentList) {
      blocks.push({ type: currentList.type, content: currentList.items })
      currentList = null
    }

    // Headings
    if (trimmed.startsWith('# ')) {
      blocks.push({ type: 'h1', content: trimmed.slice(2) })
    } else if (trimmed.startsWith('## ')) {
      blocks.push({ type: 'h2', content: trimmed.slice(3) })
    } else if (trimmed.startsWith('### ')) {
      blocks.push({ type: 'h3', content: trimmed.slice(4) })
    } else if (trimmed.startsWith('#### ')) {
      blocks.push({ type: 'h4', content: trimmed.slice(5) })
    } else {
      // Normal paragraph
      blocks.push({ type: 'p', content: line })
    }
  }

  // Flush any final list or code block
  if (inCodeBlock) {
    blocks.push({ type: 'code', content: codeLines.join('\n'), language: codeLanguage })
  } else if (currentList) {
    blocks.push({ type: currentList.type, content: currentList.items })
  }

  return (
    <div className="markdown-body">
      {blocks.map((block, i) => {
        switch (block.type) {
          case 'spacer':
            return <div key={i} style={{ height: '8px' }} />
          case 'h1':
            return <h1 key={i}>{renderInlineWithMath(block.content as string)}</h1>
          case 'h2':
            return <h2 key={i}>{renderInlineWithMath(block.content as string)}</h2>
          case 'h3':
            return <h3 key={i}>{renderInlineWithMath(block.content as string)}</h3>
          case 'h4':
            return <h4 key={i}>{renderInlineWithMath(block.content as string)}</h4>
          case 'p':
            return <p key={i}>{renderInlineWithMath(block.content as string)}</p>
          case 'blockquote':
            return (
              <blockquote key={i}>
                {renderInlineWithMath(block.content as string)}
              </blockquote>
            )
          case 'hr':
            return <hr key={i} />
          case 'ul':
            return (
              <ul key={i}>
                {(block.content as string[]).map((item, idx) => (
                  <li key={idx} className="md-li">
                    {renderInlineWithMath(item)}
                  </li>
                ))}
              </ul>
            )
          case 'ol':
            return (
              <ol key={i} style={{ paddingLeft: '20px' }}>
                {(block.content as string[]).map((item, idx) => (
                  <li key={idx} className="md-li" style={{ listStyleType: 'decimal' }}>
                    {renderInlineWithMath(item)}
                  </li>
                ))}
              </ol>
            )
          case 'table':
            if (!block.headers || !block.rows) return null
            return (
              <div key={i} className="md-table-wrapper">
                <table>
                  <thead>
                    <tr>
                      {block.headers.map((h, colIdx) => (
                        <th
                          key={colIdx}
                          style={{ textAlign: block.alignments?.[colIdx] || 'left' }}
                        >
                          {renderInlineWithMath(h)}
                        </th>
                      ))}
                    </tr>
                  </thead>
                  <tbody>
                    {block.rows.map((row, rowIdx) => (
                      <tr key={rowIdx} className="md-tr">
                        {row.map((cell, colIdx) => (
                          <td
                            key={colIdx}
                            style={{ textAlign: block.alignments?.[colIdx] || 'left' }}
                          >
                            {renderInlineWithMath(cell)}
                          </td>
                        ))}
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )
          case 'code':
            return (
              <pre key={i} className="code-block-container" style={{
                background: 'var(--bg-secondary)', color: 'var(--text-body)', padding: '16px 20px',
                borderRadius: '8px', overflowX: 'auto', fontFamily: 'var(--font-mono)',
                fontSize: '13px', margin: '14px 0', border: '1px solid var(--border)',
                position: 'relative'
              }}>
                {block.language && (
                  <div style={{
                    position: 'absolute', right: '14px', top: '8px',
                    fontSize: '10px', textTransform: 'uppercase', color: 'var(--accent-primary)',
                    background: 'rgba(201, 85, 58, 0.06)', padding: '2px 8px',
                    borderRadius: '4px', border: '1px solid rgba(201, 85, 58, 0.1)',
                    fontWeight: 600, letterSpacing: '0.8px'
                  }}>
                    {block.language}
                  </div>
                )}
                <code style={{ fontFamily: 'var(--font-mono)', whiteSpace: 'pre', display: 'block', lineHeight: 1.5 }}>
                  {block.content}
                </code>
              </pre>
            )
          default:
            return null
        }
      })}
    </div>
  )
}