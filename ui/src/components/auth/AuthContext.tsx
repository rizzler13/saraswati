/**
 * Auth context for Saraswati.
 * Provides user state, login/logout, and paper history tracking.
 */
import { createContext, useContext, useState, useEffect, type ReactNode } from 'react'
import { auth, db, isConfigured } from '../../lib/firebase'
import {
  onAuthStateChanged,
  signInWithEmailAndPassword,
  createUserWithEmailAndPassword,
  signOut,
  GoogleAuthProvider,
  signInWithPopup,
  signInWithRedirect,
  getRedirectResult,
  type User,
} from 'firebase/auth'

/**
 * Detect in-app browsers (LinkedIn, Instagram, Facebook, etc.)
 * that use embedded WebViews which Google blocks for OAuth.
 */
export function isInAppBrowser(): boolean {
  const ua = navigator.userAgent || navigator.vendor || ''
  return /FBAN|FBAV|Instagram|LinkedIn|Snapchat|Twitter|Line\/|MicroMessenger|WeChat|GSA\/|\bwv\b/i.test(ua)
}
import {
  doc,
  setDoc,
  getDoc,
  updateDoc,
  arrayUnion,
  serverTimestamp,
} from 'firebase/firestore'

interface ViewedPaper {
  id: string
  title: string
  viewedAt: number
}

export interface ChatMessage {
  role: 'user' | 'assistant'
  content: string
  agent?: string
  timestamp: number
}

export interface ChatSession {
  paperId: string
  paperTitle: string
  messages: ChatMessage[]
  updatedAt: number
  attachedPaper?: any | null
}

export interface DeepDiveRecord {
  paperId: string
  paperTitle: string
  updatedAt: number
}

interface AuthState {
  user: User | null
  loading: boolean
  configured: boolean
  viewedPapers: ViewedPaper[]
  chats: ChatSession[]
  deepDives: DeepDiveRecord[]
  login: (email: string, password: string) => Promise<void>
  signup: (email: string, password: string) => Promise<void>
  loginWithGoogle: () => Promise<void>
  loginAsGuest: () => void
  logout: () => Promise<void>
  trackPaperView: (id: string, title: string) => void
  saveChatMessage: (paperId: string, paperTitle: string, messages: ChatMessage[], attachedPaper?: any | null) => Promise<void>
  saveDeepDiveRecord: (paperId: string, paperTitle: string) => Promise<void>
  saveAttachedPaper: (paperId: string, attachedPaper: any | null) => Promise<void>
  deleteChatSession: (paperId: string) => Promise<void>
  deleteDeepDiveRecord: (paperId: string) => Promise<void>
}

const AuthContext = createContext<AuthState>({
  user: null,
  loading: true,
  configured: false,
  viewedPapers: [],
  chats: [],
  deepDives: [],
  login: async () => {},
  signup: async () => {},
  loginWithGoogle: async () => {},
  loginAsGuest: () => {},
  logout: async () => {},
  trackPaperView: () => {},
  saveChatMessage: async () => {},
  saveDeepDiveRecord: async () => {},
  saveAttachedPaper: async () => {},
  deleteChatSession: async () => {},
  deleteDeepDiveRecord: async () => {},
})

export function useAuth() {
  return useContext(AuthContext)
}

const GUEST_USER: User = {
  uid: 'guest-local-user',
  email: 'guest@saraswati.local',
  displayName: 'Guest Researcher',
  emailVerified: true,
  isAnonymous: true,
  metadata: {},
  providerData: [],
  refreshToken: '',
  tenantId: null,
  delete: async () => {},
  getIdToken: async () => '',
  getIdTokenResult: async () => ({} as any),
  reload: async () => {},
  toJSON: () => ({}),
  phoneNumber: null,
  photoURL: null,
  providerId: 'custom',
}

export function AuthProvider({ children }: { children: ReactNode }) {
  const [user, setUser] = useState<User | null>(null)
  const [loading, setLoading] = useState(true)
  const [viewedPapers, setViewedPapers] = useState<ViewedPaper[]>([])
  const [chats, setChats] = useState<ChatSession[]>([])
  const [deepDives, setDeepDives] = useState<DeepDiveRecord[]>([])
  const configured = isConfigured()

  // Listen to auth state + handle redirect results from in-app browser OAuth
  useEffect(() => {
    // Check if guest mode was previously enabled locally
    const isGuest = localStorage.getItem('saraswati-guest-mode') === 'true'
    if (isGuest) {
      setUser(GUEST_USER)
      try {
        const storedChats = localStorage.getItem('saraswati-guest-chats')
        if (storedChats) setChats(JSON.parse(storedChats))
        const storedDives = localStorage.getItem('saraswati-guest-deepdives')
        if (storedDives) setDeepDives(JSON.parse(storedDives))
      } catch (e) {
        console.warn('Failed to parse guest localStorage data:', e)
      }
      setLoading(false)
      return
    }

    if (!configured || !auth) {
      setLoading(false)
      return
    }

    // Handle returning from signInWithRedirect (in-app browser flow)
    getRedirectResult(auth).catch((err) => {
      console.warn('Redirect sign-in error:', err?.message)
    })

    const unsub = onAuthStateChanged(auth, async (u) => {
      if (localStorage.getItem('saraswati-guest-mode') === 'true') {
        setUser(GUEST_USER)
        setLoading(false)
        return
      }
      setUser(u)
      if (u && db) {
        // Load user data from Firestore
        try {
          const docRef = doc(db, 'users', u.uid)
          const snap = await getDoc(docRef)
          if (snap.exists()) {
            const data = snap.data()
            setViewedPapers(data?.viewedPapers || [])
            setChats(data?.chats || [])
            setDeepDives(data?.deepDives || [])
          } else {
            // Create user doc
            await setDoc(docRef, {
              email: u.email,
              createdAt: serverTimestamp(),
              viewedPapers: [],
              chats: [],
              deepDives: []
            })
          }
        } catch (e) {
          console.warn('Failed to load user data:', e)
        }
      } else {
        setViewedPapers([])
        setChats([])
        setDeepDives([])
      }
      setLoading(false)
    })
    return unsub
  }, [configured])

  const loginAsGuest = () => {
    localStorage.setItem('saraswati-guest-mode', 'true')
    setUser(GUEST_USER)
  }

  const login = async (email: string, password: string) => {
    if (!auth) throw new Error('Firebase not configured')
    await signInWithEmailAndPassword(auth, email, password)
  }

  const signup = async (email: string, password: string) => {
    if (!auth) throw new Error('Firebase not configured')
    await createUserWithEmailAndPassword(auth, email, password)
  }

  const loginWithGoogle = async () => {
    if (!auth) throw new Error('Firebase not configured')
    const provider = new GoogleAuthProvider()

    // In-app browsers (LinkedIn, IG, etc.) block Google OAuth.
    // Throw a direct error so the UI stays open and displays the escape hatch
    // instead of redirecting the page to a Google 403 page.
    if (isInAppBrowser()) {
      throw {
        code: 'auth/disallowed-useragent',
        message: 'Google sign-in is blocked in WebViews (disallowed_useragent).'
      }
    }

    try {
      await signInWithPopup(auth, provider)
    } catch (err: any) {
      // Fallback: if popup is blocked or fails, try redirect (only if not an in-app webview)
      if (
        err?.code === 'auth/popup-blocked' ||
        err?.code === 'auth/popup-closed-by-user' ||
        err?.code === 'auth/cancelled-popup-request' ||
        err?.message?.includes('disallowed_useragent')
      ) {
        // If we still get a disallowed useragent, throw it to show help
        if (err?.message?.includes('disallowed_useragent') || err?.code === 'auth/disallowed-useragent') {
          throw err
        }
        await signInWithRedirect(auth, provider)
        return
      }
      throw err
    }
  }

  const logout = async () => {
    localStorage.removeItem('saraswati-guest-mode')
    if (auth) {
      await signOut(auth)
    }
    setUser(null)
  }

  const trackPaperView = (id: string, title: string) => {
    const entry: ViewedPaper = { id, title, viewedAt: Date.now() }
    setViewedPapers(prev => {
      const filtered = prev.filter(p => p.id !== id)
      return [entry, ...filtered].slice(0, 50)
    })

    // Persist to Firestore if user logged in
    if (user && db && user.uid !== 'guest-local-user') {
      const docRef = doc(db, 'users', user.uid)
      updateDoc(docRef, {
        viewedPapers: arrayUnion(entry),
      }).catch(e => console.warn('Failed to track paper:', e))
    }
  }

  const saveChatMessage = async (paperId: string, paperTitle: string, updatedMessages: ChatMessage[], attachedPaper?: any | null) => {
    if (!user) return
    const currentChats = chats
    const filtered = currentChats.filter(c => c.paperId !== paperId)
    const existing = currentChats.find(c => c.paperId === paperId)
    
    const updatedChat: ChatSession = {
      paperId,
      paperTitle,
      messages: updatedMessages,
      attachedPaper: attachedPaper !== undefined ? attachedPaper : (existing?.attachedPaper || null),
      updatedAt: Date.now()
    }
    const newChats = [updatedChat, ...filtered]
    setChats(newChats)
    
    if (db && user.uid !== 'guest-local-user') {
      try {
        const docRef = doc(db, 'users', user.uid)
        await updateDoc(docRef, { chats: newChats })
      } catch (e) {
        console.warn('Failed to save chat message:', e)
      }
    } else {
      try {
        localStorage.setItem('saraswati-guest-chats', JSON.stringify(newChats))
      } catch (e) {}
    }
  }

  const saveDeepDiveRecord = async (paperId: string, paperTitle: string) => {
    if (!user) return
    const currentDives = deepDives
    const filtered = currentDives.filter(d => d.paperId !== paperId)
    
    const updatedDive: DeepDiveRecord = {
      paperId,
      paperTitle,
      updatedAt: Date.now()
    }
    const newDives = [updatedDive, ...filtered]
    setDeepDives(newDives)
    
    if (db && user.uid !== 'guest-local-user') {
      try {
        const docRef = doc(db, 'users', user.uid)
        await updateDoc(docRef, { deepDives: newDives })
      } catch (e) {
        console.warn('Failed to save deep dive record:', e)
      }
    } else {
      try {
        localStorage.setItem('saraswati-guest-deepdives', JSON.stringify(newDives))
      } catch (e) {}
    }
  }

  const saveAttachedPaper = async (paperId: string, attachedPaper: any | null) => {
    if (!user) return
    const currentChats = chats
    const filtered = currentChats.filter(c => c.paperId !== paperId)
    const existing = currentChats.find(c => c.paperId === paperId)
    
    const updatedChat: ChatSession = {
      paperId,
      paperTitle: existing?.paperTitle || attachedPaper?.title || (paperId === 'global' ? 'Global Session' : 'Untitled Chat'),
      messages: existing?.messages || [],
      attachedPaper,
      updatedAt: Date.now()
    }
    const newChats = [updatedChat, ...filtered]
    setChats(newChats)
    
    if (db && user.uid !== 'guest-local-user') {
      try {
        const docRef = doc(db, 'users', user.uid)
        await updateDoc(docRef, { chats: newChats })
      } catch (e) {
        console.warn('Failed to save attached paper:', e)
      }
    } else {
      try {
        localStorage.setItem('saraswati-guest-chats', JSON.stringify(newChats))
      } catch (e) {}
    }
  }

  const deleteChatSession = async (paperId: string) => {
    const newChats = chats.filter(c => c.paperId !== paperId)
    setChats(newChats)
    if (user && db && user.uid !== 'guest-local-user') {
      try {
        const docRef = doc(db, 'users', user.uid)
        await updateDoc(docRef, { chats: newChats })
      } catch (e) {
        console.warn('Failed to delete chat:', e)
      }
    } else {
      try {
        localStorage.setItem('saraswati-guest-chats', JSON.stringify(newChats))
      } catch (e) {}
    }
  }

  const deleteDeepDiveRecord = async (paperId: string) => {
    const newDives = deepDives.filter(d => d.paperId !== paperId)
    setDeepDives(newDives)
    if (user && db && user.uid !== 'guest-local-user') {
      try {
        const docRef = doc(db, 'users', user.uid)
        await updateDoc(docRef, { deepDives: newDives })
      } catch (e) {
        console.warn('Failed to delete deep dive record:', e)
      }
    } else {
      try {
        localStorage.setItem('saraswati-guest-deepdives', JSON.stringify(newDives))
      } catch (e) {}
    }
  }

  return (
    <AuthContext.Provider
      value={{
        user,
        loading,
        configured,
        viewedPapers,
        chats,
        deepDives,
        login,
        signup,
        loginWithGoogle,
        loginAsGuest,
        logout,
        trackPaperView,
        saveChatMessage,
        saveDeepDiveRecord,
        saveAttachedPaper,
        deleteChatSession,
        deleteDeepDiveRecord
      }}
    >
      {children}
    </AuthContext.Provider>
  )
}