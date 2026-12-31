import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';

import type { ProjectRow } from '../api';
import { recommendedSidebarScope, scopedProjects, Sidebar } from '../components/Sidebar';
import { projectSpendTotal, spendEstimateLabel } from '../lib/projectOverview';

let queryClient: QueryClient;
beforeEach(() => {
  queryClient = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: Infinity } } });
});
afterEach(() => queryClient.clear());

const runningStatus = { state: 'running' as const, role: 'engineer', roles: ['engineer'], taskId: '', title: '', foreground: false, reason: '' as const, activityAt: null, label: { 'zh-CN': '团队正在工作', en: 'The team is working' } };
const rows: ProjectRow[] = [
  { workdir: '/workspace/local',
    id: 'local', label: 'Local', display_name: 'Local', last_active: 1, daemon_alive: false,
    daemon_pid: null,
  },
  { workdir: '/workspace/remote',
    id: 'remote', label: 'Remote', display_name: 'Remote', last_active: 1, daemon_alive: false,
    daemon_pid: null,
  },
];

describe('scopedProjects', () => {
  it('keeps the chief in view when the list is narrowed to one folder', () => {
    const chief: ProjectRow = { ...rows[1]!, id: 'chief', workdir: '/home/argus/workspaces/chief', chief: true };
    const all = [chief, ...rows];
    const local = all.filter(project => project.workdir === '/workspace/local');
    expect(scopedProjects(all, local).map(project => project.id)).toEqual(['chief', 'local']);
    // Listed once, when it also works in that folder.
    const here = { ...chief, workdir: '/workspace/local' };
    expect(scopedProjects([here, ...rows], [here, rows[0]!]).map(project => project.id)).toEqual(['chief', 'local']);
  });

  it('keeps a project whose record cannot be read in view, as its folder is not known', () => {
    const damaged: ProjectRow = { ...rows[1]!, id: 'damaged', workdir: '', unreadable: true };
    expect(scopedProjects([damaged, ...rows], [rows[0]!]).map(project => project.id)).toEqual(['damaged', 'local']);
  });
});

describe('recommendedSidebarScope', () => {
  it('keeps local scope when it contains the active session', () => {
    expect(recommendedSidebarScope(rows, 'local', '/workspace/local')).toBe('local');
  });

  it('shows all sessions when the selected session is outside local scope', () => {
    expect(recommendedSidebarScope(rows, 'remote', '/workspace/local')).toBe('all');
  });

  it('shows all sessions instead of an empty local sidebar', () => {
    expect(recommendedSidebarScope(rows, null, '/workspace/missing')).toBe('all');
  });
});

function sidebarMarkup(
  projects: ProjectRow[],
): string {
  return renderToStaticMarkup(
    createElement(QueryClientProvider, { client: queryClient }, createElement(Sidebar, {
      projects: projects.map((project) => ({ ...project, launch_cwd: '/workspace/test', workdir: '/workspace/test' })),
      activeId: projects[0]?.id ?? null,
      localCwd: '/workspace/test',
      onSelect: () => undefined,
      onManage: () => undefined,
      onOpenPanel: () => undefined,
      onNew: () => undefined,
      loading: false,
      onToggleCollapse: () => undefined,
      themeMode: 'dark',
      onCycleTheme: () => undefined,
    })),
  );
}

describe('Sidebar session identity and health', () => {
  it('uses the same server preview for the project list and shows only the total cost', () => {
    const markup = sidebarMarkup([
      { ...rows[0], last_message: 'Excel or CSV?', spend_usd: 1.25, spend_status: 'priced' },
      { ...rows[1], last_message: 'Model is unavailable', spend_usd: 2, spend_status: 'priced' },
    ]);
    for (const text of ['Excel or CSV?', 'Model is unavailable', '≈$3.25', 'Excludes calls in progress']) expect(markup).toContain(text);
    expect(markup).not.toContain('≈$1.25');
    expect(markup).toContain('data-project-spend-total');
  });

  it('keeps unknown and empty costs distinct from a recorded zero, including the total', () => {
    const priced = { ...rows[0], spend_usd: 1.25, spend_status: 'priced' as const };
    const unknown = { ...rows[1], spend_usd: null, spend_status: 'unpriced' as const };
    expect(projectSpendTotal([priced, unknown])).toEqual({ spendUsd: 1.25, spendStatus: 'partial' });
    expect(spendEstimateLabel(projectSpendTotal([priced, unknown]), false, true)).toBe('≥$1.25');
    expect(spendEstimateLabel(projectSpendTotal([unknown]), false, true)).toBe('Unpriced');
    // The total says how many calls it leaves out.
    expect(projectSpendTotal([priced, { ...unknown, spend_unpriced_calls: 7 }])).toEqual({ spendUsd: 1.25, spendStatus: 'partial', unpricedCalls: 7 });
    expect(sidebarMarkup([priced, { ...unknown, spend_unpriced_calls: 7 }])).toContain('≥$1.25 (7 unpriced)');
    expect(projectSpendTotal([{ ...rows[0], spend_usd: null, spend_status: 'empty' }])).toEqual({ spendUsd: null, spendStatus: 'empty' });
    expect(projectSpendTotal([{ ...rows[0], spend_usd: 0, spend_status: 'priced' }, unknown])).toEqual({ spendUsd: null, spendStatus: 'partial' });
    expect(sidebarMarkup([{ ...rows[0], spend_usd: 0, spend_status: 'priced' }, unknown])).toContain('Unpriced');
    expect(spendEstimateLabel({ spendUsd: 1.25, spendStatus: 'unpriced' }, false, true)).toBe('≥$1.25');
  });
  it('keeps stable identifiers in the tooltip when unnamed sessions would otherwise look identical', () => {
    const unnamed = rows.map((project, index) => ({
      ...project,
      id: `session-${index + 1}`,
      label: `session-${index + 1}`,
      display_name: '',
    }));

    const markup = sidebarMarkup(unnamed);

    // The raw id is never the visible name; it stays in each row's tooltip
    // so otherwise identical unnamed sessions remain distinguishable.
    expect(markup).toMatch(/title="[^"]*· session-1"/);
    expect(markup).toMatch(/title="[^"]*· session-2"/);
    expect(markup).not.toContain('>session-1</span>');
    expect(markup).not.toContain('>session-2</span>');
    expect(markup).not.toContain('Codex · gpt-5');
  });

  it('does not show an old release as running after the executor stops', () => {
    const markup = sidebarMarkup([{ work_status: { ...runningStatus, state: 'paused', label: { 'zh-CN': '已停止', en: 'Stopped' } },
      ...rows[0],
      daemon_alive: false,
    }]);

    expect(markup).toContain('title="Stopped"');
    expect(markup).not.toContain('Working · 2m');
    expect(markup).not.toContain('Update available');
  });

  it('shows a single project directly without repeating its directory', () => {
    const markup = sidebarMarkup([rows[0]]);
    expect(markup).not.toContain('aria-expanded="true"');
    expect(markup).not.toContain('>test</span>');
    expect(markup).not.toContain('>/workspace/test</');
  });

  it('uses the server status for every project, including one that is not selected', () => {
    const status = { state: 'paused' as const, role: '', roles: [], taskId: '', title: '', activityAt: null,
      foreground: false, reason: 'operator_input' as const, label: { 'zh-CN': '等你回答 1 个问题', en: 'Waiting for 1 answer' } };
    const markup = sidebarMarkup(rows.map(row => ({ ...row, work_status: status })));
    expect(markup.match(/>Waiting for 1 answer</g)).toHaveLength(2);
    expect(markup).toContain('data-session-work-state="paused"');
  });

});
