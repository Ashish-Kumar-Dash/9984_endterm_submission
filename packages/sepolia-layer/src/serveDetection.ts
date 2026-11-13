/**
 * Local Browser Detection Server for MetaMask EIP-5792 Atomic Batch Capabilities
 *
 * Architecture reference: §5.9 item 5 (v2.1 M5) & M4:
 * "neither Helios nor Anvil checks Host/Origin ... bind internal ports behind a checking
 * listener in [13]: Host allowlist, Origin in {UI, MetaMask extension} ... Closes DNS-rebinding"
 *
 * Served strictly on 127.0.0.1 only.
 */

import http from 'node:http';

export const DEFAULT_DETECTION_PORT = 8765;
export const DEFAULT_DETECTION_HOST = '127.0.0.1';

/**
 * Generates the self-contained HTML page that runs in the user's browser with MetaMask.
 */
export function getDetectionHtml(port: number = DEFAULT_DETECTION_PORT): string {
  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>Sepolia Layer - MetaMask Capability Detector</title>
  <style>
    body {
      font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, Helvetica, Arial, sans-serif;
      margin: 40px auto;
      max-width: 800px;
      padding: 0 20px;
      line-height: 1.6;
      background: #f8fafc;
      color: #0f172a;
    }
    h1 {
      color: #1e293b;
      margin-bottom: 8px;
    }
    p {
      color: #475569;
      margin-top: 0;
    }
    .badge {
      display: inline-block;
      padding: 4px 10px;
      border-radius: 9999px;
      font-size: 13px;
      font-weight: 600;
      margin-bottom: 20px;
    }
    .badge-info { background: #e0f2fe; color: #0369a1; }
    .badge-success { background: #dcfce7; color: #15803d; }
    .badge-warn { background: #fef9c3; color: #854d0e; }
    button {
      background: #2563eb;
      color: white;
      border: none;
      padding: 12px 24px;
      font-size: 15px;
      font-weight: 600;
      border-radius: 8px;
      cursor: pointer;
      transition: background 0.2s;
    }
    button:hover {
      background: #1d4ed8;
    }
    button:disabled {
      background: #94a3b8;
      cursor: not-allowed;
    }
    .card {
      background: white;
      border-radius: 12px;
      padding: 24px;
      box-shadow: 0 1px 3px rgba(0,0,0,0.1);
      margin-top: 20px;
    }
    pre {
      background: #0f172a;
      color: #f8fafc;
      padding: 16px;
      border-radius: 8px;
      overflow-x: auto;
      font-size: 13px;
      font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
    }
    .copy-btn {
      background: #475569;
      padding: 8px 16px;
      font-size: 13px;
      margin-top: 10px;
    }
    .copy-btn:hover { background: #334155; }
    .status-box {
      margin-top: 15px;
      padding: 12px;
      border-radius: 6px;
      display: none;
    }
  </style>
</head>
<body>
  <h1>Sepolia Layer: MetaMask Capability Detector</h1>
  <p>Detects EIP-5792 <code>wallet_getCapabilities</code> and atomic batching support for the Sepolia layer (§5.9 item 5).</p>
  <div class="badge badge-info">Bound strictly to 127.0.0.1:${port}</div>

  <div class="card">
    <button id="detectBtn">Connect MetaMask & Detect Capabilities</button>
    <div id="statusBox" class="status-box"></div>

    <h3>Output for MANUAL_STEPS.md:</h3>
    <pre id="output">Click the button above to run detection against MetaMask.</pre>
    <button id="copyBtn" class="copy-btn" disabled>Copy JSON Output</button>
  </div>

  <script>
    const detectBtn = document.getElementById('detectBtn');
    const copyBtn = document.getElementById('copyBtn');
    const output = document.getElementById('output');
    const statusBox = document.getElementById('statusBox');

    function formatChainHex(chainId) {
      return '0x' + chainId.toString(16).toLowerCase();
    }

    function extractStatus(chainObj) {
      if (!chainObj || typeof chainObj !== 'object') return 'unknown';
      const atomic = chainObj.atomicBatch || chainObj.atomic;
      if (atomic === undefined) return 'unsupported';
      if (typeof atomic === 'object' && atomic !== null) {
        if (atomic.status === 'ready' || atomic.ready === true) return 'ready';
        if (atomic.status === 'supported' || atomic.supported === true) return 'supported';
        if (atomic.status === 'unsupported' || atomic.supported === false) return 'unsupported';
        return 'unknown';
      }
      if (typeof atomic === 'string') {
        const l = atomic.toLowerCase();
        if (l === 'supported' || l === 'ready' || l === 'unsupported') return l;
      }
      if (typeof atomic === 'boolean') return atomic ? 'supported' : 'unsupported';
      return 'unknown';
    }

    function decideMode(status) {
      if (status === 'supported' || status === 'ready') {
        return { mode: 'ATOMIC', reason: 'Wallet reported atomic batch capability as ' + status };
      }
      return { mode: 'SIMULATION_ONLY', reason: 'Atomic capability is ' + status + '; falling back to simulation-only mode' };
    }

    async function runDetection() {
      detectBtn.disabled = true;
      statusBox.style.display = 'block';
      statusBox.style.background = '#e0f2fe';
      statusBox.style.color = '#0369a1';
      statusBox.textContent = 'Connecting to MetaMask...';

      if (!window.ethereum) {
        statusBox.style.background = '#fee2e2';
        statusBox.style.color = '#991b1b';
        statusBox.textContent = 'MetaMask not detected! Please install or enable MetaMask extension.';
        detectBtn.disabled = false;
        return;
      }

      try {
        const accounts = await window.ethereum.request({ method: 'eth_requestAccounts' });
        const currentChainIdHex = await window.ethereum.request({ method: 'eth_chainId' });
        const currentChainId = parseInt(currentChainIdHex, 16);

        let capabilities = null;
        let capabilitiesError = null;

        try {
          capabilities = await window.ethereum.request({
            method: 'wallet_getCapabilities',
            params: accounts.length > 0 ? [accounts[0]] : []
          });
        } catch (capErr) {
          capabilitiesError = capErr.message || String(capErr);
        }

        const SEPOLIA_ID = 11155111;
        const ANVIL_ID = 31337;

        const sepoliaKey = formatChainHex(SEPOLIA_ID);
        const anvilKey = formatChainHex(ANVIL_ID);

        const sepoliaCap = capabilities ? (capabilities[sepoliaKey] || capabilities[String(SEPOLIA_ID)]) : null;
        const anvilCap = capabilities ? (capabilities[anvilKey] || capabilities[String(ANVIL_ID)]) : null;

        const sepoliaStatus = extractStatus(sepoliaCap);
        const anvilStatus = extractStatus(anvilCap);

        const result = {
          timestamp: new Date().toISOString(),
          wallet: window.ethereum.isMetaMask ? 'MetaMask' : 'Unknown EIP-1193 Provider',
          account: accounts[0] || null,
          currentChainId: currentChainId,
          capabilitiesResponse: capabilities,
          capabilitiesError: capabilitiesError,
          sepolia_11155111: {
            status: sepoliaStatus,
            decision: decideMode(sepoliaStatus),
            rawChainCapability: sepoliaCap
          },
          anvil_31337: {
            status: anvilStatus,
            decision: decideMode(anvilStatus),
            rawChainCapability: anvilCap
          }
        };

        const jsonString = JSON.stringify(result, null, 2);
        output.textContent = jsonString;
        copyBtn.disabled = false;

        statusBox.style.background = '#dcfce7';
        statusBox.style.color = '#15803d';
        statusBox.textContent = 'Detection complete! Copy the JSON below into MANUAL_STEPS.md.';
      } catch (err) {
        statusBox.style.background = '#fee2e2';
        statusBox.style.color = '#991b1b';
        statusBox.textContent = 'Error: ' + (err.message || String(err));
        output.textContent = JSON.stringify({ error: err.message || String(err) }, null, 2);
      } finally {
        detectBtn.disabled = false;
      }
    }

    detectBtn.addEventListener('click', runDetection);

    copyBtn.addEventListener('click', () => {
      navigator.clipboard.writeText(output.textContent).then(() => {
        const origText = copyBtn.textContent;
        copyBtn.textContent = 'Copied to Clipboard!';
        setTimeout(() => copyBtn.textContent = origText, 2000);
      });
    });
  </script>
</body>
</html>`;
}

/**
 * Starts the local detection HTTP server.
 * Strictly binds to 127.0.0.1 only.
 */
export function startDetectionServer(
  port: number = DEFAULT_DETECTION_PORT,
  host: string = DEFAULT_DETECTION_HOST
): Promise<http.Server> {
  return new Promise((resolve, reject) => {
    // Enforce 127.0.0.1 host binding rule
    if (host !== '127.0.0.1' && host !== 'localhost') {
      reject(new Error(`Security policy violation: Server must bind to 127.0.0.1 only (got ${host}).`));
      return;
    }

    const server = http.createServer((req, res) => {
      // Validate Host header to protect against DNS rebinding (architecture §5.15 / M4)
      const hostHeader = req.headers.host || '';
      const allowedHosts = [`127.0.0.1:${port}`, `localhost:${port}`, '127.0.0.1', 'localhost'];
      if (!allowedHosts.includes(hostHeader)) {
        res.writeHead(403, { 'Content-Type': 'text/plain' });
        res.end('Forbidden: Invalid Host header (must be 127.0.0.1).');
        return;
      }

      if (req.method === 'GET' && (req.url === '/' || req.url === '/index.html')) {
        res.writeHead(200, {
          'Content-Type': 'text/html; charset=utf-8',
          'Cache-Control': 'no-cache',
        });
        res.end(getDetectionHtml(port));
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

// Standalone execution helper
if (process.argv[1] && import.meta.url.endsWith(process.argv[1].replace(/\\/g, '/'))) {
  const port = process.env.DETECTION_PORT ? parseInt(process.env.DETECTION_PORT, 10) : DEFAULT_DETECTION_PORT;
  startDetectionServer(port)
    .then(() => {
      console.log(`[Sepolia Detection] Server listening strictly on http://127.0.0.1:${port}`);
      console.log(`[Sepolia Detection] Open this URL in your browser with MetaMask to run capability detection.`);
    })
    .catch((err) => {
      console.error(`[Sepolia Detection] Failed to start server:`, err);
      process.exit(1);
    });
}

