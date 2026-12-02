/**
 * Local Browser Server for MetaMask ERC-7715 Permission Request Spike
 *
 * Architecture reference: §5.12 SPIKE (BC2):
 * "whether ERC-7715 in MetaMask needs Flask or a Snap, or calls any MetaMask backend."
 *
 * Outcome (docs/session-permissions.md, Decision 3): MetaMask refuses delegation typed data from a dApp for its own
 * accounts, so the app grants through ERC-7715. The one delegation encoder is @acl/builder's permission.ts; the
 * fallback encoder that used to live in this package encoded its caveats wrongly and was removed.
 *
 * Security: Strictly bound to 127.0.0.1 only. Host header validated to close DNS rebinding.
 */

import http from 'node:http';
import { fileURLToPath } from 'node:url';

export const DEFAULT_PERMISSION_PORT = 8767;
export const DEFAULT_PERMISSION_HOST = '127.0.0.1';

/**
 * Generates the self-contained HTML page that tests ERC-7715 in MetaMask.
 */
export function getPermissionRequestHtml(port: number = DEFAULT_PERMISSION_PORT): string {
  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>Sepolia Layer - ERC-7715 Permission Request Spike</title>
  <style>
    body {
      font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, Helvetica, Arial, sans-serif;
      margin: 40px auto;
      max-width: 820px;
      padding: 0 20px;
      line-height: 1.6;
      background: #f8fafc;
      color: #0f172a;
    }
    h1 {
      color: #1e293b;
      margin-bottom: 6px;
    }
    .subtitle {
      color: #64748b;
      margin-top: 0;
      font-size: 15px;
    }
    .badge {
      display: inline-block;
      padding: 4px 12px;
      border-radius: 9999px;
      font-size: 13px;
      font-weight: 600;
      margin-bottom: 20px;
    }
    .badge-info { background: #e0f2fe; color: #0369a1; }
    .badge-success { background: #dcfce7; color: #15803d; }
    .badge-warn { background: #fef9c3; color: #854d0e; }
    .badge-danger { background: #fee2e2; color: #991b1b; }
    .card {
      background: white;
      border: 1px solid #e2e8f0;
      border-radius: 8px;
      padding: 20px;
      margin-bottom: 20px;
      box-shadow: 0 1px 3px rgba(0,0,0,0.05);
    }
    button {
      background: #2563eb;
      color: white;
      border: none;
      padding: 12px 20px;
      font-size: 14px;
      font-weight: 600;
      border-radius: 6px;
      cursor: pointer;
      margin-right: 10px;
      margin-bottom: 10px;
      transition: background 0.15s ease;
    }
    button:hover {
      background: #1d4ed8;
    }
    button.secondary {
      background: #64748b;
    }
    button.secondary:hover {
      background: #475569;
    }
    pre {
      background: #0f172a;
      color: #f8fafc;
      padding: 16px;
      border-radius: 6px;
      overflow-x: auto;
      font-size: 13px;
      line-height: 1.5;
    }
    .status-line {
      font-weight: 600;
      margin-bottom: 8px;
    }
    .instruction {
      background: #eff6ff;
      border-left: 4px solid #3b82f6;
      padding: 12px 16px;
      margin-bottom: 20px;
      font-size: 14px;
      color: #1e40af;
    }
  </style>
</head>
<body>
  <h1>ERC-7715 Permission Request Spike</h1>
  <p class="subtitle">Architecture §5.12 Spike: Investigating wallet_grantPermissions vs. ERC-7710 Fallback</p>

  <div class="instruction">
    <strong>Spike Objective:</strong> Test whether your pinned MetaMask extension supports ERC-7715
    (<code>wallet_grantPermissions</code>) natively on Sepolia, returns method not supported, or requires MetaMask Flask / Snaps.
  </div>

  <div class="card">
    <div class="status-line">1. Wallet Connection</div>
    <div id="connStatus" class="badge badge-info">Disconnected</div>
    <div id="accountDisplay" style="font-size: 14px; color: #475569; margin-bottom: 12px;">Account: Not connected</div>
    <div id="chainDisplay" style="font-size: 14px; color: #475569; margin-bottom: 16px;">Chain ID: Not connected</div>
    <button id="btnConnect" onclick="connectWallet()">Connect MetaMask</button>
  </div>

  <div class="card">
    <div class="status-line">2. ERC-7715 Request Execution</div>
    <p style="font-size: 14px; color: #64748b;">
      Sends <code>wallet_grantPermissions</code> with standard session caveats (token limit: 100 USDC, 24hr expiry, session delegate).
    </p>
    <button id="btnRequest" onclick="requestPermission()" disabled>Request ERC-7715 Permission</button>
    <button id="btnCopy" class="secondary" onclick="copyOutput()" disabled>Copy Raw JSON</button>
  </div>

  <div class="card">
    <div class="status-line">3. Raw RPC Response & Diagnostics</div>
    <div id="resultStatus" style="font-size: 14px; margin-bottom: 8px; color: #64748b;">Awaiting request execution...</div>
    <pre id="output">{}</pre>
  </div>

  <script>
    let currentAccount = null;
    let currentChainId = null;

    async function connectWallet() {
      if (typeof window.ethereum === 'undefined') {
        alert('MetaMask is not installed or window.ethereum is not present.');
        return;
      }
      try {
        const accounts = await window.ethereum.request({ method: 'eth_requestAccounts' });
        const chainId = await window.ethereum.request({ method: 'eth_chainId' });
        currentAccount = accounts[0];
        currentChainId = parseInt(chainId, 16);

        document.getElementById('connStatus').textContent = 'Connected';
        document.getElementById('connStatus').className = 'badge badge-success';
        document.getElementById('accountDisplay').textContent = 'Account: ' + currentAccount;
        document.getElementById('chainDisplay').textContent = 'Chain ID: ' + currentChainId + (currentChainId === 11155111 ? ' (Sepolia)' : ' (Non-Sepolia warning)');

        document.getElementById('btnRequest').disabled = false;
      } catch (err) {
        document.getElementById('connStatus').textContent = 'Connection Failed';
        document.getElementById('connStatus').className = 'badge badge-danger';
        document.getElementById('output').textContent = JSON.stringify({ error: err.message, code: err.code }, null, 2);
      }
    }

    async function requestPermission() {
      if (!currentAccount) return;
      document.getElementById('resultStatus').textContent = 'Sending wallet_grantPermissions request to MetaMask...';

      // Example session delegate address
      const dummyDelegate = '0x1111111111111111111111111111111111111111';
      const sepUsdc = '0x1c7D4B196Cb0C7B01d743Fbc6116a902379C7238';

      const permissionPayload = [
        {
          chainId: '0x' + (11155111).toString(16),
          address: currentAccount,
          expiry: Math.floor(Date.now() / 1000) + 86400,
          permissions: [
            {
              type: 'erc20-token-periodic-allowance',
              data: {
                token: sepUsdc,
                period: 86400,
                limit: '100000000'
              }
            }
          ],
          signer: {
            type: 'account',
            data: {
              id: dummyDelegate
            }
          }
        }
      ];

      const record = {
        timestamp: new Date().toISOString(),
        request: {
          method: 'wallet_grantPermissions',
          params: permissionPayload
        },
        response: null,
        error: null,
        analysis: {}
      };

      try {
        const res = await window.ethereum.request({
          method: 'wallet_grantPermissions',
          params: permissionPayload
        });
        record.response = res;
        record.analysis = {
          supported: true,
          methodStatus: 'SUPPORTED',
          requiresFlaskOrSnap: false,
          fallbackRequired: false
        };
        document.getElementById('resultStatus').textContent = 'SUCCESS: wallet_grantPermissions succeeded!';
      } catch (err) {
        record.error = {
          message: err.message,
          code: err.code,
          data: err.data
        };

        const isMethodNotFound = err.code === -32601 || (err.message && err.message.toLowerCase().includes('not supported'));
        record.analysis = {
          supported: false,
          methodStatus: isMethodNotFound ? 'METHOD_NOT_FOUND' : 'ERROR',
          requiresFlaskOrSnap: isMethodNotFound,
          fallbackRequired: true,
          recommendation: isMethodNotFound
            ? 'Production MetaMask does not natively support wallet_grantPermissions. Standard ERC-7710 EIP-712 typed data fallback MUST be used.'
            : 'Execution failed: inspect error details.'
        };
        document.getElementById('resultStatus').textContent = 'ERROR / UNSUPPORTED: ' + (err.message || 'Unknown error');
      }

      document.getElementById('output').textContent = JSON.stringify(record, null, 2);
      document.getElementById('btnCopy').disabled = false;
    }

    function copyOutput() {
      const text = document.getElementById('output').textContent;
      navigator.clipboard.writeText(text).then(() => {
        alert('Raw output copied to clipboard! Paste this back into docs/sepolia/MANUAL_STEPS.md [MS-008].');
      });
    }
  </script>
</body>
</html>`;
}

/**
 * Starts the local ERC-7715 testing server strictly on 127.0.0.1.
 */
export function startPermissionServer(
  port: number = DEFAULT_PERMISSION_PORT,
  host: string = DEFAULT_PERMISSION_HOST
): Promise<http.Server> {
  if (host !== '127.0.0.1' && host !== 'localhost') {
    throw new Error(`Security violation: permission server must bind to 127.0.0.1 only, received: ${host}`);
  }

  return new Promise((resolve, reject) => {
    const server = http.createServer((req, res) => {
      const reqHost = req.headers.host || '';
      const allowedHosts = [`127.0.0.1:${port}`, `localhost:${port}`, '127.0.0.1', 'localhost'];

      if (!allowedHosts.includes(reqHost)) {
        res.writeHead(403, { 'Content-Type': 'text/plain' });
        res.end('Forbidden: Invalid Host header (DNS rebinding protection)');
        return;
      }

      if (req.url === '/' || req.url === '/index.html') {
        const html = getPermissionRequestHtml(port);
        res.writeHead(200, {
          'Content-Type': 'text/html; charset=utf-8',
          'Cache-Control': 'no-store, no-cache, must-revalidate',
        });
        res.end(html);
        return;
      }

      res.writeHead(404, { 'Content-Type': 'text/plain' });
      res.end('Not Found');
    });

    server.listen(port, '127.0.0.1', () => {
      resolve(server);
    });

    server.on('error', (err) => {
      reject(err);
    });
  });
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const port = Number(process.env.PORT) || DEFAULT_PERMISSION_PORT;
  startPermissionServer(port)
    .then(() => {
      console.log(`[Permission Server] Serving ERC-7715 test page on http://127.0.0.1:${port}`);
      console.log(`Open http://127.0.0.1:${port} in a browser with MetaMask installed to test wallet_grantPermissions.`);
    })
    .catch((err) => {
      console.error('Failed to start permission server:', err);
      process.exit(1);
    });
}
