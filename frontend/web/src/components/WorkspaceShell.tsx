import { forwardRef, type HTMLAttributes } from 'react';

export function SandboxWarning({ zh }: { zh: boolean }) {
  return <div role="alert" data-sandbox-warning className="shrink-0 bg-[#971b1b] px-4 py-2 text-center text-sm font-semibold text-white">
    {zh ? '安全警告 · 本次启动未使用系统沙箱。Argus 不为角色提供文件和进程隔离。请只运行可信项目。'
      : 'Warning — Running without bubblewrap. Argus provides no file or process isolation for roles. Run only trusted projects.'}
  </div>;
}

/** Shared workbench chrome; each surface owns its data and actions. */
export const WorkspaceShell = forwardRef<HTMLDivElement, HTMLAttributes<HTMLDivElement>>(
  function WorkspaceShell({ className = '', ...props }, ref) {
    return <div ref={ref} className={`workbench-shell ambient-canvas flex w-screen max-w-full overflow-hidden text-ink ${className}`} {...props} />;
  },
);

export function WorkspaceHeader({ className = '', ...props }: HTMLAttributes<HTMLElement>) {
  return <header className={`workspace-header chrome-seam-surface flex h-14 min-w-0 shrink-0 items-center gap-2 px-3 sm:gap-3 sm:px-5 ${className}`} {...props} />;
}

interface SidePanelProps extends HTMLAttributes<HTMLElement> {
  mobileOpen?: boolean;
  collapsed?: boolean;
}

export const WorkspaceSidePanel = forwardRef<HTMLDivElement, SidePanelProps>(function WorkspaceSidePanel({ mobileOpen = false, collapsed = false, className = '', ...props }, ref) {
  const slim = collapsed && !mobileOpen;
  return (
    <div
      ref={ref}
      role="complementary"
      data-state={slim ? 'collapsed' : 'expanded'}
      data-resizable-panel="left"
      className={`glass-panel glass-panel--side fixed inset-y-0 left-0 z-50 flex h-full shrink-0 flex-col border-r transition-[width,transform] duration-panel ease-panel lg:visible lg:static lg:z-auto lg:translate-x-0 ${slim ? 'w-14' : 'w-[min(85vw,320px)] lg:w-[var(--sidebar-width,256px)]'} ${mobileOpen ? 'visible translate-x-0' : 'invisible -translate-x-full'} ${className}`}
      {...props}
    />
  );
});
