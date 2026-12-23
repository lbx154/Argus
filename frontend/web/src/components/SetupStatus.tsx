import { useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { QRCodeSVG } from 'qrcode.react';
import { api, mobilePairingUrl, type ConfigSnapshot } from '../api';
import { useI18n } from '../i18n';
import { backendLabel } from '../lib/backend';
import { requestFailureText } from '../lib/requestFailure';
import { SandboxWarning } from './WorkspaceShell';

export function SetupStatus({ open, config }: { open: boolean; config?: ConfigSnapshot }) {
  const { locale, t } = useI18n();
  const zh = locale === 'zh-CN';
  const probe = useQuery({ queryKey: ['setup-status'], queryFn: ({ signal }) => api.setup(signal), enabled: open, retry: false });
  const [selected, setSelected] = useState('');
  // A reconnect can change the server's isolation policy while the last result is still cached.
  const checking = probe.isPending || probe.fetchStatus !== 'idle';
  const data = checking || probe.isError ? undefined : probe.data;
  const origin = data?.mobile_origins.includes(selected) ? selected : data?.mobile_origins[0];
  const url = origin ? mobilePairingUrl(origin) : '';
  return <section className="settings-section mt-4" data-setup-status>
    <h3 className="mb-3 text-sm font-semibold">{zh ? '后端与沙箱' : 'Backends and sandbox'}</h3>
    {checking && <p className="text-xs text-ink-faint">{zh ? '正在探测…' : 'Checking…'}</p>}
    {probe.isError && <p role="alert" className="text-xs text-err">{requestFailureText(probe.error, t).text}</p>}
    {data && <>
      <dl className="grid gap-3 sm:grid-cols-2">
        {data.backends.map(row => <div key={row.backend} className="min-w-0 rounded border border-line p-3">
          <dt className="text-xs font-semibold">{backendLabel(row.backend, config)}</dt>
          <dd className="mt-1 text-xs">{row.installed ? zh ? '已安装' : 'Installed' : zh ? '未安装' : 'Not installed'}</dd>
          <dd className="mt-1 break-all font-mono text-xs text-ink-faint">{row.version || (zh ? '版本未知' : 'Version unknown')}</dd>
          {row.detail && <dd className="mt-1 break-words text-xs text-ink-faint">{row.detail}</dd>}
        </div>)}
      </dl>
      {data.sandbox.unsandboxed && <SandboxWarning zh={zh} />}
      <p className="mt-3 text-xs" data-sandbox-status>{data.sandbox.unsandboxed ? null : data.sandbox.bubblewrap
        ? zh ? 'Bubblewrap：运行探测成功，角色调用使用系统沙箱。' : 'Bubblewrap: launch probe passed; agent calls use OS isolation.'
        : data.sandbox.platform === 'linux'
          ? data.sandbox.required
            ? zh ? 'Bubblewrap 探测失败，Linux 角色不会启动。' : 'The bubblewrap probe failed. Linux roles cannot start.'
            : zh ? '未确认隔离。请在启动角色前检查服务端的沙箱设置。' : 'Isolation is unconfirmed. Check the server sandbox settings before starting roles.'
          : zh ? '本系统使用后端自身的权限设置。' : 'This platform uses the backend’s own permissions.'}
        {data.sandbox.detail && <> {data.sandbox.detail}</>}
        {' '}({data.sandbox.platform})</p>
      {url && <div className="mt-5 border-t border-line pt-4" data-mobile-pairing>
        <h3 className="text-sm font-semibold">{zh ? '在手机上打开' : 'Open on your phone'}</h3>
        <p className="my-2 text-xs text-ink-faint">{zh ? '手机连接同一网络后扫码。地址含访问令牌，仅分享给你信任的人。' : 'Connect your phone to the same network and scan. This address includes your access token; share it with people you trust.'}</p>
        {data.mobile_origins.length > 1 && <select aria-label={zh ? '主机地址' : 'Host address'} value={origin} onChange={event => setSelected(event.target.value)} className="mb-3 max-w-full rounded border border-line bg-bg p-2 text-xs">
          {data.mobile_origins.map(address => <option key={address} value={address}>{address}</option>)}
        </select>}
        <QRCodeSVG value={url} size={192} marginSize={4} title={zh ? '在手机上打开 Argus' : 'Open Argus on your phone'} className="max-w-full" />
        <a href={url} className="mt-2 block break-all text-xs text-blue" data-mobile-url>{url}</a>
      </div>}
    </>}
  </section>;
}
