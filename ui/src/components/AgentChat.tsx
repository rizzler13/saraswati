/**
 * AgentChat — Global chatting interface with Saraswati.
 * Features a modern Claude/ChatGPT-style collapsible sidebar for past conversations,
 * session grouping, paper attachment, and streaming token responses.
 */
import { useState, useRef, useEffect, useCallback, useMemo } from 'react'
import { MarkdownMathRenderer } from './viz/KaTeXRenderer'
import { MermaidRenderer } from './viz/MermaidRenderer'
import { API_BASE_URL } from '../config'
import { useAuth, type ChatMessage, type ChatSession } from './auth/AuthContext'
import type { Paper } from '../App'

interface AgentChatProps {
  attachedPaper: Paper | null
  setAttachedPaper: (paper: Paper | null) => void
}

export function AgentChat({ attachedPaper, setAttachedPaper }: AgentChatProps) {
  const { chats, saveChatMessage, saveAttachedPaper, deleteChatSession } = useAuth()
  const [messages, setMessages] = useState<ChatMessage[]>([])
  const [input, setInput] = useState('')
  const [isLoading, setIsLoading] = useState(false)
  const [sidebarOpen, setSidebarOpen] = useState<boolean>(() => {
    return localStorage.getItem('saraswati_chat_sidebar') !== 'false'
  })
  const [sessionSearch, setSessionSearch] = useState('')

  // Search Modal state
  const [showSearch, setShowSearch] = useState(false)
  const [searchQuery, setSearchQuery] = useState('')
  const [searchResults, setSearchResults] = useState<Paper[]>([])
  const [isSearching, setIsSearching] = useState(false)
  const searchDebounce = useRef<ReturnType<typeof setTimeout> | null>(null)

  const scrollRef = useRef<HTMLDivElement>(null)

  const toggleSidebar = () => {
    setSidebarOpen(prev => {
      const next = !prev
      localStorage.setItem('saraswati_chat_sidebar', String(next))
      return next
    })
  }

  // Auto-scroll to bottom
  useEffect(() => {
    if (scrollRef.current) {
      scrollRef.current.scrollTop = scrollRef.current.scrollHeight
    }
  }, [messages, isLoading])

  // Load chat history from context when attachedPaper changes or chats update
  useEffect(() => {
    const activeId = attachedPaper ? attachedPaper.id : 'global'
    const matchingChat = chats.find(c => c.paperId === activeId)
    if (matchingChat) {
      setMessages(matchingChat.messages || [])
    } else {
      setMessages([])
    }
  }, [attachedPaper, chats])

  // Search papers on arXiv for attachment
  const doSearch = useCallback(async (q: string) => {
    if (!q.trim() || q.trim().length < 2) {
      setSearchResults([])
      setIsSearching(false)
      return
    }
    setIsSearching(true)
    try {
      const resp = await fetch(`${API_BASE_URL}/api/papers/search?q=${encodeURIComponent(q.trim())}`)
      if (resp.ok) {
        const data = await resp.json()
        setSearchResults(data)
      }
    } catch (e) {
      console.error('Search failed:', e)
    } finally {
      setIsSearching(false)
    }
  }, [])

  useEffect(() => {
    if (searchDebounce.current) clearTimeout(searchDebounce.current)
    if (searchQuery.trim().length >= 2) {
      searchDebounce.current = setTimeout(() => doSearch(searchQuery), 350)
    } else {
      setSearchResults([])
    }
    return () => { if (searchDebounce.current) clearTimeout(searchDebounce.current) }
  }, [searchQuery, doSearch])

  // Filter and group sessions for the sidebar
  const filteredChats = useMemo(() => {
    let list = chats.filter(c => c.paperId !== 'global' || (c.messages && c.messages.length > 0))
    if (sessionSearch.trim()) {
      const q = sessionSearch.toLowerCase().trim()
      list = list.filter(c => 
        (c.paperTitle || '').toLowerCase().includes(q) || 
        (c.paperId || '').toLowerCase().includes(q)
      )
    }
    return list.sort((a, b) => b.updatedAt - a.updatedAt)
  }, [chats, sessionSearch])

  const groupedSessions = useMemo(() => {
    const now = Date.now()
    const oneDay = 24 * 60 * 60 * 1000
    const groups: { [key: string]: ChatSession[] } = {
      'Today': [],
      'Yesterday': [],
      'Previous 7 Days': [],
      'Previous 30 Days': [],
      'Older': []
    }

    filteredChats.forEach(chat => {
      const diff = now - chat.updatedAt
      if (diff < oneDay) {
        groups['Today'].push(chat)
      } else if (diff < 2 * oneDay) {
        groups['Yesterday'].push(chat)
      } else if (diff < 7 * oneDay) {
        groups['Previous 7 Days'].push(chat)
      } else if (diff < 30 * oneDay) {
        groups['Previous 30 Days'].push(chat)
      } else {
        groups['Older'].push(chat)
      }
    })
    return groups
  }, [filteredChats])

  // Start a new research chat
  const handleNewChat = () => {
    setAttachedPaper(null)
    setMessages([])
  }

  // Switch to a specific session
  const selectSession = (chat: ChatSession) => {
    if (chat.paperId === 'global') {
      setAttachedPaper(null)
    } else if (chat.attachedPaper) {
      setAttachedPaper(chat.attachedPaper)
    } else {
      setAttachedPaper({
        id: chat.paperId,
        title: chat.paperTitle,
        abstract: '',
        authors: [],
        date: '',
        tags: [],
        source: 'arxiv',
        url: `https://arxiv.org/abs/${chat.paperId}`,
        score: 0,
      })
    }
  }

  // Send message to backend agent (with streaming token support)
  const sendMessage = async () => {
    const queryStr = input.trim()
    if (!queryStr || isLoading) return

    const userMsg: ChatMessage = { role: 'user', content: queryStr, timestamp: Date.now() }
    const updatedMessages = [...messages, userMsg]
    setMessages(updatedMessages)
    setInput('')
    setIsLoading(true)

    const activeId = attachedPaper ? attachedPaper.id : 'global'
    const activeTitle = attachedPaper ? attachedPaper.title : 'General Session'

    // Save user message immediately
    saveChatMessage(activeId, activeTitle, updatedMessages, attachedPaper)

    const requestBody = {
      query: queryStr,
      paper_id: activeId,
      paper_title: activeTitle,
      paper_abstract: attachedPaper ? attachedPaper.abstract : 'General scientific inquiries.',
      history: updatedMessages.slice(-6).map(m => ({ role: m.role, content: m.content })),
    }

    try {
      // Try streaming endpoint first for sub-300ms time-to-first-token
      const streamResp = await fetch(`${API_BASE_URL}/api/research/stream`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(requestBody),
      })

      if (streamResp.ok && streamResp.body) {
        const reader = streamResp.body.getReader()
        const decoder = new TextDecoder()
        let assistantContent = ''
        let assignedAgent = 'research'

        // Placeholder assistant message
        const assistantPlaceholder: ChatMessage = {
          role: 'assistant',
          content: '',
          agent: assignedAgent,
          timestamp: Date.now(),
        }
        setMessages([...updatedMessages, assistantPlaceholder])

        let buffer = ''
        while (true) {
          const { done, value } = await reader.read()
          if (done) break
          buffer += decoder.decode(value, { stream: true })
          const lines = buffer.split('\n\n')
          buffer = lines.pop() || ''

          for (const line of lines) {
            if (line.startsWith('data: ')) {
              try {
                const event = JSON.parse(line.slice(6))
                if (event.type === 'start' && event.agent) {
                  assignedAgent = event.agent
                } else if (event.type === 'token' && event.token) {
                  assistantContent += event.token
                  setMessages(prev => {
                    const next = [...prev]
                    const lastIdx = next.length - 1
                    if (lastIdx >= 0 && next[lastIdx].role === 'assistant') {
                      next[lastIdx] = {
                        ...next[lastIdx],
                        content: assistantContent,
                        agent: assignedAgent
                      }
                    }
                    return next
                  })
                } else if (event.type === 'error') {
                  console.error('SSE backend error:', event.message)
                  assistantContent = `⚠️ Error: ${event.message || 'Generation failed. Please try again.'}`
                  setMessages(prev => {
                    const next = [...prev]
                    const lastIdx = next.length - 1
                    if (lastIdx >= 0 && next[lastIdx].role === 'assistant') {
                      next[lastIdx] = {
                        ...next[lastIdx],
                        content: assistantContent,
                        agent: assignedAgent
                      }
                    }
                    return next
                  })
                  break
                }
              } catch (e) {
                // Ignore non-JSON or chunk slice parse errors
              }
            }
          }
        }

        const finalAssistantMsg: ChatMessage = {
          role: 'assistant',
          content: assistantContent || 'No response generated.',
          agent: assignedAgent,
          timestamp: Date.now(),
        }
        const finalMessages = [...updatedMessages, finalAssistantMsg]
        setMessages(finalMessages)
        saveChatMessage(activeId, activeTitle, finalMessages, attachedPaper)
        return
      }

      // Fallback to standard POST if streaming is not available
      const resp = await fetch(`${API_BASE_URL}/api/research`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(requestBody),
      })

      if (!resp.ok) throw new Error(`HTTP ${resp.status}`)
      const data = await resp.json()

      const assistantMsg: ChatMessage = {
        role: 'assistant',
        content: data.content || 'No response.',
        agent: data.agent,
        timestamp: Date.now(),
      }
      const finalMessages = [...updatedMessages, assistantMsg]
      setMessages(finalMessages)
      saveChatMessage(activeId, activeTitle, finalMessages, attachedPaper)

    } catch (e: any) {
      const errorMsg: ChatMessage = {
        role: 'assistant',
        content: `Error: ${e.message}. Please verify backend connection.`,
        agent: 'error',
        timestamp: Date.now(),
      }
      const finalMessages = [...updatedMessages, errorMsg]
      setMessages(finalMessages)
      saveChatMessage(activeId, activeTitle, finalMessages, attachedPaper)
    } finally {
      setIsLoading(false)
    }
  }

  const handleKeyDown = (e: React.KeyboardEvent) => {
    if (e.key === 'Enter' && !e.shiftKey) {
      e.preventDefault()
      sendMessage()
    }
  }

  // Clear current chat
  const clearCurrentChat = async () => {
    if (!window.confirm('Clear messages in this conversation?')) return
    setMessages([])
    const activeId = attachedPaper ? attachedPaper.id : 'global'
    const activeTitle = attachedPaper ? attachedPaper.title : 'General Session'
    saveChatMessage(activeId, activeTitle, [], attachedPaper)
  }

  // Render markdown & math
  const renderContent = (content: string) => {
    const mermaidRegex = /```mermaid\n([\s\S]*?)```/g
    const parts: { type: 'text' | 'mermaid'; value: string }[] = []
    let lastIndex = 0
    let match

    while ((match = mermaidRegex.exec(content)) !== null) {
      if (match.index > lastIndex) {
        parts.push({ type: 'text', value: content.slice(lastIndex, match.index) })
      }
      parts.push({ type: 'mermaid', value: match[1] })
      lastIndex = match.index + match[0].length
    }
    if (lastIndex < content.length) {
      parts.push({ type: 'text', value: content.slice(lastIndex) })
    }

    return parts.map((part, i) => {
      if (part.type === 'mermaid') {
        return <MermaidRenderer key={i} code={part.value} />
      }
      return <MarkdownMathRenderer key={i} text={part.value} />
    })
  }

  const activeId = attachedPaper ? attachedPaper.id : 'global'

  return (
    <div className="page-full" style={{ display: 'flex', height: 'calc(100vh - var(--header-h) - 40px)', gap: 0, padding: 0 }}>
      {/* ========================================================================= */}
      {/*  LEFT SIDEBAR: Claude / ChatGPT Style Drawer                              */}
      {/* ========================================================================= */}
      {sidebarOpen && (
        <aside
          style={{
            width: 280,
            minWidth: 280,
            maxWidth: 280,
            background: 'var(--bg-secondary)',
            borderRight: '1px solid var(--border)',
            display: 'flex',
            flexDirection: 'column',
            height: '100%',
            transition: 'width 0.2s ease',
            zIndex: 10,
          }}
        >
          {/* Sidebar Top Action Bar */}
          <div style={{ padding: '14px 14px 10px', display: 'flex', alignItems: 'center', gap: 8 }}>
            <button
              onClick={handleNewChat}
              style={{
                flex: 1,
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'center',
                gap: 8,
                padding: '8px 12px',
                background: 'var(--bg-primary)',
                border: '1px solid var(--border)',
                borderRadius: 6,
                fontSize: 13,
                fontWeight: 600,
                color: 'var(--text-primary)',
                cursor: 'pointer',
                transition: 'all 0.15s',
              }}
              className="research-nav-btn"
              title="Start a new chat session"
            >
              <span style={{ fontSize: 16, lineHeight: 1, color: 'var(--accent-primary)' }}>+</span>
              New Research Chat
            </button>

            <button
              onClick={toggleSidebar}
              style={{
                background: 'none',
                border: '1px solid var(--border)',
                borderRadius: 6,
                padding: '8px 10px',
                color: 'var(--text-secondary)',
                cursor: 'pointer',
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'center',
              }}
              title="Collapse sidebar"
            >
              <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5">
                <polyline points="15 18 9 12 15 6" />
              </svg>
            </button>
          </div>

          {/* Search sessions input */}
          <div style={{ padding: '0 14px 10px' }}>
            <div
              style={{
                display: 'flex',
                alignItems: 'center',
                background: 'var(--bg-input)',
                border: '1px solid var(--border)',
                borderRadius: 6,
                padding: '4px 8px',
                gap: 6,
              }}
            >
              <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" style={{ color: 'var(--text-muted)' }}>
                <circle cx="11" cy="11" r="8" />
                <line x1="21" y1="21" x2="16.65" y2="16.65" />
              </svg>
              <input
                type="text"
                placeholder="Search conversations..."
                value={sessionSearch}
                onChange={e => setSessionSearch(e.target.value)}
                style={{
                  background: 'none',
                  border: 'none',
                  outline: 'none',
                  fontSize: 12,
                  color: 'var(--text-primary)',
                  width: '100%',
                }}
              />
              {sessionSearch && (
                <button
                  onClick={() => setSessionSearch('')}
                  style={{ background: 'none', border: 'none', color: 'var(--text-muted)', cursor: 'pointer', fontSize: 12, padding: 0 }}
                >
                  &times;
                </button>
              )}
            </div>
          </div>

          {/* Session List Grouped Chronologically */}
          <div style={{ flex: 1, overflowY: 'auto', padding: '0 10px 14px' }}>
            {/* General session entry always at top */}
            <div
              onClick={() => { setAttachedPaper(null) }}
              style={{
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'space-between',
                padding: '8px 10px',
                borderRadius: 6,
                cursor: 'pointer',
                marginBottom: 6,
                background: activeId === 'global' ? 'var(--bg-hover)' : 'transparent',
                borderLeft: activeId === 'global' ? '2px solid var(--accent-primary)' : '2px solid transparent',
                transition: 'background 0.12s',
              }}
              title="General AI research assistant"
            >
              <div style={{ display: 'flex', alignItems: 'center', gap: 8, overflow: 'hidden' }}>
                <span style={{ fontSize: 13, color: 'var(--accent-primary)' }}>✦</span>
                <span style={{ fontSize: 13, fontWeight: activeId === 'global' ? 600 : 500, color: 'var(--text-primary)', whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}>
                  General Session
                </span>
              </div>
            </div>

            {Object.entries(groupedSessions).map(([groupTitle, sessionList]) => {
              if (sessionList.length === 0) return null
              return (
                <div key={groupTitle} style={{ marginTop: 14 }}>
                  <div style={{ fontSize: 11, fontWeight: 700, textTransform: 'uppercase', letterSpacing: '0.05em', color: 'var(--text-muted)', padding: '4px 8px 6px' }}>
                    {groupTitle}
                  </div>
                  <div style={{ display: 'flex', flexDirection: 'column', gap: 2 }}>
                    {sessionList.map(chat => {
                      const isActive = activeId === chat.paperId
                      return (
                        <div
                          key={chat.paperId}
                          onClick={() => selectSession(chat)}
                          style={{
                            display: 'flex',
                            alignItems: 'center',
                            justifyContent: 'space-between',
                            padding: '8px 10px',
                            borderRadius: 6,
                            cursor: 'pointer',
                            background: isActive ? 'var(--bg-hover)' : 'transparent',
                            borderLeft: isActive ? '2px solid var(--accent-primary)' : '2px solid transparent',
                            color: isActive ? 'var(--text-primary)' : 'var(--text-secondary)',
                            transition: 'all 0.12s',
                            position: 'relative',
                          }}
                          className="chat-sidebar-item"
                        >
                          <div style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', flex: 1, paddingRight: 6 }}>
                            <div style={{ fontSize: 13, fontWeight: isActive ? 600 : 500, color: 'inherit', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                              {chat.paperTitle || 'Untitled Chat'}
                            </div>
                            <div style={{ fontSize: 11, color: 'var(--text-muted)' }}>
                              {chat.paperId.startsWith('global') ? 'General' : `arXiv: ${chat.paperId}`}
                            </div>
                          </div>

                          {/* Delete session button */}
                          <button
                            onClick={(e) => {
                              e.stopPropagation()
                              if (window.confirm(`Delete chat history for "${chat.paperTitle}"?`)) {
                                deleteChatSession(chat.paperId)
                                if (activeId === chat.paperId) {
                                  setAttachedPaper(null)
                                  setMessages([])
                                }
                              }
                            }}
                            style={{
                              background: 'none',
                              border: 'none',
                              color: 'var(--text-muted)',
                              cursor: 'pointer',
                              padding: '2px 4px',
                              borderRadius: 4,
                              opacity: 0.6,
                              fontSize: 12,
                            }}
                            title="Delete session"
                          >
                            <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
                              <path d="M3 6h18M19 6v14a2 2 0 01-2 2H7a2 2 0 01-2-2V6m3 0V4a2 2 0 012-2h4a2 2 0 012 2v2" />
                            </svg>
                          </button>
                        </div>
                      )
                    })}
                  </div>
                </div>
              )
            })}

            {filteredChats.length === 0 && sessionSearch && (
              <div style={{ padding: '20px 10px', textAlign: 'center', fontSize: 12, color: 'var(--text-muted)' }}>
                No past conversations match "{sessionSearch}".
              </div>
            )}
          </div>
        </aside>
      )}

      {/* ========================================================================= */}
      {/*  MAIN CHAT STAGE                                                          */}
      {/* ========================================================================= */}
      <main style={{ flex: 1, display: 'flex', flexDirection: 'column', height: '100%', padding: '16px 24px', overflow: 'hidden' }}>
        {/* Top Header Bar */}
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', borderBottom: '1px solid var(--border)', paddingBottom: 12, marginBottom: 12 }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
            {!sidebarOpen && (
              <button
                onClick={toggleSidebar}
                style={{
                  background: 'none',
                  border: '1px solid var(--border)',
                  borderRadius: 6,
                  padding: '6px 8px',
                  color: 'var(--text-secondary)',
                  cursor: 'pointer',
                  display: 'flex',
                  alignItems: 'center',
                  justifyContent: 'center',
                }}
                title="Expand conversations sidebar"
              >
                <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5">
                  <polyline points="9 18 15 12 9 6" />
                </svg>
              </button>
            )}

            <div>
              <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                <h1 style={{ fontSize: 18, fontWeight: 700, margin: 0, color: 'var(--text-primary)' }}>
                  Saraswati <em>Agent</em>
                </h1>
                <span style={{ fontSize: 11, padding: '2px 6px', borderRadius: 4, background: 'var(--bg-tag)', color: 'var(--text-muted)', fontWeight: 500 }}>
                  Multi-Agent Router
                </span>
              </div>
              <p style={{ margin: '2px 0 0', fontSize: 12, color: 'var(--text-muted)' }}>
                {attachedPaper ? `Focused context: arXiv ${attachedPaper.id}` : 'General inquiries across computer science & AI literature'}
              </p>
            </div>
          </div>

          {/* Paper Context & Controls */}
          <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
            {attachedPaper ? (
              <div
                style={{
                  display: 'flex',
                  alignItems: 'center',
                  gap: 8,
                  background: 'var(--bg-secondary)',
                  border: '1px solid var(--border)',
                  padding: '4px 10px',
                  borderRadius: 6,
                  fontSize: 12,
                  maxWidth: 320,
                }}
              >
                <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', fontWeight: 600, color: 'var(--text-primary)' }} title={attachedPaper.title}>
                  📄 {attachedPaper.title}
                </span>
                <button
                  onClick={() => setAttachedPaper(null)}
                  style={{ background: 'none', border: 'none', color: 'var(--text-muted)', fontSize: 14, cursor: 'pointer', padding: 0 }}
                  title="Detach paper context"
                >
                  &times;
                </button>
              </div>
            ) : (
              <button
                onClick={() => setShowSearch(true)}
                style={{
                  display: 'flex',
                  alignItems: 'center',
                  gap: 6,
                  background: 'var(--bg-secondary)',
                  border: '1px dashed var(--border)',
                  padding: '6px 12px',
                  borderRadius: 6,
                  fontSize: 12,
                  cursor: 'pointer',
                  color: 'var(--text-secondary)',
                  fontWeight: 500,
                }}
              >
                <span>+</span> Attach arXiv Paper
              </button>
            )}

            {messages.length > 0 && (
              <button
                onClick={clearCurrentChat}
                style={{
                  background: 'none',
                  border: '1px solid var(--border)',
                  padding: '6px 12px',
                  borderRadius: 6,
                  fontSize: 12,
                  cursor: 'pointer',
                  color: 'var(--text-muted)',
                }}
              >
                Clear
              </button>
            )}
          </div>
        </div>

        {/* Message Feed */}
        <div
          ref={scrollRef}
          style={{
            flex: 1,
            overflowY: 'auto',
            display: 'flex',
            flexDirection: 'column',
            gap: 16,
            padding: '16px 20px',
            border: '1px solid var(--border)',
            borderRadius: 8,
            background: 'var(--bg-secondary)',
            marginBottom: 14,
          }}
        >
          {messages.length === 0 && (
            <div style={{ textAlign: 'center', color: 'var(--text-muted)', margin: 'auto', maxWidth: 460, padding: 20 }}>
              <div style={{ width: 44, height: 44, margin: '0 auto 12px', borderRadius: '50%', background: 'var(--bg-tag)', display: 'flex', alignItems: 'center', justifyContent: 'center', color: 'var(--accent-primary)', fontSize: 20 }}>
                ✦
              </div>
              <h3 style={{ fontSize: 16, fontWeight: 700, color: 'var(--text-primary)', margin: '0 0 6px' }}>
                {attachedPaper ? attachedPaper.title : 'Talk with Saraswati'}
              </h3>
              <p style={{ fontSize: 13, lineHeight: 1.5, margin: 0, color: 'var(--text-secondary)' }}>
                {attachedPaper
                  ? 'Ask technical questions regarding this paper\'s equations, architectural decisions, benchmarks, or limitations.'
                  : 'Ask anything about machine learning, model architectures, or attach any arXiv paper to explore its contents.'}
              </p>
            </div>
          )}

          {messages.map((msg, i) => (
            <div
              key={i}
              style={{
                maxWidth: '85%',
                padding: '12px 16px',
                borderRadius: 8,
                fontSize: 14,
                lineHeight: 1.6,
                alignSelf: msg.role === 'user' ? 'flex-end' : 'flex-start',
                background: msg.role === 'user' ? 'var(--accent-primary)' : 'var(--bg-primary)',
                color: msg.role === 'user' ? '#fff' : 'var(--text-primary)',
                border: msg.role === 'user' ? 'none' : '1px solid var(--border-light)',
                borderBottomRightRadius: msg.role === 'user' ? 2 : 8,
                borderBottomLeftRadius: msg.role === 'assistant' ? 2 : 8,
              }}
            >
              {msg.agent && msg.role === 'assistant' && (
                <div style={{ fontSize: 10, fontWeight: 700, textTransform: 'uppercase', color: 'var(--accent-primary)', marginBottom: 4, letterSpacing: '0.05em' }}>
                  {msg.agent} agent
                </div>
              )}
              <div className="research-msg-content" style={{ color: 'inherit' }}>
                {msg.role === 'assistant' ? renderContent(msg.content) : msg.content}
              </div>
            </div>
          ))}

          {isLoading && messages[messages.length - 1]?.role !== 'assistant' && (
            <div
              style={{
                alignSelf: 'flex-start',
                background: 'var(--bg-primary)',
                border: '1px solid var(--border-light)',
                padding: '10px 14px',
                borderRadius: 8,
                borderBottomLeftRadius: 2,
                maxWidth: '85%',
              }}
            >
              <div style={{ display: 'flex', alignItems: 'center', gap: 8, color: 'var(--text-muted)', fontSize: 13 }}>
                <div className="loading-spinner" style={{ width: 14, height: 14, margin: 0 }} />
                <span>Thinking & retrieving context...</span>
              </div>
            </div>
          )}
        </div>

        {/* Input Bar */}
        <div style={{ display: 'flex', gap: 10, position: 'relative' }}>
          <textarea
            style={{
              flex: 1,
              background: 'var(--bg-primary)',
              border: '1px solid var(--border)',
              borderRadius: 6,
              padding: '12px 16px',
              fontSize: 14,
              fontFamily: 'var(--font-primary)',
              color: 'var(--text-primary)',
              resize: 'none',
              outline: 'none',
              height: 48,
              lineHeight: '22px',
            }}
            placeholder={attachedPaper ? `Ask about "${attachedPaper.title.slice(0, 45)}..."` : 'Ask a research inquiry...'}
            value={input}
            onChange={e => setInput(e.target.value)}
            onKeyDown={handleKeyDown}
          />
          <button
            onClick={sendMessage}
            disabled={isLoading || !input.trim()}
            style={{
              background: 'var(--accent-primary)',
              color: '#fff',
              border: 'none',
              borderRadius: 6,
              padding: '0 20px',
              fontSize: 14,
              fontWeight: 600,
              cursor: 'pointer',
              opacity: (isLoading || !input.trim()) ? 0.5 : 1,
              transition: 'opacity 0.15s',
            }}
          >
            Send
          </button>
        </div>
      </main>

      {/* ========================================================================= */}
      {/*  SEARCH & ATTACH MODAL                                                    */}
      {/* ========================================================================= */}
      {showSearch && (
        <div className="modal-overlay" onClick={() => setShowSearch(false)}>
          <div className="modal-panel" onClick={e => e.stopPropagation()} style={{ maxWidth: 640 }}>
            <button className="modal-close" onClick={() => setShowSearch(false)}>&times;</button>
            <h2 className="modal-title" style={{ fontSize: 18, fontWeight: 700, marginBottom: 12 }}>
              Attach arXiv Paper to Chat Session
            </h2>

            <div className="premium-search-bar" style={{ marginBottom: 20 }}>
              <div className="premium-search-icon">
                <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5">
                  <circle cx="11" cy="11" r="8" />
                  <line x1="21" y1="21" x2="16.65" y2="16.65" />
                </svg>
              </div>
              <input
                type="text"
                className="premium-search-input"
                placeholder="Search by paper title, author, or arXiv ID (e.g. 1706.03762)..."
                value={searchQuery}
                onChange={e => setSearchQuery(e.target.value)}
                autoFocus
              />
              {searchQuery && (
                <button
                  className="premium-search-clear"
                  onClick={() => setSearchQuery('')}
                  title="Clear search"
                  style={{ marginRight: isSearching ? 24 : 0 }}
                >
                  &times;
                </button>
              )}
              {isSearching && (
                <div className="loading-spinner" style={{ width: 16, height: 16, position: 'absolute', right: 14, top: 10 }} />
              )}
            </div>

            <div style={{ maxHeight: 320, overflowY: 'auto', display: 'flex', flexDirection: 'column', gap: 10 }}>
              {searchResults.map(paper => (
                <div
                  key={paper.id}
                  onClick={() => {
                    setAttachedPaper(paper)
                    setShowSearch(false)
                    setSearchQuery('')
                    setSearchResults([])
                    saveAttachedPaper(paper.id, paper)
                  }}
                  style={{
                    padding: 12,
                    border: '1px solid var(--border-light)',
                    borderRadius: 6,
                    cursor: 'pointer',
                    transition: 'background 0.1s',
                  }}
                  className="research-available-card"
                >
                  <div style={{ fontWeight: 600, fontSize: 13, color: 'var(--text-primary)', marginBottom: 4 }}>
                    {paper.title}
                  </div>
                  <div style={{ fontSize: 11, color: 'var(--text-muted)' }}>
                    {paper.authors?.slice(0, 3).join(', ')} &middot; arXiv: {paper.id}
                  </div>
                </div>
              ))}
              {!isSearching && searchResults.length === 0 && searchQuery.trim().length >= 2 && (
                <div style={{ textAlign: 'center', color: 'var(--text-muted)', padding: 20, fontSize: 13 }}>
                  No papers found. Try different keywords or an exact arXiv ID.
                </div>
              )}
            </div>
          </div>
        </div>
      )}
    </div>
  )
}
