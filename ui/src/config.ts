// API base URL for Saraswati research engine.
// Production: set VITE_API_URL in Vercel (e.g. https://saraswati-backend.onrender.com).
// Local dev: leave unset — relative /api calls go through the Vite proxy to localhost:8081.
export const API_BASE_URL = import.meta.env.VITE_API_URL || ''
