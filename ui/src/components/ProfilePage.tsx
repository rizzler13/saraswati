/**
 * ProfilePage — Research Library Workspace for saved deep dives and chat sessions.
 * Implements Direction A: Linear/Notion-style Library with Bento Grid and Compact Table views,
 * domain filter chips, instant search, and one-click quick actions while preserving 100%
 * of Saraswati's minimalist design tokens.
 */
import { useState, useMemo, useEffect } from 'react'
import { useAuth } from './auth/AuthContext'
import { API_BASE_URL } from '../config'
import { classifyPaperDomain } from '../lib/research'

interface ProfilePageProps {
  onOpenChat: (paper: { id: string; title: string }) => void
  onOpenDeepDive: (paper: { id: string; title: string }) => void
}

export function ProfilePage({ onOpenChat, onOpenDeepDive }: ProfilePageProps) {
  const { user, logout, configured, chats, deepDives, loading, deleteDeepDiveRecord, deleteChatSession } = useAuth()
  
  const [platformDives, setPlatformDives] = useState<{ paper_id: string; title: string; generated_at: number; category?: string; reading_time_min?: number }[]>([])
  const [loadingPlatform, setLoadingPlatform] = useState(true)

  const [activeTab, setActiveTab] = useState<'library' | 'chats'>('library')
  const [viewMode, setViewMode] = useState<'grid' | 'table'>('grid')
  const [searchQuery, setSearchQuery] = useState('')
  const [selectedDomain, setSelectedDomain] = useState('All')
  const [sortBy, setSortBy] = useState<'recent' | 'title'>('recent')

  // Fetch all pre-generated deep dive articles from backend
  useEffect(() => {
    let isMounted = true
    const fetchPlatformDives = async () => {
      try {
        const resp = await fetch(`${API_BASE_URL}/api/deep-dive/available`)
        if (resp.ok) {
          const data = await resp.json()
          if (isMounted) setPlatformDives(data)
        }
      } catch (e) {
        console.error('Failed to fetch platform deep dives:', e)
      } finally {
        if (isMounted) setLoadingPlatform(false)
      }
    }
    fetchPlatformDives()
    return () => { isMounted = false }
  }, [])

  // Filter out empty global chat and sort in JS
  const paperChats = useMemo(() => {
    return [...chats]
      .filter(chat => chat.paperId !== 'global' || (chat.messages && chat.messages.length > 0))
      .sort((a, b) => b.updatedAt - a.updatedAt)
  }, [chats])

  // Combine platform pre-generated articles with user's personal deep dive history
  const allDives = useMemo(() => {
    const map = new Map<string, {
      paperId: string
      paperTitle: string
      updatedAt: number
      category?: string
      readingTime: number
      isPersonal: boolean
    }>()

    // 1. Populate all platform pre-generated articles
    platformDives.forEach(pd => {
      map.set(pd.paper_id, {
        paperId: pd.paper_id,
        paperTitle: pd.title,
        updatedAt: (pd.generated_at || 0) * 1000,
        category: pd.category,
        readingTime: pd.reading_time_min || 7,
        isPersonal: false,
      })
    })

    // 2. Overlay user's personal deep dives (personal timestamp and state takes precedence)
    deepDives.forEach(ud => {
      const existing = map.get(ud.paperId)
      map.set(ud.paperId, {
        paperId: ud.paperId,
        paperTitle: ud.paperTitle || existing?.paperTitle || ud.paperId,
        updatedAt: ud.updatedAt || existing?.updatedAt || Date.now(),
        category: existing?.category,
        readingTime: existing?.readingTime || 7,
        isPersonal: true,
      })
    })

    return Array.from(map.values())
  }, [platformDives, deepDives])

  // Process deep dives: derive domains, filter, and sort
  const sortedDives = useMemo(() => {
    return [...allDives].sort((a, b) => {
      if (sortBy === 'title') {
        return (a.paperTitle || '').localeCompare(b.paperTitle || '')
      }
      return b.updatedAt - a.updatedAt
    })
  }, [allDives, sortBy])

  // Infer primary domain category using Saraswati taxonomy
  const inferDomain = (title: string, category?: string): string => {
    return classifyPaperDomain(title, category)
  }

  // Domain categories with counts
  const domainCounts = useMemo(() => {
    const counts: { [key: string]: number } = { 'All': sortedDives.length }
    sortedDives.forEach(dive => {
      const d = inferDomain(dive.paperTitle, dive.category)
      counts[d] = (counts[d] || 0) + 1
    })
    return counts
  }, [sortedDives])

  // Filtered list of deep dives
  const filteredDives = useMemo(() => {
    return sortedDives.filter(dive => {
      const matchesSearch = !searchQuery.trim() || 
        (dive.paperTitle || '').toLowerCase().includes(searchQuery.toLowerCase().trim()) ||
        (dive.paperId || '').toLowerCase().includes(searchQuery.toLowerCase().trim())
      
      const domain = inferDomain(dive.paperTitle, dive.category)
      const matchesDomain = selectedDomain === 'All' || domain === selectedDomain

      return matchesSearch && matchesDomain
    })
  }, [sortedDives, searchQuery, selectedDomain])

  const handleDeleteDive = async (paperId: string) => {
    await deleteDeepDiveRecord(paperId)
    setPlatformDives(prev => prev.filter(p => p.paper_id !== paperId))
  }

  // Filtered chats for the chats tab
  const filteredChats = useMemo(() => {
    if (!searchQuery.trim()) return paperChats
    const q = searchQuery.toLowerCase().trim()
    return paperChats.filter(c => 
      (c.paperTitle || '').toLowerCase().includes(q) ||
      (c.paperId || '').toLowerCase().includes(q)
    )
  }, [paperChats, searchQuery])

  if (!configured) {
    return (
      <div className="page-full">
        <div className="methods-header">
          <h1 className="methods-title">Profile</h1>
          <p className="methods-subtitle">
            Firebase is not configured. Add VITE_FIREBASE_* env vars to enable auth.
          </p>
        </div>
      </div>
    )
  }

  if (!user) {
    return (
      <div className="page-full" style={{ display: 'flex', justifyContent: 'center', alignItems: 'center', minHeight: '60vh' }}>
        <div className="methods-header" style={{ textAlign: 'center' }}>
          <h1 className="methods-title" style={{ fontSize: 32, marginBottom: 12 }}>Your <em>Profile</em></h1>
          <p className="methods-subtitle" style={{ fontSize: 16 }}>
            Sign in to view your research history and agent sessions.
          </p>
        </div>
      </div>
    )
  }

  return (
    <div className="page-full" style={{ paddingBottom: 60 }}>
      {/* ========================================================================= */}
      {/*  ACCOUNT HEADER                                                           */}
      {/* ========================================================================= */}
      <div className="methods-header" style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 24 }}>
        <div>
          <h1 className="methods-title" style={{ fontSize: 28 }}>Your <em>Profile</em></h1>
          <p className="methods-subtitle" style={{ margin: '4px 0 0' }}>
            Manage your saved literature analyses, deep dives, and agent logs
          </p>
        </div>
        
        <div style={{ display: 'flex', alignItems: 'center', gap: 16 }}>
          <div style={{ textAlign: 'right' }}>
            <div style={{ fontWeight: 700, fontSize: 14, color: 'var(--text-primary)' }}>
              {user.displayName || 'Researcher'}
            </div>
            <div style={{ fontSize: 12, color: 'var(--text-muted)' }}>
              {user.email}
            </div>
          </div>
          <button className="profile-logout-btn" onClick={logout}>
            Sign Out
          </button>
        </div>
      </div>

      {/* ========================================================================= */}
      {/*  TAB NAVIGATION (Deep Dives Library vs Chat Sessions)                     */}
      {/* ========================================================================= */}
      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', borderBottom: '1px solid var(--border)', marginBottom: 20 }}>
        <div style={{ display: 'flex', gap: 24 }}>
          <button
            onClick={() => { setActiveTab('library'); setSearchQuery('') }}
            style={{
              background: 'none',
              border: 'none',
              padding: '10px 0 12px',
              fontSize: 15,
              fontWeight: activeTab === 'library' ? 700 : 500,
              color: activeTab === 'library' ? 'var(--text-primary)' : 'var(--text-muted)',
              cursor: 'pointer',
              borderBottom: activeTab === 'library' ? '2px solid var(--accent-primary)' : '2px solid transparent',
              display: 'flex',
              alignItems: 'center',
              gap: 8,
              transition: 'all 0.15s',
            }}
          >
            <span>Deep Research Library</span>
            <span style={{ fontSize: 11, background: 'var(--bg-tag)', padding: '2px 7px', borderRadius: 10, fontWeight: 600, color: 'var(--text-secondary)' }}>
              {sortedDives.length}
            </span>
          </button>

          <button
            onClick={() => { setActiveTab('chats'); setSearchQuery('') }}
            style={{
              background: 'none',
              border: 'none',
              padding: '10px 0 12px',
              fontSize: 15,
              fontWeight: activeTab === 'chats' ? 700 : 500,
              color: activeTab === 'chats' ? 'var(--text-primary)' : 'var(--text-muted)',
              cursor: 'pointer',
              borderBottom: activeTab === 'chats' ? '2px solid var(--accent-primary)' : '2px solid transparent',
              display: 'flex',
              alignItems: 'center',
              gap: 8,
              transition: 'all 0.15s',
            }}
          >
            <span>Agent Chat Sessions</span>
            <span style={{ fontSize: 11, background: 'var(--bg-tag)', padding: '2px 7px', borderRadius: 10, fontWeight: 600, color: 'var(--text-secondary)' }}>
              {paperChats.length}
            </span>
          </button>
        </div>

        {/* View Switcher (Only on Library Tab) */}
        {activeTab === 'library' && (
          <div style={{ display: 'flex', alignItems: 'center', gap: 4, background: 'var(--bg-secondary)', border: '1px solid var(--border)', padding: 3, borderRadius: 6 }}>
            <button
              onClick={() => setViewMode('grid')}
              style={{
                background: viewMode === 'grid' ? 'var(--bg-hover)' : 'transparent',
                border: 'none',
                borderRadius: 4,
                padding: '4px 8px',
                cursor: 'pointer',
                color: viewMode === 'grid' ? 'var(--text-primary)' : 'var(--text-muted)',
                display: 'flex',
                alignItems: 'center',
                gap: 4,
                fontSize: 12,
                fontWeight: viewMode === 'grid' ? 600 : 400,
              }}
              title="Bento Card Grid"
            >
              <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
                <rect x="3" y="3" width="7" height="7" />
                <rect x="14" y="3" width="7" height="7" />
                <rect x="14" y="14" width="7" height="7" />
                <rect x="3" y="14" width="7" height="7" />
              </svg>
              Grid
            </button>
            <button
              onClick={() => setViewMode('table')}
              style={{
                background: viewMode === 'table' ? 'var(--bg-hover)' : 'transparent',
                border: 'none',
                borderRadius: 4,
                padding: '4px 8px',
                cursor: 'pointer',
                color: viewMode === 'table' ? 'var(--text-primary)' : 'var(--text-muted)',
                display: 'flex',
                alignItems: 'center',
                gap: 4,
                fontSize: 12,
                fontWeight: viewMode === 'table' ? 600 : 400,
              }}
              title="Compact Table"
            >
              <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
                <line x1="8" y1="6" x2="21" y2="6" />
                <line x1="8" y1="12" x2="21" y2="12" />
                <line x1="8" y1="18" x2="21" y2="18" />
                <line x1="3" y1="6" x2="3.01" y2="6" />
                <line x1="3" y1="12" x2="3.01" y2="12" />
                <line x1="3" y1="18" x2="3.01" y2="18" />
              </svg>
              Table
            </button>
          </div>
        )}
      </div>

      {/* ========================================================================= */}
      {/*  SEARCH & FILTER TOOLBAR                                                  */}
      {/* ========================================================================= */}
      <div style={{ display: 'flex', flexDirection: 'column', gap: 14, marginBottom: 24 }}>
        <div style={{ display: 'flex', gap: 12, alignItems: 'center' }}>
          {/* Instant Search Bar */}
          <div
            style={{
              flex: 1,
              display: 'flex',
              alignItems: 'center',
              background: 'var(--bg-input)',
              border: '1px solid var(--border)',
              borderRadius: 6,
              padding: '6px 12px',
              gap: 8,
            }}
          >
            <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" style={{ color: 'var(--text-muted)' }}>
              <circle cx="11" cy="11" r="8" />
              <line x1="21" y1="21" x2="16.65" y2="16.65" />
            </svg>
            <input
              type="text"
              placeholder={activeTab === 'library' ? `Search ${sortedDives.length} saved deep research papers by title, arXiv ID...` : 'Search past chat sessions...'}
              value={searchQuery}
              onChange={e => setSearchQuery(e.target.value)}
              style={{
                background: 'none',
                border: 'none',
                outline: 'none',
                fontSize: 13,
                color: 'var(--text-primary)',
                width: '100%',
              }}
            />
            {searchQuery && (
              <button
                onClick={() => setSearchQuery('')}
                style={{ background: 'none', border: 'none', color: 'var(--text-muted)', cursor: 'pointer', fontSize: 13, padding: 0 }}
              >
                &times;
              </button>
            )}
          </div>

          {/* Sort Dropdown */}
          {activeTab === 'library' && (
            <select
              value={sortBy}
              onChange={e => setSortBy(e.target.value as any)}
              style={{
                background: 'var(--bg-secondary)',
                border: '1px solid var(--border)',
                color: 'var(--text-secondary)',
                borderRadius: 6,
                padding: '6px 12px',
                fontSize: 13,
                outline: 'none',
                cursor: 'pointer',
              }}
            >
              <option value="recent">Sort: Most Recent</option>
              <option value="title">Sort: Title (A-Z)</option>
            </select>
          )}
        </div>

        {/* Domain Category Filter Chips (Only for Library Tab) */}
        {activeTab === 'library' && (
          <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', alignItems: 'center' }}>
            {Object.entries(domainCounts).map(([domain, count]) => {
              const isSelected = selectedDomain === domain
              return (
                <button
                  key={domain}
                  onClick={() => setSelectedDomain(domain)}
                  style={{
                    display: 'flex',
                    alignItems: 'center',
                    gap: 6,
                    padding: '4px 10px',
                    borderRadius: 20,
                    fontSize: 12,
                    fontWeight: isSelected ? 600 : 500,
                    cursor: 'pointer',
                    transition: 'all 0.12s',
                    background: isSelected ? 'var(--text-primary)' : 'var(--bg-secondary)',
                    color: isSelected ? 'var(--bg-primary)' : 'var(--text-secondary)',
                    border: isSelected ? '1px solid var(--text-primary)' : '1px solid var(--border)',
                  }}
                >
                  <span>{domain}</span>
                  <span style={{ opacity: isSelected ? 0.8 : 0.6, fontSize: 11 }}>({count})</span>
                </button>
              )
            })}
          </div>
        )}
      </div>

      {/* ========================================================================= */}
      {/*  CONTENT: LIBRARY TAB                                                     */}
      {/* ========================================================================= */}
      {(loading || loadingPlatform) ? (
        <div style={{ display: 'flex', justifyContent: 'center', padding: '60px 0' }}>
          <div className="loading-spinner" />
        </div>
      ) : activeTab === 'library' ? (
        filteredDives.length === 0 ? (
          <div style={{ border: '1px dashed var(--border)', borderRadius: 8, padding: '48px 20px', textAlign: 'center', color: 'var(--text-muted)' }}>
            <p style={{ margin: 0, fontSize: 15, fontWeight: 600, color: 'var(--text-primary)' }}>
              {searchQuery ? `No saved articles matching "${searchQuery}"` : 'No deep research articles found in this category.'}
            </p>
            <p style={{ margin: '6px 0 0', fontSize: 13 }}>
              Search arXiv in the Deep Dives tab and click "Generate Deep Dive" to create one.
            </p>
          </div>
        ) : viewMode === 'grid' ? (
          /* Bento Card Grid View */
          <div
            style={{
              display: 'grid',
              gridTemplateColumns: 'repeat(auto-fill, minmax(350px, 1fr))',
              gap: 16,
            }}
          >
            {filteredDives.map(dive => {
              const domain = inferDomain(dive.paperTitle, dive.category)
              return (
                <div
                  key={dive.paperId}
                  style={{
                    display: 'flex',
                    flexDirection: 'column',
                    justifyContent: 'space-between',
                    padding: 16,
                    border: '1px solid var(--border)',
                    borderRadius: 8,
                    background: 'var(--bg-secondary)',
                    transition: 'all 0.15s ease',
                    position: 'relative',
                  }}
                  className="research-available-card"
                >
                  <div>
                    {/* Card Top Metadata Pill Row */}
                    <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 10, fontSize: 11 }}>
                      <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                        <span style={{ padding: '2px 7px', borderRadius: 4, background: 'var(--bg-tag)', color: 'var(--accent-primary)', fontWeight: 600 }}>
                          {domain}
                        </span>
                        <span style={{ color: 'var(--text-muted)' }}>· ~{dive.readingTime || 7} min read</span>
                      </div>
                      <span style={{ color: 'var(--text-muted)' }}>
                        {new Date(dive.updatedAt).toLocaleDateString()}
                      </span>
                    </div>

                    {/* Paper Title */}
                    <h3
                      onClick={() => onOpenDeepDive({ id: dive.paperId, title: dive.paperTitle })}
                      style={{
                        fontSize: 15,
                        fontWeight: 600,
                        color: 'var(--text-primary)',
                        margin: '0 0 6px',
                        lineHeight: 1.4,
                        cursor: 'pointer',
                      }}
                      title={dive.paperTitle}
                    >
                      {dive.paperTitle}
                    </h3>

                    {/* arXiv ID */}
                    <div style={{ fontSize: 12, color: 'var(--text-muted)', marginBottom: 14 }}>
                      arXiv: {dive.paperId}
                    </div>
                  </div>

                  {/* Card Bottom Actions */}
                  <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', borderTop: '1px solid var(--border-light)', paddingTop: 12 }}>
                    <div style={{ display: 'flex', gap: 8 }}>
                      <button
                        onClick={() => onOpenDeepDive({ id: dive.paperId, title: dive.paperTitle })}
                        style={{
                          background: 'var(--bg-primary)',
                          border: '1px solid var(--border)',
                          borderRadius: 6,
                          padding: '5px 10px',
                          fontSize: 12,
                          fontWeight: 600,
                          color: 'var(--text-primary)',
                          cursor: 'pointer',
                        }}
                      >
                        Read Article
                      </button>

                      <button
                        onClick={() => onOpenChat({ id: dive.paperId, title: dive.paperTitle })}
                        style={{
                          background: 'none',
                          border: '1px solid var(--border-light)',
                          borderRadius: 6,
                          padding: '5px 10px',
                          fontSize: 12,
                          fontWeight: 500,
                          color: 'var(--text-secondary)',
                          cursor: 'pointer',
                        }}
                      >
                        Chat
                      </button>
                    </div>

                    {/* Delete Record */}
                    <button
                      onClick={(e) => {
                        e.stopPropagation()
                        if (window.confirm(`Remove "${dive.paperTitle}" from deep research library?`)) {
                          handleDeleteDive(dive.paperId)
                        }
                      }}
                      style={{
                        background: 'none',
                        border: 'none',
                        color: 'var(--text-muted)',
                        cursor: 'pointer',
                        padding: '4px',
                        opacity: 0.6,
                      }}
                      title="Remove from library"
                    >
                      <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
                        <path d="M3 6h18M19 6v14a2 2 0 01-2 2H7a2 2 0 01-2-2V6m3 0V4a2 2 0 012-2h4a2 2 0 012 2v2" />
                      </svg>
                    </button>
                  </div>
                </div>
              )
            })}
          </div>
        ) : (
          /* Compact Table View */
          <div style={{ border: '1px solid var(--border)', borderRadius: 8, overflow: 'hidden', background: 'var(--bg-secondary)' }}>
            <table style={{ width: '100%', borderCollapse: 'collapse', textAlign: 'left', fontSize: 13 }}>
              <thead>
                <tr style={{ borderBottom: '1px solid var(--border)', background: 'var(--bg-primary)', color: 'var(--text-muted)', fontSize: 11, textTransform: 'uppercase', letterSpacing: '0.05em' }}>
                  <th style={{ padding: '10px 16px' }}>Paper Title</th>
                  <th style={{ padding: '10px 16px', width: 110 }}>Domain</th>
                  <th style={{ padding: '10px 16px', width: 130 }}>arXiv ID</th>
                  <th style={{ padding: '10px 16px', width: 110 }}>Date</th>
                  <th style={{ padding: '10px 16px', width: 150, textAlign: 'right' }}>Actions</th>
                </tr>
              </thead>
              <tbody>
                {filteredDives.map((dive, idx) => {
                  const domain = inferDomain(dive.paperTitle, dive.category)
                  return (
                    <tr
                      key={dive.paperId}
                      style={{
                        borderBottom: idx < filteredDives.length - 1 ? '1px solid var(--border-light)' : 'none',
                        transition: 'background 0.1s',
                      }}
                      className="table-row-hover"
                    >
                      <td style={{ padding: '12px 16px' }}>
                        <div
                          onClick={() => onOpenDeepDive({ id: dive.paperId, title: dive.paperTitle })}
                          style={{ fontWeight: 600, color: 'var(--text-primary)', cursor: 'pointer', lineHeight: 1.4 }}
                          title={dive.paperTitle}
                        >
                          {dive.paperTitle}
                        </div>
                      </td>
                      <td style={{ padding: '12px 16px' }}>
                        <span style={{ fontSize: 11, padding: '2px 6px', borderRadius: 4, background: 'var(--bg-tag)', color: 'var(--accent-primary)', fontWeight: 600 }}>
                          {domain}
                        </span>
                      </td>
                      <td style={{ padding: '12px 16px', color: 'var(--text-muted)', fontFamily: 'var(--font-mono)', fontSize: 12 }}>
                        {dive.paperId}
                      </td>
                      <td style={{ padding: '12px 16px', color: 'var(--text-muted)', fontSize: 12 }}>
                        {new Date(dive.updatedAt).toLocaleDateString()}
                      </td>
                      <td style={{ padding: '12px 16px', textAlign: 'right' }}>
                        <div style={{ display: 'flex', gap: 8, justifyContent: 'flex-end', alignItems: 'center' }}>
                          <button
                            onClick={() => onOpenDeepDive({ id: dive.paperId, title: dive.paperTitle })}
                            style={{ background: 'none', border: 'none', color: 'var(--accent-primary)', fontSize: 12, fontWeight: 600, cursor: 'pointer', padding: 0 }}
                          >
                            Read
                          </button>
                          <span style={{ color: 'var(--border)' }}>·</span>
                          <button
                            onClick={() => onOpenChat({ id: dive.paperId, title: dive.paperTitle })}
                            style={{ background: 'none', border: 'none', color: 'var(--text-secondary)', fontSize: 12, cursor: 'pointer', padding: 0 }}
                          >
                            Chat
                          </button>
                          <span style={{ color: 'var(--border)' }}>·</span>
                          <button
                            onClick={() => {
                              if (window.confirm(`Remove "${dive.paperTitle}" from deep research library?`)) {
                                handleDeleteDive(dive.paperId)
                              }
                            }}
                            style={{ background: 'none', border: 'none', color: 'var(--text-muted)', fontSize: 12, cursor: 'pointer', padding: 0 }}
                            title="Delete"
                          >
                            &times;
                          </button>
                        </div>
                      </td>
                    </tr>
                  )
                })}
              </tbody>
            </table>
          </div>
        )
      ) : (
        /* ========================================================================= */
        /*  CONTENT: CHATS TAB                                                       */
        /* ========================================================================= */
        filteredChats.length === 0 ? (
          <div style={{ border: '1px dashed var(--border)', borderRadius: 8, padding: '48px 20px', textAlign: 'center', color: 'var(--text-muted)' }}>
            <p style={{ margin: 0, fontSize: 15, fontWeight: 600, color: 'var(--text-primary)' }}>
              {searchQuery ? `No conversations matching "${searchQuery}"` : 'No conversation history found.'}
            </p>
            <p style={{ margin: '6px 0 0', fontSize: 13 }}>
              Open any paper and click "Chat with Paper" to start an interactive session.
            </p>
          </div>
        ) : (
          <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
            {filteredChats.map(chat => (
              <div
                key={chat.paperId}
                style={{
                  display: 'flex',
                  justifyContent: 'space-between',
                  alignItems: 'center',
                  padding: '14px 16px',
                  border: '1px solid var(--border)',
                  borderRadius: 8,
                  background: 'var(--bg-secondary)',
                  transition: 'all 0.12s',
                }}
                className="research-available-card"
              >
                <div
                  onClick={() => onOpenChat({ id: chat.paperId, title: chat.paperTitle })}
                  style={{ cursor: 'pointer', flex: 1, paddingRight: 16 }}
                >
                  <div style={{ fontWeight: 600, fontSize: 14, color: 'var(--text-primary)', marginBottom: 4 }}>
                    {chat.paperId === 'global' ? 'General Research Chat' : chat.paperTitle}
                  </div>
                  <div style={{ display: 'flex', gap: 12, fontSize: 12, color: 'var(--text-muted)' }}>
                    <span>{chat.paperId === 'global' ? 'General Inquiry' : `arXiv: ${chat.paperId}`}</span>
                    <span>·</span>
                    <span>{chat.messages?.length || 0} messages</span>
                    <span>·</span>
                    <span>{new Date(chat.updatedAt).toLocaleDateString()}</span>
                  </div>
                </div>

                <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
                  <button
                    onClick={() => onOpenChat({ id: chat.paperId, title: chat.paperTitle })}
                    style={{
                      background: 'var(--bg-primary)',
                      border: '1px solid var(--border)',
                      borderRadius: 6,
                      padding: '6px 12px',
                      fontSize: 12,
                      fontWeight: 600,
                      color: 'var(--text-primary)',
                      cursor: 'pointer',
                    }}
                  >
                    Resume Chat
                  </button>

                  <button
                    onClick={() => {
                      if (window.confirm(`Delete conversation "${chat.paperTitle}"?`)) {
                        deleteChatSession(chat.paperId)
                      }
                    }}
                    style={{
                      background: 'none',
                      border: 'none',
                      color: 'var(--text-muted)',
                      cursor: 'pointer',
                      padding: '4px',
                      opacity: 0.6,
                    }}
                    title="Delete session"
                  >
                    <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
                      <path d="M3 6h18M19 6v14a2 2 0 01-2 2H7a2 2 0 01-2-2V6m3 0V4a2 2 0 012-2h4a2 2 0 012 2v2" />
                    </svg>
                  </button>
                </div>
              </div>
            ))}
          </div>
        )
      )}
    </div>
  )
}