/**
 * Copyright (c) Microsoft Corporation.
 *
 * Licensed under the Apache License, Version 2.0 (the "License");
 * you may not use this file except in compliance with the License.
 * You may obtain a copy of the License at
 *
 * http://www.apache.org/licenses/LICENSE-2.0
 *
 * Unless required by applicable law or agreed to in writing, software
 * distributed under the License is distributed on an "AS IS" BASIS,
 * WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
 * See the License for the specific language governing permissions and
 * limitations under the License.
 */

import dns from 'dns';
import net from 'net';

import type * as playwright from '../../..';

// Destinations a browser on a shared worker must not reach by default: the worker's own services, the
// cloud metadata address and the private networks behind it. The check resolves the name when the request
// starts; a DNS answer that changes between this check and the browser's own connection is not caught, so
// the deployment guide also gives a firewall rule for the service user.
const blocked = new net.BlockList();
for (const [address, prefix] of [
  ['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8], ['169.254.0.0', 16],
  ['172.16.0.0', 12], ['192.0.0.0', 24], ['192.168.0.0', 16], ['198.18.0.0', 15], ['224.0.0.0', 4], ['240.0.0.0', 4],
] as const)
  blocked.addSubnet(address, prefix, 'ipv4');
for (const [address, prefix] of [['::', 128], ['::1', 128], ['fc00::', 7], ['fe80::', 10], ['ff00::', 8]] as const)
  blocked.addSubnet(address, prefix, 'ipv6');

export function isPrivateAddress(address: string): boolean {
  const family = net.isIP(address);
  if (family === 4)
    return blocked.check(address, 'ipv4');
  if (family === 6) {
    const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/i.exec(address);
    if (mapped)
      return blocked.check(mapped[1], 'ipv4');
    return blocked.check(address, 'ipv6');
  }
  return false;
}

export type NetworkPolicyOptions = {
  allowPrivateNetworks: boolean;
  allowedPrivateHosts: string[];
};

export class NetworkPolicy {
  private _options: NetworkPolicyOptions;
  private _cache = new Map<string, { at: number, private: boolean }>();
  blockedCount = 0;

  constructor(options: NetworkPolicyOptions) {
    this._options = options;
  }

  private _isAllowedHost(hostname: string, port: string): boolean {
    const host = hostname.toLowerCase().replace(/^\[|\]$/g, '');
    for (const entry of this._options.allowedPrivateHosts) {
      const value = entry.toLowerCase();
      if (value.startsWith('*.') && (host === value.slice(2) || host.endsWith(value.slice(1))))
        return true;
      if (value === host || value === `${host}:${port}`)
        return true;
    }
    return false;
  }

  async isBlockedUrl(rawUrl: string): Promise<boolean> {
    if (this._options.allowPrivateNetworks)
      return false;
    let url: URL;
    try {
      url = new URL(rawUrl);
    } catch {
      return false;
    }
    if (!['http:', 'https:', 'ws:', 'wss:'].includes(url.protocol))
      return false;
    const hostname = url.hostname.replace(/^\[|\]$/g, '');
    const port = url.port || (url.protocol === 'https:' || url.protocol === 'wss:' ? '443' : '80');
    if (this._isAllowedHost(hostname, port))
      return false;
    if (net.isIP(hostname))
      return isPrivateAddress(hostname);
    if (hostname === 'localhost' || hostname.endsWith('.localhost'))
      return true;
    const cached = this._cache.get(hostname);
    if (cached && Date.now() - cached.at < 30_000)
      return cached.private;
    let isPrivate = false;
    try {
      const addresses = await dns.promises.lookup(hostname, { all: true, verbatim: true });
      isPrivate = addresses.some(entry => isPrivateAddress(entry.address));
    } catch {
      // A name that does not resolve fails in the browser too; nothing to protect here.
      isPrivate = false;
    }
    this._cache.set(hostname, { at: Date.now(), private: isPrivate });
    if (this._cache.size > 1000)
      this._cache.delete(this._cache.keys().next().value!);
    return isPrivate;
  }

  async install(context: playwright.BrowserContext) {
    if (this._options.allowPrivateNetworks)
      return;
    await context.route('**/*', async route => {
      if (await this.isBlockedUrl(route.request().url())) {
        this.blockedCount++;
        await route.abort('blockedbyclient').catch(() => {});
        return;
      }
      await route.fallback().catch(() => {});
    });
    await context.routeWebSocket('**/*', async ws => {
      if (await this.isBlockedUrl(ws.url())) {
        this.blockedCount++;
        await ws.close({ code: 1008, reason: 'Blocked by the PlaySpan network policy' }).catch(() => {});
        return;
      }
      ws.connectToServer();
    });
  }
}
