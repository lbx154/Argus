import React, { lazy, Suspense } from 'react';
import ReactDOM from 'react-dom/client';
import { QueryClient, QueryClientProvider, useQuery } from '@tanstack/react-query';
import { adoptTokenFromUrl, api, isAuthenticationError, setStreamEntry } from './api';
import { ConnectionProblemBanner } from './components/ConnectionProblemBanner';
import { errorText } from './lib/format';
import { Capabilities } from './lib/capabilities';
import { I18nProvider, useI18n, translate } from './i18n';
import { WorkspaceErrorBoundary } from './components/WorkspaceErrorBoundary';
import { retryImport } from './lib/retryImport';
import { queryRetryPolicy } from './hooks';
import { persistQueryCache, restoreQueryCache } from './lib/queryPersistence';
import { loadApplicationBrand } from './applicationBrand';
import type { ApiMeta } from '../../core/src/protocol';
import '@fontsource-variable/geist';
import '@fontsource-variable/geist-mono';
import 'katex/dist/katex.min.css';
import './index.css';

const App = lazy(() => retryImport(() => import('./App')));

// This build: the entry chunk's own address, fingerprinted by what the build made.
const build = import.meta.url;

// Runs before the first request so a QR-paired phone is authenticated for
// every later load, not just the one carrying `?token=`.
adoptTokenFromUrl();

const embeddedDesktop = window.parent !== window;
document.documentElement.dataset.argusEmbedded = String(embeddedDesktop);

const queryClient = new QueryClient({
  defaultOptions: {
    // Keep a project's views while the operator works elsewhere, so coming
    // back draws the last known content at once and refreshes it behind.
    mutations: { networkMode: 'always' },
    queries: { staleTime: 3_000, gcTime: 30 * 60_000, retry: queryRetryPolicy, refetchOnWindowFocus: false },
  },
});
// A restart can change the isolation policy without changing the web assets.
setStreamEntry(import.meta.env.PROD ? build : undefined, meta => {
  const previous = queryClient.getQueryData<ApiMeta>(['api-meta']);
  queryClient.setQueryData(['api-meta'], meta);
  if (previous?.runtime.unsandboxed !== meta.runtime.unsandboxed) {
    void queryClient.invalidateQueries({ queryKey: ['setup-status'] });
  }
});
// A reload in this tab starts from the views it last showed.
{
  const storage = () => window.sessionStorage;
  restoreQueryCache(queryClient, storage, build);
  persistQueryCache(queryClient, storage, build);
}

function WorkbenchEntry() {
  const meta = useQuery({ queryKey: ['api-meta'], queryFn: api.meta });
  const { locale } = useI18n();
  // Without an access link nothing else can load: show the pairing card itself.
  if (meta.error && isAuthenticationError(meta.error)) {
    return <ConnectionProblemBanner error={meta.error} onRetry={() => void meta.refetch()} />;
  }
  if (meta.error) return <div role="alert" className="p-8">
    {errorText(meta.error)}<button className="ml-4 underline" onClick={() => void meta.refetch()}>
      {locale === 'zh-CN' ? '重新连接' : 'Reconnect'}
    </button>
  </div>;
  if (!meta.data) return <div className="p-8">{locale === 'zh-CN' ? '正在连接…' : 'Connecting…'}</div>;
  return <Capabilities.Provider value={meta.data.capabilities}>
    <App unsandboxed={meta.data.runtime.unsandboxed === true} />
  </Capabilities.Provider>;
}

function WebApp() {
  const { locale } = useI18n();
  return (
    <>
      <WorkspaceErrorBoundary locale={locale}>
        <Suspense fallback={<div className="grid min-h-screen place-items-center text-sm text-ink-faint">{locale === 'zh-CN' ? '正在加载工作台…' : 'Loading workbench…'}</div>}>
          <WorkbenchEntry />
        </Suspense>
      </WorkspaceErrorBoundary>
    </>
  );
}

void loadApplicationBrand().then(() => ReactDOM.createRoot(document.getElementById('root')!).render(
  <React.StrictMode>
    <QueryClientProvider client={queryClient}>
      <I18nProvider>
        <WebApp />
      </I18nProvider>
    </QueryClientProvider>
  </React.StrictMode>,
)).catch((error: unknown) => {
  const root = document.getElementById('root')!;
  root.setAttribute('role', 'alert');
  root.textContent = translate('error.workbench_failed');
  const details = document.createElement('details');
  const summary = document.createElement('summary');
  summary.textContent = translate('error.details');
  const raw = document.createElement('pre');
  raw.textContent = error instanceof Error ? error.message : String(error);
  details.append(summary, raw);
  root.append(details);
});
