import { useState } from 'react'
import ShortenForm from './components/ShortenForm'
import ResultCard from './components/ResultCard'
import AnalyticsDashboard from './components/AnalyticsDashboard'
import { allSaved, loadLinks, updateLinks } from './myLinks'
import { api } from './api'

function App() {
  const [result, setResult] = useState(null)
  const [error, setError] = useState(null)
  const [loading, setLoading] = useState(false)
  const [links, setLinks] = useState(loadLinks)

  const changeLinks = (change) => setLinks(updateLinks(change))

  const handleShorten = async ({ url, slug, expiresAt }) => {
    setLoading(true)
    setError(null)
    setResult(null)

    try {
      const data = await api('/api/links', {
        method: 'POST',
        body: { url, slug: slug || undefined, expiresAt: expiresAt || undefined },
      })
      changeLinks((saved) => [data, ...saved])
      setResult({ ...data, saved: allSaved() })
    } catch (err) {
      setError(err.message)
    } finally {
      setLoading(false)
    }
  }

  const handleDeleted = (slug) => {
    changeLinks((saved) => saved.filter((l) => l.slug !== slug))
    setResult((shown) => (shown?.slug === slug ? null : shown)) // don't keep offering a dead link and QR code
  }

  return (
    <div className="min-h-screen bg-linear-to-br from-blue-50 to-indigo-100">
      <header className="bg-surface shadow-xs">
        <div className="max-w-4xl mx-auto px-4 py-6">
          <h1 className="text-3xl font-bold text-gray-900">URL Shortener</h1>
          <p className="mt-1 text-gray-600">Short links with bot-filtered, privacy-friendly analytics</p>
        </div>
      </header>

      <main className="max-w-4xl mx-auto px-4 py-8 space-y-8">
        <section className="bg-surface rounded-xl shadow-lg p-6">
          <h2 className="text-xl font-semibold text-gray-800 mb-4">Create Short URL</h2>
          {!result ? (
            <ShortenForm onSubmit={handleShorten} loading={loading} error={error} />
          ) : (
            <ResultCard result={result} onReset={() => setResult(null)} />
          )}
        </section>

        <section className="bg-surface rounded-xl shadow-lg p-6">
          <h2 className="text-xl font-semibold text-gray-800 mb-4">My Links</h2>
          <AnalyticsDashboard
            links={links}
            onDelete={handleDeleted}
          />
        </section>
      </main>

      <footer className="max-w-4xl mx-auto px-4 py-6 text-center text-gray-600 text-sm">
        <p>Runs on one Cloudflare Worker with D1. No IP addresses are stored.</p>
      </footer>
    </div>
  )
}

export default App
