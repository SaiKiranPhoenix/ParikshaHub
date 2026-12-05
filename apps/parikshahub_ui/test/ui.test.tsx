import { describe, it, expect } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { MemoryRouter } from 'react-router-dom';
import { AppShell } from '../src/App.js';
import { AuthProvider } from '../src/auth/AuthContext.js';
import { DEMO_ACCOUNTS_FALLBACK } from '../src/api/client.js';

describe('parikshahub_ui (UI-01..05, UI-09)', () => {
  it('renders login page with all 12 demo role credentials', () => {
    const qc = new QueryClient();
    const html = renderToStaticMarkup(
      <QueryClientProvider client={qc}>
        <AuthProvider>
          <MemoryRouter initialEntries={['/login']}>
            <AppShell />
          </MemoryRouter>
        </AuthProvider>
      </QueryClientProvider>
    );
    expect(html).toContain('Sign in to ParikshaHub');
    expect(DEMO_ACCOUNTS_FALLBACK).toHaveLength(12);
    for (const acct of DEMO_ACCOUNTS_FALLBACK) {
      expect(html).toContain(acct.identifierOrUsername);
    }
  });
});
