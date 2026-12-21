import Link from 'next/link';

export default function NotFound() {
  return (
    <div className="min-h-screen flex items-center justify-center px-4 py-10" style={{ background: 'var(--bg)' }}>
      <div
        className="max-w-md mx-auto p-8 rounded-2xl text-center"
        style={{ background: 'var(--card)', border: '1px solid var(--border2)' }}
      >
        <div
          className="w-16 h-16 mx-auto mb-6 rounded-full flex items-center justify-center"
          style={{ background: 'var(--red-soft)' }}
        >
          <svg className="w-8 h-8" style={{ color: 'var(--red)' }} fill="none" stroke="currentColor" viewBox="0 0 24 24">
            <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M6 18L18 6M6 6l12 12" />
          </svg>
        </div>
        <h1 className="text-2xl font-bold mb-4" style={{ color: 'var(--text)' }}>
          Page not found
        </h1>
        <p className="mb-6" style={{ color: 'var(--muted)' }}>
          This page does not exist. If you were sent a link, please contact your Clixsy account manager for a new one.
        </p>
        <Link
          href="/"
          className="inline-block px-6 py-3 rounded-lg font-medium transition-colors"
          style={{ background: 'var(--green-fill)', color: 'var(--on-green)' }}
        >
          Go Home
        </Link>
      </div>
    </div>
  );
}
