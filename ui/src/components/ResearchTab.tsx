/**
 * ResearchTab — Deep Dive generator and available blogs library.
 */
import { useState, useEffect, useCallback, useRef } from 'react'
import { DeepDive, type DeepDiveData } from './DeepDive'
import { API_BASE_URL } from '../config'
import type { Paper } from '../App'
import { useAuth } from './auth/AuthContext'
import { classifyPaperDomain } from '../lib/research'

interface ResearchTabProps {
  initialPaper?: Paper | null
  onPaperClick: (paper: Paper) => void
  onNavigateToProfile?: () => void
}

export function ResearchTab({ initialPaper, onPaperClick, onNavigateToProfile }: ResearchTabProps) {
  const { trackPaperView, saveDeepDiveRecord } = useAuth()
  const [searchQuery, setSearchQuery] = useState('')
  const [searchResults, setSearchResults] = useState<Paper[]>([])
  const [isSearching, setIsSearching] = useState(false)
  const [deepDiveData, setDeepDiveData] = useState<DeepDiveData | null>(null)
  const [isGenerating, setIsGenerating] = useState(false)
  const [generatingPaper, setGeneratingPaper] = useState<Paper | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [availableDives, setAvailableDives] = useState<{ paper_id: string; title: string; generated_at: number; status: string; category?: string; reading_time_min?: number }[]>([])
  const debounceRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const generatedPaperIdRef = useRef<string | null>(null)
  const pollingIntervalRef = useRef<ReturnType<typeof setInterval> | null>(null)
  const eventSourceRef = useRef<EventSource | null>(null)
  const retryCountRef = useRef(0)
  const [streamStatus, setStreamStatus] = useState<string>('')
  const [streamMetadata, setStreamMetadata] = useState<any>(null)
  const shelfRef = useRef<HTMLDivElement>(null)

  const scrollShelf = (direction: 'left' | 'right') => {
    if (shelfRef.current) {
      const offset = direction === 'left' ? -380 : 380
      shelfRef.current.scrollBy({ left: offset, behavior: 'smooth' })
    }
  }

  // Fetch available deep dives
  const fetchAvailable = useCallback(async () => {
    try {
      const resp = await fetch(`${API_BASE_URL}/api/deep-dive/available`)
      if (resp.ok) {
        const data = await resp.json()
        setAvailableDives(data)
      }
    } catch (e) {
      console.error('Failed to fetch available deep dives:', e)
    }
  }, [])

  useEffect(() => {
    fetchAvailable()
  }, [fetchAvailable, deepDiveData])

  // Cleanup polling interval and event source on unmount
  useEffect(() => {
    return () => {
      if (pollingIntervalRef.current) {
        clearInterval(pollingIntervalRef.current)
      }
      if (eventSourceRef.current) {
        eventSourceRef.current.close()
      }
    }
  }, [])

  // Live search with debounce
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
    if (debounceRef.current) clearTimeout(debounceRef.current)
    if (searchQuery.trim().length >= 2) {
      debounceRef.current = setTimeout(() => doSearch(searchQuery), 350)
    } else {
      setSearchResults([])
    }
    return () => { if (debounceRef.current) clearTimeout(debounceRef.current) }
  }, [searchQuery, doSearch])

  // Start streaming connection
  const startStreaming = useCallback((paper: Paper, isRetry: boolean = false) => {
    if (!isRetry) {
      retryCountRef.current = 0
      trackPaperView(paper.id, paper.title)
      saveDeepDiveRecord(paper.id, paper.title)
    }

    if (pollingIntervalRef.current) clearInterval(pollingIntervalRef.current)
    if (eventSourceRef.current) {
      eventSourceRef.current.close()
    }

    setGeneratingPaper(paper)
    setIsGenerating(true)
    setError(null)
    setDeepDiveData(null)
    setStreamStatus('downloading_pdf')
    setStreamMetadata(null)

    const url = `${API_BASE_URL}/api/deep-dive/stream?paper_id=${encodeURIComponent(paper.id)}`
    console.log(`Connecting to SSE stream at ${url} (retry count: ${retryCountRef.current})`)
    const eventSource = new EventSource(url)
    eventSourceRef.current = eventSource

    let receivedResult = false

    eventSource.onmessage = (event) => {
      try {
        const payload = JSON.parse(event.data)
        if (payload.type === 'progress') {
          setStreamStatus(payload.status)
          if (payload.metadata) {
            // Keep existing metadata values if the new payload doesn't overwrite them
            setStreamMetadata((prev: any) => ({ ...prev, ...payload.metadata }))
          }
        } else if (payload.type === 'result') {
          receivedResult = true
          setDeepDiveData(payload.data)
          setIsGenerating(false)
          setStreamStatus('')
          setStreamMetadata(null)
          eventSource.close()
          fetchAvailable() // Refresh library
        } else if (payload.type === 'error') {
          // The server already tried every provider; retrying here would only queue another run
          receivedResult = true
          eventSource.close()
          fail(payload.message || 'Deep dive generation failed. Please try again.')
        }
      } catch (err) {
        console.error('Failed to parse SSE data:', err)
      }
    }

    eventSource.onerror = () => {
      eventSource.close()
      if (receivedResult) return
      // A dropped connection doesn't stop the server-side job; reconnecting reattaches to it
      if (retryCountRef.current < 2) {
        retryCountRef.current++
        setStreamStatus(`retrying_${retryCountRef.current}`)
        setTimeout(() => {
          startStreaming(paper, true)
        }, 1500)
      } else {
        recoverOrFail()
      }
    }

    function fail(errMsg: string) {
      setError(errMsg)
      setIsGenerating(false)
      setStreamStatus('')
    }

    // The job may have finished while we were disconnected
    async function recoverOrFail() {
      try {
        const resp = await fetch(`${API_BASE_URL}/api/deep-dive/${encodeURIComponent(paper.id)}`)
        if (resp.ok) {
          const data = await resp.json()
          if (data?.status === 'complete' && data.chapters?.length > 0) {
            setDeepDiveData(data)
            setIsGenerating(false)
            setStreamStatus('')
            fetchAvailable()
            return
          }
        }
      } catch {
        /* fall through to the error below */
      }
      fail('Lost connection to the server while generating. The deep dive may still finish, so try again in a minute.')
    }
  }, [fetchAvailable, trackPaperView, saveDeepDiveRecord])

  // Generate deep dive (checks global S3/disk cache first)
  const generateDeepDive = useCallback(async (paper: Paper, force: boolean = false) => {
    if (!force) {
      setIsGenerating(true)
      setGeneratingPaper(paper)
      setError(null)
      setStreamStatus('downloading_pdf')
      try {
        const resp = await fetch(`${API_BASE_URL}/api/deep-dive/${encodeURIComponent(paper.id)}`)
        if (resp.ok) {
          const data = await resp.json()
          if (data && data.status === 'complete' && data.chapters && data.chapters.length > 0) {
            console.log(`Pre-generated deep dive found in cache for ${paper.id}. Loading instantly!`)
            setDeepDiveData(data)
            setIsGenerating(false)
            setStreamStatus('')
            trackPaperView(paper.id, paper.title)
            saveDeepDiveRecord(paper.id, paper.title)
            return
          }
        }
      } catch (err) {
        console.warn('Pre-cache lookup failed, falling back to stream generation:', err)
      }
    }

    startStreaming(paper)
  }, [startStreaming, trackPaperView, saveDeepDiveRecord])

  const regenerateDeepDive = async () => {
    if (!deepDiveData) return
    const paper = {
      id: deepDiveData.paper_id,
      title: deepDiveData.title,
      abstract: deepDiveData.abstract || '',
      authors: deepDiveData.authors || [],
      date: deepDiveData.date || '',
      tags: deepDiveData.tags || [],
    }

    if (pollingIntervalRef.current) clearInterval(pollingIntervalRef.current)
    if (eventSourceRef.current) eventSourceRef.current.close()
    
    setGeneratingPaper(paper as Paper)
    setIsGenerating(true)
    setError(null)
    setDeepDiveData(null)
    setStreamStatus('downloading_pdf')
    setStreamMetadata(null)

    try {
      // Trigger cache clearing via POST
      const resp = await fetch(`${API_BASE_URL}/api/deep-dive/generate`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          paper_id: paper.id,
          title: paper.title,
          abstract: paper.abstract,
          authors: paper.authors,
          date: paper.date,
          tags: paper.tags,
          force: true,
        }),
      })
      if (!resp.ok) throw new Error(`Server error ${resp.status}`)
      
      // Connect to the stream to follow progress
      startStreaming(paper as Paper)
    } catch (e: any) {
      setError(e.message || 'Failed to regenerate deep dive')
      setIsGenerating(false)
      setStreamStatus('')
    }
  }

  // Auto-generate if initialPaper was provided and is new
  useEffect(() => {
    if (initialPaper) {
      if (initialPaper.id !== generatedPaperIdRef.current) {
        generatedPaperIdRef.current = initialPaper.id
        generateDeepDive(initialPaper)
      }
    } else {
      generatedPaperIdRef.current = null
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [initialPaper])

  // Sync browser URL hash and history state when a deep dive is shown
  useEffect(() => {
    if (deepDiveData && deepDiveData.chapters && deepDiveData.chapters.length > 0) {
      const pid = deepDiveData.paper_id || (initialPaper ? initialPaper.id : '')
      if (pid) {
        const targetHash = `#deep-dive/${encodeURIComponent(pid)}`
        if (window.location.hash !== targetHash) {
          window.history.pushState({ tab: 'research', deepDiveId: pid, deepDiveData }, '', targetHash)
        }
      }
    }
  }, [deepDiveData, initialPaper])

  // Handle browser back button / 2-finger trackpad swipe-back inside deep dive view
  useEffect(() => {
    const handlePop = () => {
      const rawHash = window.location.hash.replace(/^#\/?/, '')
      if (!rawHash.startsWith('deep-dive/')) {
        setDeepDiveData(null)
        setGeneratingPaper(null)
      }
    }
    window.addEventListener('popstate', handlePop)
    return () => window.removeEventListener('popstate', handlePop)
  }, [])

  // Filter completed deep dives
  const completedDives = availableDives.filter(d => d.status === 'complete')

  // If we have a deep dive article, show it full-screen
  if (deepDiveData && deepDiveData.chapters && deepDiveData.chapters.length > 0) {
    return (
      <DeepDive
        data={deepDiveData}
        onBack={() => {
          setDeepDiveData(null)
          setGeneratingPaper(null)
          if (window.location.hash.includes('deep-dive')) {
            window.history.back()
          }
        }}
        onRegenerate={regenerateDeepDive}
      />
    )
  }

  return (
    <>
      <div className="page-content" style={{ paddingTop: 24 }}>
        {/* Header */}
        <div style={{ textAlign: 'center', marginBottom: 28 }}>
          <h1 style={{ fontSize: 28, fontWeight: 800, letterSpacing: '-0.5px' }}>
            Deep <em>Dives</em>
          </h1>
          <p style={{ color: 'var(--text-muted)', fontSize: 14, marginTop: 4 }}>
            Search for any paper and generate an in-depth article, or read pre-generated ones
          </p>
        </div>

        {/* Search bar — Premium Redesign */}
        <div className="research-search-wrap">
          <div className="premium-search-bar">
            <div className="premium-search-icon">
              <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5">
                <circle cx="11" cy="11" r="8" />
                <line x1="21" y1="21" x2="16.65" y2="16.65" />
              </svg>
            </div>
            <input
              type="text"
              className="premium-search-input"
              placeholder="Search papers on arXiv... e.g. 'vision transformer', 'federated learning'"
              value={searchQuery}
              onChange={e => setSearchQuery(e.target.value)}
              autoFocus
            />
            {searchQuery && (
              <button
                className="premium-search-clear"
                onClick={() => setSearchQuery('')}
                title="Clear search"
                style={{ marginRight: isSearching ? 8 : 0 }}
              >
                &times;
              </button>
            )}
            {isSearching && <div className="loading-spinner" style={{ width: 16, height: 16 }} />}
          </div>
        </div>

        {/* Keyframe styles */}
        <style dangerouslySetInnerHTML={{ __html: `
          @keyframes spin {
            from { transform: rotate(0deg); }
            to { transform: rotate(360deg); }
          }
          .animate-spin {
            animation: spin 1s linear infinite;
          }
          @keyframes pulse {
            0%, 100% { opacity: 1; }
            50% { opacity: .5; }
          }
          .animate-pulse {
            animation: pulse 2s cubic-bezier(0.4, 0, 0.6, 1) infinite;
          }
        ` }} />

        {/* Generating state */}
        {isGenerating && (
          <div style={{
            maxWidth: 680,
            margin: '40px auto',
            padding: 0,
            background: 'var(--bg)',
            border: '1px solid var(--border)',
            borderRadius: 12,
            boxShadow: '0 8px 30px rgba(0, 0, 0, 0.04)',
            overflow: 'hidden',
          }}>
            {/* Header info */}
            <div style={{ padding: '24px 24px 16px', borderBottom: '1px solid var(--border-light)' }}>
              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 8 }}>
                <h3 style={{ margin: 0, fontSize: 16, fontWeight: 700, display: 'flex', alignItems: 'center', gap: 10 }}>
                  <svg className="animate-spin" style={{ width: 18, height: 18, color: 'var(--accent-primary)' }} viewBox="0 0 24 24" fill="none">
                    <circle style={{ opacity: 0.25 }} cx="12" cy="12" r="10" stroke="currentColor" strokeWidth="4" />
                    <path style={{ opacity: 0.75 }} fill="currentColor" d="M4 12a8 8 0 018-8V0C5.373 0 0 5.373 0 12h4zm2 5.291A7.962 7.962 0 014 12H0c0 3.042 1.135 5.824 3 7.938l3-2.647z" />
                  </svg>
                  Generating Deep Dive
                </h3>
                {streamStatus.startsWith('retrying_') && (
                  <span style={{
                    fontSize: 11,
                    fontWeight: 600,
                    padding: '3px 8px',
                    borderRadius: 4,
                    background: '#fff4e5',
                    color: '#b26a00',
                    border: '1px solid #ffe7cc',
                  }} className="animate-pulse">
                    Retrying (Attempt {streamStatus.split('_')[1]}/2)
                  </span>
                )}
              </div>
              <p style={{ color: 'var(--text-secondary)', margin: 0, fontSize: 13, fontWeight: 500, lineHeight: 1.4 }}>
                {generatingPaper?.title}
              </p>
            </div>

            {/* Warning Retry banner */}
            {streamStatus.startsWith('retrying_') && (
              <div style={{
                background: '#fffbf5',
                borderBottom: '1px solid #ffe7cc',
                padding: '10px 24px',
                fontSize: 12,
                color: '#b26a00',
                display: 'flex',
                alignItems: 'center',
                gap: 8,
              }}>
                <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5">
                  <path d="M10.29 3.86L1.82 18a2 2 0 0 0 1.71 3h16.94a2 2 0 0 0 1.71-3L13.71 3.86a2 2 0 0 0-3.42 0z" />
                  <line x1="12" y1="9" x2="12" y2="13" />
                  <line x1="12" y1="17" x2="12.01" y2="17" />
                </svg>
                <span>Rate limit encountered. Automatically switching to alternative API key and retrying...</span>
              </div>
            )}

            {/* Steps timeline */}
            <div style={{ padding: 24, display: 'flex', flexDirection: 'column', gap: 20 }}>
              {[
                { key: 'download', label: 'Downloading Paper PDF', desc: 'Fetching PDF from arXiv and extracting raw text & figures' },
                { key: 'chunk', label: 'Analyzing Layout & Chunks', desc: 'Running layout chunking and generating paper digests' },
                { key: 'generate', label: 'Generating Deep Dive Content', desc: 'Executing primary and alternate LLM chains with high context' },
                { key: 'finalize', label: 'Finalizing Article', desc: 'Merging output blocks, explanations and preparing concept diagrams' }
              ].map((step) => {
                // Determine step status
                const getStepStatus = (stepName: 'download' | 'chunk' | 'generate' | 'finalize'): 'completed' | 'active' | 'pending' | 'error' => {
                  if (streamStatus === 'error') return 'error';
                  const order: ('download' | 'chunk' | 'generate' | 'finalize')[] = ['download', 'chunk', 'generate', 'finalize'];
                  const currentStepMap: Record<string, 'download' | 'chunk' | 'generate' | 'finalize'> = {
                    'downloading_pdf': 'download',
                    'chunking': 'chunk',
                    'generating': 'generate',
                    'retrying_1': 'generate',
                    'retrying_2': 'generate',
                    'complete': 'finalize'
                  };
                  const currentStep = currentStepMap[streamStatus] || 'download';
                  const stepIdx = order.indexOf(stepName);
                  const currentIdx = order.indexOf(currentStep);
                  if (stepIdx < currentIdx) return 'completed';
                  if (stepIdx === currentIdx) return 'active';
                  return 'pending';
                };

                const status = getStepStatus(step.key as any);
                const isStepActive = status === 'active';
                const isStepCompleted = status === 'completed';

                return (
                  <div key={step.key} style={{ display: 'flex', gap: 16, alignItems: 'flex-start' }}>
                    <div style={{ marginTop: 2 }}>
                      {status === 'completed' && (
                        <span style={{ display: 'inline-flex', alignItems: 'center', justifyContent: 'center', width: 24, height: 24, borderRadius: '50%', background: '#e6f4ea', color: '#137333' }}>
                          <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="3">
                            <polyline points="20 6 9 17 4 12" />
                          </svg>
                        </span>
                      )}
                      {status === 'active' && (
                        <span style={{ display: 'inline-flex', alignItems: 'center', justifyContent: 'center', width: 24, height: 24 }}>
                          <svg className="animate-spin" style={{ width: 20, height: 20, color: 'var(--accent-primary)' }} viewBox="0 0 24 24" fill="none">
                            <circle style={{ opacity: 0.25 }} cx="12" cy="12" r="10" stroke="currentColor" strokeWidth="4" />
                            <path style={{ opacity: 0.75 }} fill="currentColor" d="M4 12a8 8 0 018-8V0C5.373 0 0 5.373 0 12h4zm2 5.291A7.962 7.962 0 014 12H0c0 3.042 1.135 5.824 3 7.938l3-2.647z" />
                          </svg>
                        </span>
                      )}
                      {status === 'error' && (
                        <span style={{ display: 'inline-flex', alignItems: 'center', justifyContent: 'center', width: 24, height: 24, borderRadius: '50%', background: '#fce8e6', color: '#c5221f' }}>
                          <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="3">
                            <line x1="18" y1="6" x2="6" y2="18" />
                            <line x1="6" y1="6" x2="18" y2="18" />
                          </svg>
                        </span>
                      )}
                      {status === 'pending' && (
                        <span style={{ display: 'inline-flex', alignItems: 'center', justifyContent: 'center', width: 24, height: 24, borderRadius: '50%', border: '2px dashed var(--border)', color: 'var(--text-muted)' }} />
                      )}
                    </div>
                    <div>
                      <h4 style={{
                        margin: '0 0 4px',
                        fontSize: 14,
                        fontWeight: 600,
                        color: isStepActive ? 'var(--text-primary)' : isStepCompleted ? 'var(--text-secondary)' : 'var(--text-muted)'
                      }}>
                        {step.label}
                      </h4>
                      <p style={{
                        margin: 0,
                        fontSize: 12,
                        color: isStepActive ? 'var(--text-secondary)' : 'var(--text-muted)',
                        lineHeight: 1.4
                      }}>
                        {step.desc}
                      </p>
                      {step.key === 'download' && streamMetadata?.download_time_s !== undefined && (
                        <div style={{ marginTop: 6, fontSize: 11, color: '#137333', fontWeight: 600, display: 'flex', gap: 12 }}>
                          <span>✓ Downloaded in {streamMetadata.download_time_s}s</span>
                          <span>✓ Extracted {streamMetadata.figures_extracted} figures</span>
                        </div>
                      )}
                      {step.key === 'chunk' && streamMetadata?.chunk_time_s !== undefined && (
                        <div style={{ marginTop: 6, fontSize: 11, color: '#137333', fontWeight: 600, display: 'flex', gap: 12 }}>
                          <span>✓ Compressed context by {streamMetadata.digest_reduction_pct}% ({streamMetadata.chunk_time_s}s)</span>
                        </div>
                      )}
                      {step.key === 'generate' && streamMetadata?.generation_time_s !== undefined && (
                        <div style={{ marginTop: 6, fontSize: 11, color: '#137333', fontWeight: 600, display: 'flex', gap: 12 }}>
                          <span>✓ Completed in {streamMetadata.generation_time_s}s ({streamMetadata.model_used})</span>
                        </div>
                      )}
                    </div>
                  </div>
                );
              })}
            </div>
          </div>
        )}

        {/* Error */}
        {error && (
          <div style={{
            maxWidth: 680, margin: '20px auto', padding: '12px 16px',
            background: '#fef2f2', border: '1px solid #fecaca', borderRadius: 8,
            color: '#991b1b', fontSize: 14
          }}>
            <strong>Error:</strong> {error}
            <button onClick={() => setError(null)} style={{
              marginLeft: 12, cursor: 'pointer', background: 'none', border: 'none',
              color: '#991b1b', textDecoration: 'underline', fontFamily: 'inherit'
            }}>
              Dismiss
            </button>
          </div>
        )}

        {/* Search results */}
        {searchResults.length > 0 && !isGenerating && (
          <div style={{ maxWidth: 780, margin: '0 auto', padding: '0 20px' }}>
            <div style={{ fontSize: 13, color: 'var(--text-muted)', marginBottom: 16, fontWeight: 500 }}>
              {searchResults.length} results for "{searchQuery}"
            </div>
            {searchResults.map(paper => (
              <article
                key={paper.id}
                className="paper-card"
                onClick={() => onPaperClick(paper)}
                style={{ cursor: 'pointer' }}
              >
                <div className="paper-body">
                  <h3 className="paper-title">{paper.title}</h3>
                  <div className="paper-authors">
                    {paper.authors?.slice(0, 3).join(', ')}
                    {(paper.authors?.length || 0) > 3 && `, +${paper.authors!.length - 3}`}
                    {paper.date && <span style={{ opacity: 0.5 }}> · {paper.date}</span>}
                  </div>
                  {paper.abstract && (
                    <p className="paper-abstract">{paper.abstract.slice(0, 300)}...</p>
                  )}
                  <div className="paper-tags">
                    {paper.tags?.slice(0, 3).map((tag: string) => (
                      <span key={tag} className="paper-tag">
                        <span className="paper-tag-dot" />
                        {tag}
                      </span>
                    ))}
                  </div>
                </div>
              </article>
            ))}
          </div>
        )}

        {/* Available completed deep-dives (horizontal scroll shelf) */}
        {!isGenerating && searchQuery.trim().length < 2 && completedDives.length > 0 && (
          <div style={{ maxWidth: 1080, margin: '36px auto 0', padding: '0 20px' }}>
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'flex-end', marginBottom: 16 }}>
              <div>
                <h2 style={{ fontSize: 20, fontWeight: 700, margin: 0, letterSpacing: '-0.3px', color: 'var(--text-primary)' }}>
                  Latest Deep Dives (Blogs)
                </h2>
                <div style={{ fontSize: 13, color: 'var(--text-muted)', marginTop: 4 }}>
                  Curated deep dive analyses — showing {Math.min(completedDives.length, 8)} of {completedDives.length} articles
                </div>
              </div>

              <div style={{ display: 'flex', alignItems: 'center', gap: 12 }}>
                {onNavigateToProfile && (
                  <button
                    onClick={onNavigateToProfile}
                    style={{
                      background: 'transparent',
                      border: 'none',
                      color: 'var(--accent-primary)',
                      fontWeight: 600,
                      fontSize: 13,
                      cursor: 'pointer',
                      display: 'flex',
                      alignItems: 'center',
                      gap: 6,
                      padding: '6px 10px',
                      borderRadius: 6,
                      transition: 'background 0.15s',
                    }}
                    onMouseEnter={e => e.currentTarget.style.background = 'rgba(201, 85, 58, 0.08)'}
                    onMouseLeave={e => e.currentTarget.style.background = 'transparent'}
                  >
                    View All in Library &rarr;
                  </button>
                )}

                {/* Left/Right scroll controls */}
                <div style={{ display: 'flex', gap: 6 }}>
                  <button
                    onClick={() => scrollShelf('left')}
                    aria-label="Scroll left"
                    style={{
                      width: 32,
                      height: 32,
                      borderRadius: '50%',
                      border: '1px solid var(--border)',
                      background: 'var(--bg-secondary)',
                      color: 'var(--text-primary)',
                      display: 'flex',
                      alignItems: 'center',
                      justifyContent: 'center',
                      cursor: 'pointer',
                      fontSize: 14,
                      transition: 'all 0.15s',
                    }}
                    onMouseEnter={e => e.currentTarget.style.borderColor = 'var(--accent-primary)'}
                    onMouseLeave={e => e.currentTarget.style.borderColor = 'var(--border)'}
                  >
                    &#8592;
                  </button>
                  <button
                    onClick={() => scrollShelf('right')}
                    aria-label="Scroll right"
                    style={{
                      width: 32,
                      height: 32,
                      borderRadius: '50%',
                      border: '1px solid var(--border)',
                      background: 'var(--bg-secondary)',
                      color: 'var(--text-primary)',
                      display: 'flex',
                      alignItems: 'center',
                      justifyContent: 'center',
                      cursor: 'pointer',
                      fontSize: 14,
                      transition: 'all 0.15s',
                    }}
                    onMouseEnter={e => e.currentTarget.style.borderColor = 'var(--accent-primary)'}
                    onMouseLeave={e => e.currentTarget.style.borderColor = 'var(--border)'}
                  >
                    &#8594;
                  </button>
                </div>
              </div>
            </div>

            {/* Horizontal Scroll Shelf */}
            <div
              ref={shelfRef}
              style={{
                display: 'flex',
                gap: 16,
                overflowX: 'auto',
                scrollSnapType: 'x mandatory',
                paddingBottom: 16,
                paddingTop: 4,
                scrollbarWidth: 'thin',
                WebkitOverflowScrolling: 'touch',
              }}
            >
              {completedDives.slice(0, 8).map(dive => {
                const domain = classifyPaperDomain(dive.title, dive.category)
                const readTime = dive.reading_time_min || 7

                return (
                  <div
                    key={dive.paper_id}
                    className="research-available-card"
                    style={{
                      flex: '0 0 340px',
                      minWidth: 320,
                      maxWidth: 360,
                      scrollSnapAlign: 'start',
                      display: 'flex',
                      flexDirection: 'column',
                      justifyContent: 'space-between',
                      padding: 16,
                      border: '1px solid var(--border)',
                      borderRadius: 8,
                      background: 'var(--bg-secondary)',
                      cursor: 'pointer',
                      transition: 'all 0.15s ease',
                    }}
                    onClick={async () => {
                      setIsGenerating(true)
                      setError(null)
                      try {
                        const resp = await fetch(`${API_BASE_URL}/api/deep-dive/${encodeURIComponent(dive.paper_id)}`)
                        if (!resp.ok) {
                          if (resp.status === 404) {
                            // Not found in cache -> auto-start deep dive generation via stream
                            setIsGenerating(false)
                            startStreaming({
                              id: dive.paper_id,
                              title: dive.title,
                              abstract: '',
                              authors: [],
                              date: '',
                              tags: [],
                              source: 'arxiv',
                              url: `https://arxiv.org/abs/${dive.paper_id}`,
                              score: 0,
                            })
                            return
                          }
                          throw new Error(`HTTP ${resp.status}`)
                        }
                        const data = await resp.json()
                        setDeepDiveData(data)
                        trackPaperView(dive.paper_id, dive.title)
                        saveDeepDiveRecord(dive.paper_id, dive.title)
                      } catch (e: any) {
                        setError(e.message || 'Failed to load deep-dive')
                      } finally {
                        setIsGenerating(false)
                      }
                    }}
                  >
                    <div>
                      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 8, fontSize: 11 }}>
                        <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                          <span style={{ padding: '2px 7px', borderRadius: 4, background: 'var(--bg-tag)', color: 'var(--accent-primary)', fontWeight: 600 }}>
                            {domain}
                          </span>
                          <span style={{ color: 'var(--text-muted)' }}>· ~{readTime} min read</span>
                        </div>
                        <span style={{ color: 'var(--text-muted)' }}>
                          {new Date(dive.generated_at * 1000).toLocaleDateString()}
                        </span>
                      </div>
                      <div style={{
                        fontSize: 15,
                        fontWeight: 600,
                        color: 'var(--text-primary)',
                        marginBottom: 6,
                        lineHeight: 1.4,
                        display: '-webkit-box',
                        WebkitLineClamp: 3,
                        WebkitBoxOrient: 'vertical',
                        overflow: 'hidden'
                      }}>
                        {dive.title}
                      </div>
                    </div>
                    <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginTop: 12, paddingTop: 10, borderTop: '1px solid var(--border-light)', fontSize: 12, color: 'var(--text-muted)' }}>
                      <span style={{ fontFamily: 'var(--font-mono)' }}>arXiv: {dive.paper_id}</span>
                      <span style={{ color: 'var(--accent-primary)', fontWeight: 600, fontSize: 12 }}>
                        Read Article &rarr;
                      </span>
                    </div>
                  </div>
                )
              })}

              {/* "See More" Card Redirecting to Profile */}
              <div
                className="research-available-card"
                style={{
                  flex: '0 0 280px',
                  minWidth: 260,
                  scrollSnapAlign: 'start',
                  display: 'flex',
                  flexDirection: 'column',
                  justifyContent: 'center',
                  alignItems: 'center',
                  textAlign: 'center',
                  padding: '24px 20px',
                  border: '1px dashed var(--border)',
                  borderRadius: 8,
                  background: 'var(--bg-secondary)',
                  cursor: 'pointer',
                  transition: 'all 0.15s ease',
                }}
                onClick={() => onNavigateToProfile && onNavigateToProfile()}
                onMouseEnter={e => {
                  e.currentTarget.style.borderColor = 'var(--accent-primary)'
                  e.currentTarget.style.background = 'rgba(201, 85, 58, 0.04)'
                }}
                onMouseLeave={e => {
                  e.currentTarget.style.borderColor = 'var(--border)'
                  e.currentTarget.style.background = 'var(--bg-secondary)'
                }}
              >
                <div style={{
                  width: 44,
                  height: 44,
                  borderRadius: '50%',
                  background: 'rgba(201, 85, 58, 0.1)',
                  display: 'flex',
                  alignItems: 'center',
                  justifyContent: 'center',
                  marginBottom: 12,
                  color: 'var(--accent-primary)',
                }}>
                  <svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
                    <path d="M5 12h14M12 5l7 7-7 7"/>
                  </svg>
                </div>
                <div style={{ fontSize: 16, fontWeight: 700, color: 'var(--text-primary)', marginBottom: 6 }}>
                  See All {completedDives.length} Articles
                </div>
                <p style={{ fontSize: 12, color: 'var(--text-muted)', margin: '0 0 14px', lineHeight: 1.4 }}>
                  Browse, filter by domain, and search the entire research library in your Profile
                </p>
                <span style={{ fontSize: 12, fontWeight: 600, color: 'var(--accent-primary)', display: 'flex', alignItems: 'center', gap: 4 }}>
                  Open Profile Library &rarr;
                </span>
              </div>
            </div>
          </div>
        )}

        {/* Empty state */}
        {!isGenerating && searchResults.length === 0 && searchQuery.trim().length >= 2 && !error && (
          <div style={{
            textAlign: 'center', marginTop: 60, color: 'var(--text-muted)', fontSize: 14
          }}>
            {isSearching ? 'Searching...' : 'No papers found. Try different keywords.'}
          </div>
        )}

        {/* Home instructions if no search and no blogs */}
        {!isGenerating && searchQuery.trim().length < 2 && completedDives.length === 0 && (
          <div style={{
            textAlign: 'center', marginTop: 60, color: 'var(--text-muted)', fontSize: 14
          }}>
            Type at least 2 characters to search arXiv papers and generate articles.
          </div>
        )}
      </div>
    </>
  )
}