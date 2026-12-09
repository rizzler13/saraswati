import { useState, useEffect } from 'react'
import { ErrorBoundary } from './components/ErrorBoundary'
import { AuthProvider, useAuth } from './components/auth/AuthContext'
import { HudLayout, type TabView } from './components/HudLayout'
import { PaperList } from './components/PaperList'
import { GraphView, type GraphData } from './components/GraphView'
import { PaperDetailModal } from './components/PaperDetailModal'
import { ResearchPanel } from './components/ResearchPanel'
import { ResearchTab } from './components/ResearchTab'
import { ProfilePage } from './components/ProfilePage'
import { AgentChat } from './components/AgentChat'
import { usePolling } from './hooks/usePolling'
import { LandingPage } from './components/LandingPage'
import { AuthModal } from './components/auth/AuthModal'

export interface Paper {
  id: string
  title: string
  abstract: string
  authors: string[]
  date: string
  source: string
  url: string
  score: number
  category?: string
  tags?: string[]
  hf_upvotes?: number
  pdf_url?: string
  code_url?: string
  github_stars?: number
  github_forks?: number
  github_velocity?: number
  thumbnail_url?: string
}

const TAB_TO_HASH: Record<TabView, string> = {
  trending: 'trending',
  methods: 'methods',
  research: 'deep-dives',
  agent: 'agent',
  profile: 'profile',
}

const HASH_TO_TAB: Record<string, TabView> = {
  trending: 'trending',
  methods: 'methods',
  'deep-dives': 'research',
  research: 'research',
  agent: 'agent',
  profile: 'profile',
}

function MainApp() {
  const { user, loading, chats } = useAuth()
  const [activeTab, setActiveTab] = useState<TabView>('trending')
  const [searchQuery, setSearchQuery] = useState('')
  const [selectedPaper, setSelectedPaper] = useState<Paper | null>(null)
  const [researchPaper, setResearchPaper] = useState<Paper | null>(null)
  const [deepResearchPaper, setDeepResearchPaper] = useState<Paper | null>(null)
  const [showAuth, setShowAuth] = useState(false)
  const [authMode, setAuthMode] = useState<'login' | 'signup'>('login')
  const [viewingApp, setViewingApp] = useState(false)
  const [agentAttachedPaper, setAgentAttachedPaper] = useState<Paper | null>(null)

  const { data: papers } = usePolling<Paper[]>('/api/papers/trending', 30000)
  const { data: stats } = usePolling<any>('/api/stats', 30000)
  const { data: graphData } = usePolling<GraphData>('/api/graph', 60000)

  const handleTabChange = (tab: TabView, push = true) => {
    setActiveTab(tab)
    if (tab !== 'research') setDeepResearchPaper(null)
    setSelectedPaper(null)
    if (push) {
      const hash = TAB_TO_HASH[tab] || tab
      if (window.location.hash !== `#${hash}`) {
        window.history.pushState({ tab, viewingApp: true }, '', `#${hash}`)
      }
    }
  }

  const handlePaperClick = (paper: Paper, push = true) => {
    setSelectedPaper(paper)
    if (push) {
      const currentTabHash = TAB_TO_HASH[activeTab] || activeTab
      window.history.pushState(
        { tab: activeTab, paperId: paper.id, viewingApp: true },
        '',
        `#${currentTabHash}/paper/${encodeURIComponent(paper.id)}`
      )
    }
  }

  const handleCloseModal = () => {
    setSelectedPaper(null)
    if (window.location.hash.includes('/paper/')) {
      window.history.back()
    }
  }

  const handleResearch = (paper: Paper, push = true) => {
    setSelectedPaper(null)
    setResearchPaper(null)
    setAgentAttachedPaper(paper)
    setActiveTab('agent')
    if (push) {
      window.history.pushState(
        { tab: 'agent', agentPaperId: paper.id, viewingApp: true },
        '',
        `#agent/paper/${encodeURIComponent(paper.id)}`
      )
    }
  }

  const handleDeepResearch = (paper: Paper, push = true) => {
    setSelectedPaper(null)
    setResearchPaper(null)
    setDeepResearchPaper(paper)
    setActiveTab('research')
    if (push) {
      window.history.pushState(
        { tab: 'research', deepDiveId: paper.id, deepDivePaper: paper, viewingApp: true },
        '',
        `#deep-dive/${encodeURIComponent(paper.id)}`
      )
    }
  }

  const handleDomainClick = (domain: string) => {
    setSearchQuery(domain)
    handleTabChange('trending')
  }

  // Handle browser back/forward buttons and 2-finger trackpad swipe navigation
  useEffect(() => {
    const handlePopState = (e: PopStateEvent) => {
      const rawHash = window.location.hash.replace(/^#\/?/, '')

      if (!rawHash) {
        setSelectedPaper(null)
        setDeepResearchPaper(null)
        setActiveTab('trending')
        return
      }

      // 1. Deep dive view: #deep-dive/:id
      if (rawHash.startsWith('deep-dive/')) {
        const pid = decodeURIComponent(rawHash.replace('deep-dive/', ''))
        setActiveTab('research')
        setSelectedPaper(null)
        if (e.state?.deepDivePaper) {
          setDeepResearchPaper(e.state.deepDivePaper)
        } else if (pid) {
          const found = (papers || []).find(p => p.id === pid)
          setDeepResearchPaper(found || {
            id: pid,
            title: pid,
            abstract: '',
            authors: [],
            date: '',
            source: 'huggingface',
            url: `https://arxiv.org/abs/${pid}`,
            score: 0
          })
        }
        return
      }

      // 2. Paper modal: #[tab]/paper/:id
      if (rawHash.includes('/paper/')) {
        const [tabPart, rawPid] = rawHash.split('/paper/')
        const pid = decodeURIComponent(rawPid)
        const tab = HASH_TO_TAB[tabPart] || 'trending'
        setActiveTab(tab)
        setDeepResearchPaper(null)
        const found = (papers || []).find(p => p.id === pid)
        if (found) {
          setSelectedPaper(found)
        } else if (pid) {
          setSelectedPaper({
            id: pid,
            title: pid,
            abstract: '',
            authors: [],
            date: '',
            source: 'huggingface',
            url: `https://arxiv.org/abs/${pid}`,
            score: 0
          })
        }
        return
      }

      // 3. Regular Tab
      setSelectedPaper(null)
      setDeepResearchPaper(null)
      const tab = HASH_TO_TAB[rawHash] || 'trending'
      setActiveTab(tab)
    }

    window.addEventListener('popstate', handlePopState)
    return () => window.removeEventListener('popstate', handlePopState)
  }, [papers])

  // Restore initial URL hash on mount
  useEffect(() => {
    const rawHash = window.location.hash.replace(/^#\/?/, '')
    if (rawHash) {
      if (rawHash.startsWith('deep-dive/')) {
        const pid = decodeURIComponent(rawHash.replace('deep-dive/', ''))
        setActiveTab('research')
        setDeepResearchPaper({
          id: pid,
          title: pid,
          abstract: '',
          authors: [],
          date: '',
          source: 'huggingface',
          url: `https://arxiv.org/abs/${pid}`,
          score: 0
        })
      } else if (rawHash.includes('/paper/')) {
        const [tabPart] = rawHash.split('/paper/')
        const tab = HASH_TO_TAB[tabPart] || 'trending'
        setActiveTab(tab)
      } else if (HASH_TO_TAB[rawHash]) {
        setActiveTab(HASH_TO_TAB[rawHash])
      }
    } else {
      window.history.replaceState({ tab: 'trending', viewingApp: false }, '', '#trending')
    }
  }, [])

  const handleAuthAction = (mode: 'login' | 'signup') => {
    if (user) {
      setViewingApp(true)
    } else {
      setAuthMode(mode)
      setShowAuth(true)
    }
  }

  // Transition to the app automatically when a user logs in via AuthModal
  useEffect(() => {
    if (user) {
      setShowAuth(false)
      setViewingApp(true)
    }
  }, [user])

  // Reset view state if user logs out
  useEffect(() => {
    if (!user) {
      setViewingApp(false)
    }
  }, [user])

  if (loading) {
    return (
      <div className="flex flex-col items-center justify-center min-h-screen bg-[#f9f9f9] text-[#1a1c1c]">
        <div className="loading-spinner mb-4" style={{ width: 40, height: 40, border: '4px solid rgba(149, 67, 48, 0.1)', borderTopColor: '#954330', borderRadius: '50%', animation: 'spin 1s linear infinite' }} />
        <span className="font-semibold text-sm tracking-wider uppercase opacity-85">Initializing Saraswati...</span>
        <style>{`
          @keyframes spin {
            to { transform: rotate(360deg); }
          }
        `}</style>
      </div>
    )
  }

  if (!viewingApp) {
    return (
      <>
        <LandingPage onAuthAction={handleAuthAction} />
        {showAuth && (
          <AuthModal 
            onClose={() => setShowAuth(false)} 
            initialMode={authMode} 
          />
        )}
      </>
    )
  }

  return (
    <HudLayout
      activeTab={activeTab}
      onTabChange={handleTabChange}
      searchQuery={searchQuery}
      onSearchChange={setSearchQuery}
      papers={papers || []}
      stats={stats}
      onDomainClick={handleDomainClick}
    >
      {/* Trending tab */}
      {activeTab === 'trending' && (
        <PaperList
          onPaperClick={handlePaperClick}
          searchQuery={searchQuery}
        />
      )}

      {/* Methods tab */}
      {activeTab === 'methods' && (
        <GraphView
          graphData={graphData}
          onConceptClick={(label: string) => {
            setSearchQuery(label)
            setActiveTab('trending')
          }}
        />
      )}

      {/* Research tab */}
      {activeTab === 'research' && (
        <ResearchTab
          initialPaper={deepResearchPaper}
          onPaperClick={handlePaperClick}
          onNavigateToProfile={() => setActiveTab('profile')}
        />
      )}

      {/* Agent tab */}
      {activeTab === 'agent' && (
        <AgentChat
          attachedPaper={agentAttachedPaper}
          setAttachedPaper={setAgentAttachedPaper}
        />
      )}

      {/* Profile tab */}
      {activeTab === 'profile' && (
        <ProfilePage
          onOpenChat={(paper) => {
            const session = chats.find(c => c.paperId === paper.id)
            if (paper.id === 'global') {
              setAgentAttachedPaper(null)
            } else {
              const fullPaper: Paper = session?.attachedPaper || {
                id: paper.id,
                title: paper.title,
                abstract: '',
                authors: [],
                date: '',
                source: 'arxiv',
                url: `https://arxiv.org/abs/${paper.id}`,
                score: 0
              }
              setAgentAttachedPaper(fullPaper)
            }
            setActiveTab('agent')
          }}
          onOpenDeepDive={(paper) => {
            const fullPaper: Paper = {
              id: paper.id,
              title: paper.title,
              abstract: '',
              authors: [],
              date: '',
              source: 'arxiv',
              url: `https://arxiv.org/abs/${paper.id}`,
              score: 0
            }
            handleDeepResearch(fullPaper)
          }}
        />
      )}

      {/* Paper detail modal */}
      {selectedPaper && (
        <PaperDetailModal
          paper={selectedPaper}
          onClose={handleCloseModal}
          onResearch={handleResearch}
          onDeepResearch={handleDeepResearch}
        />
      )}

      {/* Research chat panel */}
      {researchPaper && (
        <ResearchPanel
          paper={researchPaper}
          allPapers={papers || []}
          onClose={() => setResearchPaper(null)}
        />
      )}
    </HudLayout>
  )
}

function App() {
  return (
    <ErrorBoundary>
      <AuthProvider>
        <MainApp />
      </AuthProvider>
    </ErrorBoundary>
  )
}

export default App