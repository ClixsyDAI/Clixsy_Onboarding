'use client';

import { useEffect } from 'react';

export default function Error({
  error,
  reset,
}: {
  error: Error & { digest?: string };
  reset: () => void;
}) {
  useEffect(() => {
    console.error(error);
  }, [error]);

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
            <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M12 9v4m0 4h.01M10.3 3.9L2.4 18a2 2 0 001.7 3h15.8a2 2 0 001.7-3L13.7 3.9a2 2 0 00-3.4 0z" />
          </svg>
        </div>
        <h1 className="text-2xl font-bold mb-4" style={{ color: 'var(--text)' }}>
          Something went wrong
        </h1>
        <p className="mb-6" style={{ color: 'var(--muted)' }}>
          We hit a problem loading this page. Please try again. If it keeps happening, contact your Clixsy account manager.
        </p>
        <button
          type="button"
          onClick={() => reset()}
          className="inline-block px-6 py-3 rounded-lg font-medium transition-colors"
          style={{ background: 'var(--green-fill)', color: 'var(--on-green)' }}
        >
          Try again
        </button>
      </div>
    </div>
  );
}
