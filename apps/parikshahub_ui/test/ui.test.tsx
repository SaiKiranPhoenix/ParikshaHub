import { describe, it, expect } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { MemoryRouter } from 'react-router-dom';
import { AppShell } from '../src/App.js';
import { AuthProvider } from '../src/auth/AuthContext.js';
import { ErrorBoundary } from '../src/components/ErrorBoundary.js';
import { DEMO_ACCOUNTS_FALLBACK } from '../src/api/client.js';
import { ResultLookupPage, VerifyQrPage } from '../src/pages/PublicLookupPage.js';
import { StaffConsolePage } from '../src/pages/StaffConsolePage.js';

describe('parikshahub_ui (UI-01..05, UI-09..18, UI-20)', () => {
  it('renders login page with all 12 demo role credentials', () => {
    const qc = new QueryClient();
    const html = renderToStaticMarkup(
      <QueryClientProvider client={qc}>
        <AuthProvider>
          <ErrorBoundary>
            <MemoryRouter initialEntries={['/login']}>
              <AppShell />
            </MemoryRouter>
          </ErrorBoundary>
        </AuthProvider>
      </QueryClientProvider>
    );
    expect(html).toContain('Sign in to ParikshaHub');
    expect(DEMO_ACCOUNTS_FALLBACK).toHaveLength(12);
    for (const acct of DEMO_ACCOUNTS_FALLBACK) {
      expect(html).toContain(acct.identifierOrUsername);
    }
  });

  it('renders public result lookup, QR verification, and staff operations consoles cleanly', () => {
    const qc = new QueryClient();
    const resultsHtml = renderToStaticMarkup(
      <QueryClientProvider client={qc}>
        <AuthProvider>
          <MemoryRouter initialEntries={['/results']}>
            <ResultLookupPage />
          </MemoryRouter>
        </AuthProvider>
      </QueryClientProvider>
    );
    expect(resultsHtml).toContain('Public Result Lookup');

    const qrHtml = renderToStaticMarkup(
      <QueryClientProvider client={qc}>
        <AuthProvider>
          <MemoryRouter initialEntries={['/verify']}>
            <VerifyQrPage />
          </MemoryRouter>
        </AuthProvider>
      </QueryClientProvider>
    );
    expect(qrHtml).toContain('QR Verification');

    const staffHtml = renderToStaticMarkup(
      <QueryClientProvider client={qc}>
        <AuthProvider>
          <MemoryRouter initialEntries={['/staff']}>
            <StaffConsolePage />
          </MemoryRouter>
        </AuthProvider>
      </QueryClientProvider>
    );
    expect(staffHtml).toContain('Controller &amp; Allocation');
    expect(staffHtml).toContain('Finance &amp; Ledger Reconciliation');
    expect(staffHtml).toContain('Department Webhook Hash Verifier');
  });
});
