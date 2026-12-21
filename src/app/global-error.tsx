'use client';

import { useEffect } from 'react';

export default function GlobalError({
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
    <html lang="en">
      <head>
        <title>Clixsy Onboarding Portal</title>
        <meta name="description" content="Client onboarding portal for Clixsy Digital Marketing" />
        <link rel="icon" href="/favicon.ico" sizes="48x48" />
        <link rel="icon" href="/icon.svg" type="image/svg+xml" sizes="any" />
        <link rel="apple-touch-icon" href="/apple-icon.png" type="image/png" sizes="180x180" />
      </head>
      <body
        style={{
          margin: 0,
          minHeight: '100vh',
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'center',
          padding: '40px 16px',
          background: '#070b0e',
          color: '#eef4f2',
          fontFamily: 'system-ui, -apple-system, "Segoe UI", sans-serif',
        }}
      >
        <div
          style={{
            maxWidth: 448,
            padding: 32,
            borderRadius: 16,
            textAlign: 'center',
            background: '#0d1721',
            border: '1px solid #1d3040',
          }}
        >
          <h1 style={{ fontSize: 24, fontWeight: 700, margin: '0 0 16px' }}>Something went wrong</h1>
          <p style={{ color: '#8fa3ad', margin: '0 0 24px' }}>
            We hit a problem loading this page. Please try again. If it keeps happening, contact your Clixsy account manager.
          </p>
          <button
            type="button"
            onClick={() => reset()}
            style={{
              padding: '12px 24px',
              borderRadius: 8,
              border: 0,
              fontWeight: 500,
              fontSize: 16,
              cursor: 'pointer',
              background: '#16dc76',
              color: '#04140b',
            }}
          >
            Try again
          </button>
        </div>
      </body>
    </html>
  );
}
