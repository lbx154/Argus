import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import type { ProjectRow, Snapshot } from '../../../core/src/types';
import { DaemonManageModal } from '../components/DaemonManageModal';
import { Sidebar } from '../components/Sidebar';
import { TopBar } from '../components/TopBar';
import { cacheProjectName } from '../lib/projectName';

let queryClient: QueryClient;
beforeEach(() => {
  queryClient = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: Infinity } } });
});
afterEach(() => queryClient.clear());

const sid = 's-research1';

function snapshot(): Snapshot {
  return {
    session: {
      id: sid,
      display_name: 'Original name',
      objective: 'Study agent reliability',
      last_active: 1,
      workdir: '/state/projects/s-research1',
    },
    daemon: {
      alive: false,
      pid: null,
      uptime_seconds: null,
      backend: null,
    },
    roles: [],
    backlog: [],
    };
}

interface ProjectIndex {
  projects: ProjectRow[];
  local_cwd: string;
}

function projectIndex(): ProjectIndex {
  return {
    local_cwd: '/workspace/argus',
    projects: [{ workdir: '/workspace/argus',
      id: sid,
      label: 'Original name',
      display_name: 'Original name',
      last_active: 1,
      daemon_alive: false,
      daemon_pid: null,
    }],
  };
}

describe('session rename', () => {
  it('exposes an editable display-name control for an existing session', () => {
    const markup = renderToStaticMarkup(
      <DaemonManageModal
        open
        sid={sid}
        name="Original name"
        alive={false}
        busy={false}
        onClose={() => undefined}
        onRename={async () => true}
        onDelete={async () => true}
      />,
    );

    expect(markup).toContain('Display name');
    expect(markup).toContain('value="Original name"');
    expect(markup).toContain('type="submit"');
  });

  it('renders action feedback inside the management dialog before its editable controls', () => {
    const markup = renderToStaticMarkup(<DaemonManageModal open sid={sid} name="Original name" alive={false}
      busy={false} onClose={() => undefined} onRename={async () => false} onDelete={async () => false}
      feedback={<div role="alert">Could not reach Argus</div>} />);
    expect(markup.indexOf('role="dialog"')).toBeLessThan(markup.indexOf('role="alert"'));
    expect(markup.indexOf('role="alert"')).toBeLessThan(markup.indexOf('<form'));
  });

  it('says calls were unpriced or not billed instead of "no spend"', () => {
    const render = (spend_status: string) => renderToStaticMarkup(
      <DaemonManageModal open sid={sid} name="Original name" alive={false} busy={false}
        onClose={() => undefined} onRename={async () => true}
        onDelete={async () => true}
        snapshot={{ ...snapshot(), spend_usd: null, spend_status, usage_summary: { call_count: 40, known_cost_usd: 0 } } as unknown as Snapshot} />,
    );
    for (const [status, label] of [['unpriced', 'Unpriced'], ['partial', 'Unpriced'], ['not_billed', 'Not billed']]) {
      const markup = render(status);
      expect(markup).toContain(label);
      expect(markup).not.toContain('No spend yet');
      expect(markup).toContain('40 model calls');
    }
    const mixed = (spend_usd: number | null, unpriced_calls: number) => renderToStaticMarkup(
      <DaemonManageModal open sid={sid} name="Original name" alive={false} busy={false}
        onClose={() => undefined} onRename={async () => true} onDelete={async () => true}
        snapshot={{ ...snapshot(), spend_usd, spend_status: 'unpriced', usage_summary: { call_count: 40, unpriced_calls, partial_calls: 0 } } as unknown as Snapshot} />,
    );
    expect(mixed(12, 3)).toContain('Est. ≥$12.0 (API prices) (3 unpriced)');
    expect(mixed(null, 40)).toContain('Unpriced (40 calls)');
  });

  it('leaves run controls in the header and permits deletion once nothing runs', () => {
    const props = {
      open: true,
      sid,
      name: 'Original name',
      busy: false,
      onClose: () => undefined,
      onRename: async () => true,
      onDelete: async () => true,
    };
    const running = renderToStaticMarkup(
      <DaemonManageModal {...props} alive />,
    );
    const stopped = renderToStaticMarkup(
      <DaemonManageModal {...props} alive={false} />,
    );

    // Stopping is the header's one Stop; here, a running project cannot be deleted.
    expect(running).not.toMatch(/Stop now|Resume/);
    expect(running).toMatch(/<button[^>]*disabled=""[^>]*>Delete/);
    expect(stopped).not.toContain('Stopped');
    expect(stopped).not.toContain('Resume');
    expect(stopped).toContain('Delete');
  });

  it('updates the cached session list and header from the persisted server name', () => {
    queryClient.setQueryData(['snapshot', sid], snapshot());
    queryClient.setQueryData(['projects'], projectIndex());

    cacheProjectName(queryClient, sid, 'Operator title');

    const renamedSnapshot = queryClient.getQueryData<Snapshot>(['snapshot', sid]);
    const renamedIndex = queryClient.getQueryData<ProjectIndex>(['projects']);
    if (!renamedSnapshot || !renamedIndex) {
      throw new Error('rename cache entries were not retained');
    }
    expect(renamedSnapshot.session.display_name).toBe('Operator title');
    expect(renamedIndex.projects[0].label).toBe('Operator title');

    const header = renderToStaticMarkup(
      <TopBar
        snap={renamedSnapshot}
        streamOk
        onStart={() => undefined}
        onStop={() => undefined}
        onManage={() => undefined}
        busy={false}
      />,
    );
    const sessionList = renderToStaticMarkup(
      <QueryClientProvider client={queryClient}><Sidebar
        projects={renamedIndex.projects}
        activeId={sid}
        localCwd="/workspace/argus"
        onSelect={() => undefined}
        onManage={() => undefined}
        onOpenPanel={() => undefined}
        onNew={() => undefined}
        loading={false}
        onToggleCollapse={() => undefined}
        themeMode="light"
        onCycleTheme={() => undefined}
      /></QueryClientProvider>,
    );
    expect(header).toContain('Operator title');
    expect(sessionList).toContain('Operator title');
  });
});
