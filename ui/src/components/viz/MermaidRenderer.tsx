/**
 * Mermaid diagram renderer.
 * Renders Mermaid markup into SVG diagrams.
 */
import { useEffect, useRef, useState } from 'react'
import mermaid from 'mermaid'

// Initialize mermaid with base theme matching the monochrome/terracotta aesthetic
mermaid.initialize({
  startOnLoad: false,
  theme: 'base',
  securityLevel: 'loose',
  fontFamily: 'var(--font-sans, system-ui)',
  themeVariables: {
    primaryColor: '#ffffff',
    primaryTextColor: '#111111',
    primaryBorderColor: '#e2e8f0', // slate-200
    lineColor: '#c9553a', // accent terracotta
    secondaryColor: '#f8fafc',
    tertiaryColor: '#ffffff',
    // Node colors
    nodeBorder: '#cbd5e1', // slate-300
    mainBkg: '#ffffff',
    textColor: '#0f172a', // slate-900
    // Edge/Arrow colors
    edgeColor: '#64748b', // slate-500
    arrowheadColor: '#c9553a',
    fontFamily: 'var(--font-sans, system-ui)',
    fontSize: '15px', // Larger font for legibility
  },
  flowchart: {
    useMaxWidth: true,
    htmlLabels: true,
    nodeSpacing: 50,
    rankSpacing: 60,
    padding: 30, // Increased internal padding for more breadth in boxes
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
 * Mindmaps in Mermaid 11 often crash on node IDs, quotes, and non-standard syntax.
 * Converting to flowchart TD preserves the exact hierarchy while ensuring 100% render reliability.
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

    // Strip emojis and clean quotes
    label = stripEmojis(label).replace(/"/g, '#quot;').trim()
    if (!label) label = 'Node'

    nodeCount++
    const nodeId = `mm_${nodeCount}`

    // Find parent from stack based on indentation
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

function correctMermaidSyntax(rawCode: string): string {
  let c = rawCode.trim()

  // Remove markdown wrapper if present
  if (c.startsWith('```mermaid')) {
    c = c.slice(10)
  } else if (c.startsWith('```')) {
    c = c.slice(3)
  }
  if (c.endsWith('```')) {
    c = c.slice(0, -3)
  }
  c = c.trim()

  // Strip all emojis from diagram code (maintains academic seriousness and prevents font/parser errors)
  c = c.replace(EMOJI_REGEX, '')

  // If diagram is a mindmap, convert to a robust flowchart TD tree
  if (/^mindmap\b/i.test(c)) {
    return convertMindmapToFlowchart(c)
  }

  // 1. Strip trailing / inline comments on lines: "H --> A  %% loop" -> "H --> A"
  c = c.split('\n').map(line => {
    const trimmed = line.trim()
    if (trimmed.startsWith('%%')) return line
    return line.replace(/\s+%%.*$/, '')
  }).join('\n')

  // 2. Normalize diagram header if missing direction
  const firstLine = c.split('\n')[0].trim()
  if (/^flowchart\s*$/i.test(firstLine)) {
    c = c.replace(/^flowchart\s*$/i, 'flowchart TD')
  } else if (/^graph\s*$/i.test(firstLine)) {
    c = c.replace(/^graph\s*$/i, 'graph TD')
  }

  // Reserved keywords that shouldn't be lone node IDs
  const reservedKeywords = new Set(['end', 'subgraph', 'graph', 'flowchart', 'classDef', 'class', 'click', 'style', 'direction'])

  // Detect all subgraph IDs to avoid naming collisions with nodes
  const subgraphIds = new Set<string>()
  const subgraphRegex = /^\s*subgraph\s+([a-zA-Z0-9_-]+)/i
  c.split('\n').forEach(line => {
    const match = line.match(subgraphRegex)
    if (match) {
      subgraphIds.add(match[1])
    }
  })

  // Shape definitions ordered by specificity (multi-char openers first)
  const shapes = [
    { open: '([', close: '])' },
    { open: '[[', close: ']]' },
    { open: '[(', close: ')]' },
    { open: '((', close: '))' },
    { open: '{{', close: '}}' },
    { open: '[\\', close: '/]' },
    { open: '[/', close: '\\]' },
    { open: '[', close: ']' },
    { open: '(', close: ')' },
    { open: '{', close: '}' },
    { open: '>', close: ']' }
  ]

  function quoteLabel(label: string): string {
    let clean = label.trim()
    // If already wrapped in quotes, unwrap first
    if ((clean.startsWith('"') && clean.endsWith('"')) || (clean.startsWith("'") && clean.endsWith("'"))) {
      clean = clean.slice(1, -1)
    }
    // Replace internal double quotes with #quot; entity to prevent Mermaid lexer collision
    clean = clean.replace(/"/g, '#quot;')
    // Strip markdown bold and italic
    clean = clean.replace(/\*\*/g, '').replace(/\*/g, '')
    // Strip any remaining emojis
    clean = stripEmojis(clean)
    return `"${clean}"`
  }

  function findClose(str: string, start: number, close: string): number {
    const sub = str.substring(start)
    const arrowBound = sub.search(/\s+(--+>|==+>|-\.+-?>|<--+>|&)\s+/)
    const searchIn = arrowBound !== -1 ? sub.substring(0, arrowBound) : sub
    const idx = searchIn.lastIndexOf(close)
    return idx !== -1 ? start + idx : -1
  }

  const lines = c.split('\n').map(line => {
    const indent = line.match(/^\s*/)?.[0] || ''
    let l = line.trim()
    
    // Skip empty, comments, keywords
    if (!l || l.startsWith('#') || l.startsWith('%%')) return line
    if (/^(end|direction\s|click\s|classDef\s|class\s|linkStyle\s)/i.test(l)) return line

    // Allow diagram header types to pass through untouched
    if (/^(flowchart|graph|sequenceDiagram|classDiagram|stateDiagram|erDiagram|gitGraph|pie|mindmap|timeline|quadrantChart|xychart|architecture)\b/i.test(l)) {
      return line
    }

    // Handle subgraph with bracket label: subgraph ID [Label Text]
    const subgraphBracketMatch = l.match(/^(subgraph\s+([a-zA-Z0-9_-]+)\s*\[)(.*?)(\]\s*)$/i)
    if (subgraphBracketMatch) {
      const [, , sgId, label] = subgraphBracketMatch
      return `${indent}subgraph ${sgId}[${quoteLabel(label)}]`
    }
    
    // Handle subgraph without brackets (just ID) — pass through
    if (/^subgraph\s+/i.test(l)) return line
    
    // Handle style lines — pass through unchanged
    if (/^style\s+/i.test(l)) return line

    // Convert "-- label -->" to "-->|label|" for rock-solid stability with parens and special chars
    l = l.replace(/\s+--\s+(.*?)\s+-->\s+/g, (_m, lbl) => ` -->|${stripEmojis(lbl).replace(/\|/g, '/').replace(/"/g, "'").trim()}| `)

    // Process the line tokens and shapes
    let result = ''
    let i = 0
    
    while (i < l.length) {
      // Skip whitespace
      if (l[i] === ' ' || l[i] === '\t') {
        result += l[i]
        i++
        continue
      }
      
      // Check for & operator
      if (l[i] === '&') {
        result += '&'
        i++
        continue
      }

      const remaining = l.substring(i)
      
      // Labeled arrow: -->|label| or --|label|
      const labeledMatch = remaining.match(/^(--+|==+|-\.+-?)\|([^|]*)\|(>?)/)
      if (labeledMatch) {
        result += labeledMatch[0]
        i += labeledMatch[0].length
        continue
      }
      
      // Plain arrow: -->, ==>, -.->
      const arrowMatch = remaining.match(/^(--+>|==+>|-\.+-?>|<--+>|<==+>|--+\)|--+\}|--+\]|~~~|<-\.+-?>)/)
      if (arrowMatch) {
        result += arrowMatch[0]
        i += arrowMatch[0].length
        continue
      }

      // Check for identifier followed by a shape
      const idMatch = remaining.match(/^([a-zA-Z0-9_-]+)/)
      if (idMatch) {
        let id = idMatch[1]
        if (reservedKeywords.has(id.toLowerCase())) {
          id = `node_${id}`
        } else if (subgraphIds.has(id)) {
          id = `${id}_node`
        }

        const afterId = l.substring(i + idMatch[1].length)
        
        // Try to match a shape opener after the ID
        let matched = false
        for (const shape of shapes) {
          if (afterId.startsWith(shape.open)) {
            const contentStart = i + idMatch[1].length + shape.open.length
            const closeIdx = findClose(l, contentStart, shape.close)
            
            if (closeIdx !== -1) {
              const label = l.substring(contentStart, closeIdx)
              result += id + shape.open + quoteLabel(label) + shape.close
              i = closeIdx + shape.close.length
              matched = true
              break
            }
          }
        }
        
        if (!matched) {
          result += id
          i += idMatch[1].length
        }
        continue
      }
      
      // Any other character — pass through
      result += l[i]
      i++
    }
    
    return indent + result
  })

  return lines.filter(line => line.length > 0).join('\n')
}

// Global FIFO queue to serialize Mermaid parses and renders.
// Mermaid 11 uses a single global sandbox in document.body and a shared parser state;
// concurrent renders will collide and cause undeterministic failures.
let globalRenderQueue: Promise<void> = Promise.resolve()

function enqueueMermaidRender<T>(fn: () => Promise<T>): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    globalRenderQueue = globalRenderQueue
      .catch(() => {})
      .then(async () => {
        try {
          const res = await fn()
          resolve(res)
        } catch (err) {
          reject(err)
        }
      })
  })
}

function adjustSvgColors(container: HTMLDivElement) {
  const svg = container.querySelector('svg')
  if (!svg) return

  // Center SVG and prevent stretch
  svg.style.display = 'block'
  svg.style.margin = '0 auto'
}

export function MermaidRenderer({ code, title }: MermaidProps) {
  const containerRef = useRef<HTMLDivElement>(null)
  const [error, setError] = useState<string | null>(null)
  const [rendered, setRendered] = useState(0)

  useEffect(() => {
    if (!containerRef.current || !code) return

    let isMounted = true

    const renderDiagram = async () => {
      const cleanCode = correctMermaidSyntax(code)
      const id = `mermaid_${Date.now()}_${Math.random().toString(36).slice(2, 9)}`

      try {
        const svg = await enqueueMermaidRender(async () => {
          // Clean any leftover orphan elements in document.body before rendering
          document.querySelectorAll('[id^="dmermaid_"], [id^="mermaid_"]').forEach(el => {
            if (el.parentNode === document.body) el.remove()
          })

          // Strategy 1: Render with fully normalized and corrected syntax
          try {
            await mermaid.parse(cleanCode)
            const res = await mermaid.render(id, cleanCode)
            if (res && typeof res.svg === 'string' && res.svg.includes('<svg')) {
              return res.svg
            }
          } catch (err1: any) {
            console.warn('Primary Mermaid render failed, attempting recovery:', err1)
          }

          // Strategy 2: If subgraph nesting or styles caused failure, strip subgraphs and styles
          const simplified = cleanCode
            .split('\n')
            .filter(l => !/^\s*(subgraph\b|end\s*$|classDef\b|class\b|style\b|linkStyle\b)/i.test(l))
            .join('\n')

          const fallbackId = `mermaid_${Date.now()}_${Math.random().toString(36).slice(2, 9)}`
          await mermaid.parse(simplified)
          const res = await mermaid.render(fallbackId, simplified)
          if (res && typeof res.svg === 'string' && res.svg.includes('<svg')) {
            return res.svg
          }

          throw new Error('Mermaid failed to generate a valid SVG diagram')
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
          setError('Failed to render diagram')
        }
      } finally {
        // Clean up any leaked DOM elements injected by Mermaid in document.body
        const badElements = document.querySelectorAll(`[id*="${id}"], [id^="dmermaid_"], body > svg`)
        badElements.forEach(el => {
          if (el.innerHTML?.includes('Syntax error') || el.id?.startsWith('mermaid_') || el.id?.startsWith('dmermaid_')) {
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