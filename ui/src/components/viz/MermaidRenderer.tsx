/**
 * Mermaid diagram renderer.
 * Renders Mermaid markup into SVG diagrams with a resilient multi-stage pipeline.
 */
import { useEffect, useRef, useState } from 'react'
import mermaid from 'mermaid'

// Initialize mermaid with refined academic aesthetic (15px font for high readability)
mermaid.initialize({
  startOnLoad: false,
  theme: 'base',
  securityLevel: 'loose',
  fontFamily: 'var(--font-sans, system-ui)',
  themeVariables: {
    primaryColor: '#ffffff',
    primaryTextColor: '#111827',
    primaryBorderColor: '#d0d5dd',
    lineColor: '#c9553a',
    secondaryColor: '#f8fafc',
    tertiaryColor: '#f1f5f9',
    nodeBorder: '#d0d5dd',
    mainBkg: '#ffffff',
    textColor: '#111827',
    edgeColor: '#64748b',
    arrowheadColor: '#c9553a',
    fontSize: '15px',
  },
  flowchart: {
    useMaxWidth: false,
    htmlLabels: true,
    nodeSpacing: 35,
    rankSpacing: 45,
    padding: 16,
    curve: 'basis',
  },
})

interface MermaidProps {
  code: string
  title?: string
}

const EMOJI_REGEX = /[\u{1F300}-\u{1F9FF}\u{2600}-\u{26FF}\u{2700}-\u{27BF}\u{1F1E6}-\u{1F1FF}\u{1F600}-\u{1F64F}\u{1F680}-\u{1F6FF}\u{1F900}-\u{1F9FF}\u{1FA70}-\u{1FAFF}\u{200D}\u{FE0F}\u{FE0E}]/gu

function stripEmojis(text: string): string {
  return text.replace(EMOJI_REGEX, '').replace(/\s+/g, ' ').trim()
}

/**
 * Converts indentation-based Mermaid mindmaps into robust flowchart TD trees.
 */
function convertMindmapToFlowchart(mindmapCode: string): string {
  const lines = mindmapCode.split('\n')
  const result: string[] = ['flowchart TD']
  const stack: { indent: number; id: string }[] = []
  let nodeCount = 0

  for (const line of lines) {
    const trimmed = line.trim()
    if (!trimmed || /^mindmap\b/i.test(trimmed) || trimmed.startsWith('%%')) continue

    const indent = line.search(/\S/)
    let label = trimmed
    let shapeOpen = '['
    let shapeClose = ']'

    if (label.includes('((') && label.includes('))')) {
      shapeOpen = '(('
      shapeClose = '))'
      label = label.replace(/^[a-zA-Z0-9_-]+\(\(/, '').replace(/\)\)$/, '')
    } else if (label.includes('[') && label.includes(']')) {
      label = label.replace(/^[a-zA-Z0-9_-]+\[/, '').replace(/\]$/, '')
    } else if (label.includes('(') && label.includes(')')) {
      shapeOpen = '('
      shapeClose = ')'
      label = label.replace(/^[a-zA-Z0-9_-]+\(/, '').replace(/\)$/, '')
    } else if (label.includes('{') && label.includes('}')) {
      shapeOpen = '{'
      shapeClose = '}'
      label = label.replace(/^[a-zA-Z0-9_-]+\{/, '').replace(/\}$/, '')
    }

    label = stripEmojis(label).replace(/"/g, "'").trim()
    if (!label) label = 'Node'

    nodeCount++
    const nodeId = `mm_${nodeCount}`

    while (stack.length > 0 && stack[stack.length - 1].indent >= indent) {
      stack.pop()
    }

    result.push(`  ${nodeId}${shapeOpen}"${label}"${shapeClose}`)

    if (stack.length > 0) {
      const parent = stack[stack.length - 1]
      result.push(`  ${parent.id} --> ${nodeId}`)
    }

    stack.push({ indent, id: nodeId })
  }

  return result.join('\n')
}

/**
 * Stage 1: Base sanitization without altering node or edge structure.
 * Keeps valid Mermaid syntax intact while stripping dangerous wrappers and non-ASCII quirks.
 */
function sanitizeMermaidBase(raw: string): string {
  let c = raw.trim()
  if (c.startsWith('```mermaid')) c = c.slice(10)
  else if (c.startsWith('```')) c = c.slice(3)
  if (c.endsWith('```')) c = c.slice(0, -3)
  c = c.trim()

  c = c.replace(EMOJI_REGEX, '')
  c = c.replace(/[\u2010\u2011\u2012\u2013\u2014]/g, '-') // Normalize hyphens (e.g. U+2011 non-breaking hyphen)
  c = c.replace(/[\u00A0\u202F]/g, ' ') // Normalize non-breaking spaces

  // Strip trailing %% comments and markdown # comments
  c = c.split('\n').map(l => {
    const t = l.trim()
    if (t.startsWith('%%') || t.startsWith('#')) return ''
    return l.replace(/\s+%%.*$/, '')
  }).filter(l => l.length > 0).join('\n')

  return c.trim()
}

/**
 * Scanner that parses a line character-by-character to quote unquoted node labels
 * containing parentheses, question marks, slashes, or other special characters
 * without interfering with arrows, IDs, or edge labels.
 */
function fixLineWithScanner(line: string): string {
  let l = line
  const trimmed = l.trim()
  if (!trimmed || trimmed.startsWith('%%') || trimmed.startsWith('#')) return l
  // Do not modify directive lines, styles, classDefs, click events, etc.
  if (/^\s*(style|classDef|class|click|linkStyle|accTitle|accDescr)\b/i.test(trimmed)) {
    return l
  }

  // Normalize loose arrows: " -- label --> " to " -->|label| "
  l = l.replace(/\s+--\s+(.*?)\s+-->\s+/g, (_m, lbl) => ` -->|${lbl.replace(/\|/g, '/').replace(/"/g, "'").trim()}| `)
  l = l.replace(/\s+--\s+(.*?)\s+---\s+/g, (_m, lbl) => ` ---|${lbl.replace(/\|/g, '/').replace(/"/g, "'").trim()}| `)
  l = l.replace(/\s+-\.\s+(.*?)\s+\.-\s+/g, (_m, lbl) => ` -.->|${lbl.replace(/\|/g, '/').replace(/"/g, "'").trim()}| `)

  // Normalize spacing in pipe edge labels: "--> |text|" to "-->|text|"
  l = l.replace(/(--+>|-\.+>|==+>|---)\s*\|/g, '$1|')

  // Subgraph with bracket title: subgraph ID[Title] -> subgraph ID["Title"]
  l = l.replace(/^(\s*subgraph\s+[\w-]+)\s*\[\s*(.*?)\s*\]/i, (_m, pre, lbl) => {
    let s = lbl.trim()
    if ((s.startsWith('"') && s.endsWith('"')) || (s.startsWith("'") && s.endsWith("'"))) s = s.slice(1, -1)
    return `${pre}["${s.replace(/"/g, "'")}"]`
  })

  // Subgraph with space title and no brackets: subgraph Title with spaces -> subgraph "Title with spaces"
  l = l.replace(/^(\s*subgraph)\s+([a-zA-Z0-9_-]+\s+[a-zA-Z0-9_\s-]+)$/i, (_m, pre, title) => {
    const t = title.trim()
    if (!t.startsWith('"') && !t.includes('[') && !t.includes('"')) {
      return `${pre} "${t}"`
    }
    return l
  })

  let result = ''
  let i = 0

  while (i < l.length) {
    // Skip over pipe edge labels: -->|label| or -.->|label| or ==>|label|
    if (l.startsWith('-->|', i) || l.startsWith('-.->|', i) || l.startsWith('==>|', i) || l.startsWith('---|', i)) {
      const closePipe = l.indexOf('|', i + 4)
      if (closePipe !== -1) {
        result += l.substring(i, closePipe + 1)
        i = closePipe + 1
        continue
      }
    }

    const remaining = l.substring(i)
    // Check for node identifier at current position: [a-zA-Z0-9_-]+
    const idMatch = remaining.match(/^([a-zA-Z0-9_-]+)/)

    if (idMatch) {
      const id = idMatch[1]
      const afterId = i + id.length

      // 1. Stadium: ([ ... ])
      if (l.startsWith('([', afterId)) {
        const closeIdx = l.indexOf('])', afterId + 2)
        if (closeIdx !== -1) {
          let inner = l.substring(afterId + 2, closeIdx).trim()
          if ((inner.startsWith('"') && inner.endsWith('"')) || (inner.startsWith("'") && inner.endsWith("'"))) {
            inner = inner.slice(1, -1)
          }
          result += `${id}(["${inner.replace(/"/g, "'")}"])`
          i = closeIdx + 2
          continue
        }
      }

      // 2. Subroutine: [[ ... ]]
      if (l.startsWith('[[', afterId)) {
        const closeIdx = l.indexOf(']]', afterId + 2)
        if (closeIdx !== -1) {
          let inner = l.substring(afterId + 2, closeIdx).trim()
          if ((inner.startsWith('"') && inner.endsWith('"')) || (inner.startsWith("'") && inner.endsWith("'"))) {
            inner = inner.slice(1, -1)
          }
          result += `${id}[["${inner.replace(/"/g, "'")}"]]`
          i = closeIdx + 2
          continue
        }
      }

      // 3. Cylinder: [( ... )]
      if (l.startsWith('[(', afterId)) {
        const closeIdx = l.indexOf(')]', afterId + 2)
        if (closeIdx !== -1) {
          let inner = l.substring(afterId + 2, closeIdx).trim()
          if ((inner.startsWith('"') && inner.endsWith('"')) || (inner.startsWith("'") && inner.endsWith("'"))) {
            inner = inner.slice(1, -1)
          }
          result += `${id}[("${inner.replace(/"/g, "'")}")]`
          i = closeIdx + 2
          continue
        }
      }

      // 4. Circle: (( ... ))
      if (l.startsWith('((', afterId)) {
        const closeIdx = l.indexOf('))', afterId + 2)
        if (closeIdx !== -1) {
          let inner = l.substring(afterId + 2, closeIdx).trim()
          if ((inner.startsWith('"') && inner.endsWith('"')) || (inner.startsWith("'") && inner.endsWith("'"))) {
            inner = inner.slice(1, -1)
          }
          result += `${id}(("${inner.replace(/"/g, "'")}"))`
          i = closeIdx + 2
          continue
        }
      }

      // 5. Hexagon: {{ ... }}
      if (l.startsWith('{{', afterId)) {
        const closeIdx = l.indexOf('}}', afterId + 2)
        if (closeIdx !== -1) {
          let inner = l.substring(afterId + 2, closeIdx).trim()
          if ((inner.startsWith('"') && inner.endsWith('"')) || (inner.startsWith("'") && inner.endsWith("'"))) {
            inner = inner.slice(1, -1)
          }
          result += `${id}{{"${inner.replace(/"/g, "'")}}`
          i = closeIdx + 2
          continue
        }
      }

      // 6. Parallelogram: [/ ... /]
      if (l.startsWith('[/', afterId)) {
        const closeIdx = l.indexOf('/]', afterId + 2)
        if (closeIdx !== -1) {
          let inner = l.substring(afterId + 2, closeIdx).trim()
          if ((inner.startsWith('"') && inner.endsWith('"')) || (inner.startsWith("'") && inner.endsWith("'"))) {
            inner = inner.slice(1, -1)
          }
          result += `${id}[/"${inner.replace(/"/g, "'")}"/]`
          i = closeIdx + 2
          continue
        }
      }

      // 7. Parallelogram alt: [\ ... \]
      if (l.startsWith('[\\', afterId)) {
        const closeIdx = l.indexOf('\\]', afterId + 2)
        if (closeIdx !== -1) {
          let inner = l.substring(afterId + 2, closeIdx).trim()
          if ((inner.startsWith('"') && inner.endsWith('"')) || (inner.startsWith("'") && inner.endsWith("'"))) {
            inner = inner.slice(1, -1)
          }
          result += `${id}[\\"${inner.replace(/"/g, "'")}"\\]`
          i = closeIdx + 2
          continue
        }
      }

      // 8. Rectangle: [ ... ]
      if (l[afterId] === '[') {
        const closeIdx = l.indexOf(']', afterId + 1)
        if (closeIdx !== -1) {
          let inner = l.substring(afterId + 1, closeIdx).trim()
          if ((inner.startsWith('"') && inner.endsWith('"')) || (inner.startsWith("'") && inner.endsWith("'"))) {
            inner = inner.slice(1, -1)
          }
          result += `${id}["${inner.replace(/"/g, "'")}"]`
          i = closeIdx + 1
          continue
        }
      }

      // 9. Rhombus / Decision: { ... }
      if (l[afterId] === '{') {
        const closeIdx = l.indexOf('}', afterId + 1)
        if (closeIdx !== -1) {
          let inner = l.substring(afterId + 1, closeIdx).trim()
          if ((inner.startsWith('"') && inner.endsWith('"')) || (inner.startsWith("'") && inner.endsWith("'"))) {
            inner = inner.slice(1, -1)
          }
          result += `${id}{"${inner.replace(/"/g, "'")}"}`
          i = closeIdx + 1
          continue
        }
      }

      // 10. Rounded: ( ... )
      if (l[afterId] === '(') {
        const closeIdx = l.indexOf(')', afterId + 1)
        if (closeIdx !== -1) {
          let inner = l.substring(afterId + 1, closeIdx).trim()
          if ((inner.startsWith('"') && inner.endsWith('"')) || (inner.startsWith("'") && inner.endsWith("'"))) {
            inner = inner.slice(1, -1)
          }
          result += `${id}("${inner.replace(/"/g, "'")}")`
          i = closeIdx + 1
          continue
        }
      }
    }

    result += l[i]
    i++
  }

  return result
}

/**
 * Stage 2: Structural repair for common LLM syntax deviations.
 */
function repairMermaidSyntax(code: string): string {
  let c = code

  if (/^mindmap\b/i.test(c)) {
    return convertMindmapToFlowchart(c)
  }

  // Convert vertical flowcharts (TD/TB) to horizontal LR for clean pipeline visualization without eternal scrolling
  c = c.replace(/^(flowchart|graph)\s+(TD|TB)\b/im, '$1 LR')

  // Ensure diagram has a recognized header
  const lines = c.split('\n')
  const firstLine = lines[0].trim()
  if (/^flowchart\s*$/i.test(firstLine)) {
    c = c.replace(/^flowchart\s*$/i, 'flowchart LR')
  } else if (/^graph\s*$/i.test(firstLine)) {
    c = c.replace(/^graph\s*$/i, 'graph LR')
  } else if (!/^(flowchart|graph|sequenceDiagram|classDiagram|stateDiagram|erDiagram|gitGraph|pie|mindmap|timeline|quadrantChart|xychart|architecture)\b/i.test(firstLine)) {
    c = 'flowchart LR\n' + c
  }

  // Strip LaTeX backslashes inside labels (\hat{y} -> hat{y})
  c = c.replace(/\\([a-zA-Z]+)/g, '$1')

  // Fix invalid trailing arrow brackets: -->|label|> to -->|label|
  c = c.replace(/(--+>\s*\|[^|]+\|)\s*>/g, '$1')
  c = c.replace(/(-\.-\s*>\s*\|[^|]+\|)\s*>/g, '$1')
  c = c.replace(/(==\s*>\s*\|[^|]+\|)\s*>/g, '$1')

  // Fix unquoted node labels with parentheses and special characters across all lines
  c = c.split('\n').map(fixLineWithScanner).join('\n')

  return c
}

/**
 * Stage 3: Simplification by removing subgraph wrappers and style declarations
 * that frequently crash the Mermaid 11 graphlib parser.
 */
function simplifyMermaidSyntax(code: string): string {
  const s = code
    .split('\n')
    .filter(l => !/^\s*(subgraph\b|end\s*$|style\b|classDef\b|class\b|linkStyle\b)/i.test(l))
    .join('\n')
  return s.replace(/^(flowchart|graph)\s+(TD|TB)\b/im, '$1 LR')
}

// Global FIFO queue with per-render timeout to serialize renders without deadlocks
let globalRenderQueue: Promise<any> = Promise.resolve()

function enqueueRender<T>(fn: () => Promise<T>): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    globalRenderQueue = globalRenderQueue
      .catch(() => {})
      .then(async () => {
        try {
          const res = await fn()
          resolve(res)
        } catch (e) {
          reject(e)
        }
      })
  })
}

const renderWithTimeout = async (id: string, codeToRender: string, timeoutMs = 4000): Promise<string> => {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      reject(new Error('Mermaid render timed out'))
    }, timeoutMs)

    mermaid.parse(codeToRender)
      .then(() => mermaid.render(id, codeToRender))
      .then((res) => {
        clearTimeout(timer)
        if (res && typeof res.svg === 'string' && res.svg.includes('<svg')) {
          resolve(res.svg)
        } else {
          reject(new Error('Invalid SVG returned'))
        }
      })
      .catch((err) => {
        clearTimeout(timer)
        reject(err)
      })
  })
}

function adjustSvgColors(container: HTMLDivElement) {
  const svg = container.querySelector('svg')
  if (!svg) return

  svg.style.display = 'block'
  svg.style.margin = '0 auto'
  svg.style.maxWidth = '100%'
  svg.style.height = 'auto'
  svg.style.maxHeight = '480px'
}

export function MermaidRenderer({ code, title }: MermaidProps) {
  const containerRef = useRef<HTMLDivElement>(null)
  const [error, setError] = useState<string | null>(null)
  const [rendered, setRendered] = useState(0)

  useEffect(() => {
    if (!containerRef.current || !code) return

    let isMounted = true

    const renderDiagram = async () => {
      const baseCode = sanitizeMermaidBase(code)
      if (!baseCode) return

      const id = `m_${Date.now()}_${Math.random().toString(36).slice(2, 9)}`

      try {
        const svg = await enqueueRender(async () => {
          // Clean any leftover orphan elements in document.body
          document.querySelectorAll('[id^="dmermaid_"], [id^="m_"]').forEach(el => {
            if (el.parentNode === document.body) el.remove()
          })

          // Step 1: Try with repaired syntax (auto-quotes node labels, normalizes arrows & subgraphs)
          const repaired = repairMermaidSyntax(baseCode)
          const repId = `m_${Date.now()}_${Math.random().toString(36).slice(2, 9)}`
          try {
            return await renderWithTimeout(repId, repaired, 3500)
          } catch (e1: any) {
            console.warn('Repaired Mermaid render failed, trying direct base code:', e1?.message)
          }

          // Step 2: Try base sanitized code directly
          const baseId = `base_${Date.now()}_${Math.random().toString(36).slice(2, 9)}`
          try {
            return await renderWithTimeout(baseId, baseCode, 3500)
          } catch (e2: any) {
            console.warn('Direct base Mermaid render failed, trying simplified syntax:', e2?.message)
          }

          // Step 3: Try simplified structure (strip subgraphs and styles)
          const simplified = simplifyMermaidSyntax(repaired)
          const simpId = `simp_${Date.now()}_${Math.random().toString(36).slice(2, 9)}`
          return await renderWithTimeout(simpId, simplified, 3500)
        })

        if (isMounted && containerRef.current && svg) {
          containerRef.current.innerHTML = svg
          setError(null)
          setRendered(prev => prev + 1)
        } else if (isMounted) {
          setError('Failed to render diagram')
        }
      } catch (err: any) {
        console.warn('All Mermaid render strategies failed:', err)
        if (isMounted) {
          setError(err?.message || 'Failed to render diagram')
        }
      } finally {
        // Clean up any leaked DOM elements in document.body
        const badElements = document.querySelectorAll(`[id*="${id}"], [id^="dmermaid_"], body > svg`)
        badElements.forEach(el => {
          if (el.innerHTML?.includes('Syntax error') || el.id?.startsWith('m_') || el.id?.startsWith('dmermaid_')) {
            el.remove()
          }
        })
      }
    }

    renderDiagram()

    return () => {
      isMounted = false
    }
  }, [code])

  useEffect(() => {
    if (containerRef.current) {
      adjustSvgColors(containerRef.current)
    }
  }, [rendered, error])

  return (
    <div className="dd-mermaid-wrapper">
      {title && !error && <div className="dd-mermaid-title">{title}</div>}
      <div 
        ref={containerRef} 
        className="dd-mermaid-container" 
        style={{ display: error ? 'none' : 'flex' }}
      />
      {error && (
        <div style={{
          margin: '16px 0',
          width: '100%',
          borderRadius: '8px',
          border: '1px solid var(--border)',
          background: 'var(--bg-secondary)',
          overflow: 'hidden'
        }}>
          <div style={{
            display: 'flex',
            justifyContent: 'space-between',
            alignItems: 'center',
            padding: '8px 14px',
            background: 'var(--bg-hover)',
            borderBottom: '1px solid var(--border)',
            fontSize: '11px',
            fontWeight: 600,
            color: 'var(--text-muted)',
            textTransform: 'uppercase',
            letterSpacing: '0.05em'
          }}>
            <span>{title || 'Workflow Architecture (Text View)'}</span>
            <span style={{ fontSize: '10px', color: 'var(--accent-primary)', fontWeight: 700 }}>Diagram</span>
          </div>
          <pre style={{
            margin: 0,
            padding: '14px 16px',
            fontSize: '12px',
            fontFamily: 'var(--font-mono)',
            lineHeight: 1.5,
            color: 'var(--text-body)',
            overflowX: 'auto',
            background: 'transparent'
          }}>
            {code}
          </pre>
        </div>
      )}
    </div>
  )
}