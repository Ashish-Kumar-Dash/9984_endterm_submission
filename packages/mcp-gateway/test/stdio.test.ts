import { describe, it } from 'vitest';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import * as path from 'node:path';
import * as readline from 'node:readline';

describe('MCP Gateway Stdio Protocol & Stream Purity Test', () => {
  it('Speaks framed JSON-RPC 2.0 over stdio with clean stdout (zero non-JSON bytes)', async () => {
    const entryPath = path.resolve('packages/mcp-gateway/src/index.ts');
    const child = spawn('npx', ['tsx', entryPath], {
      stdio: ['pipe', 'pipe', 'pipe'],
      shell: true,
      env: process.env,
    });

    const stdoutLines: string[] = [];
    const stderrLines: string[] = [];

    const rlStdout = readline.createInterface({ input: child.stdout });
    const rlStderr = readline.createInterface({ input: child.stderr });

    rlStdout.on('line', (line) => {
      if (line.trim()) stdoutLines.push(line.trim());
    });

    rlStderr.on('line', (line) => {
      if (line.trim()) stderrLines.push(line.trim());
    });

    // Helper to send JSON-RPC message
    const send = (msg: Record<string, unknown>) => {
      child.stdin.write(JSON.stringify(msg) + '\n');
    };

    // 1. Send MCP Initialize handshake
    send({
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: {
        protocolVersion: '2024-11-05',
        capabilities: {},
        clientInfo: { name: 'claude-code-test-harness', version: '1.0.0' },
      },
    });

    // Wait for response
    await new Promise((r) => setTimeout(r, 600));

    // 2. Send initialized notification
    send({
      jsonrpc: '2.0',
      method: 'notifications/initialized',
    });

    // 3. Request tools/list
    send({
      jsonrpc: '2.0',
      id: 2,
      method: 'tools/list',
      params: {},
    });

    // 4. Request tools/call for list_capabilities
    send({
      jsonrpc: '2.0',
      id: 3,
      method: 'tools/call',
      params: {
        name: 'list_capabilities',
        arguments: {},
      },
    });

    await new Promise((r) => setTimeout(r, 800));

    // Close child process
    child.stdin.end();
    child.kill();
    await new Promise((resolve) => child.on('close', resolve));

    // Assertions:
    assert.ok(stdoutLines.length >= 3, `Expected at least 3 stdout responses, got ${stdoutLines.length}`);

    // Purity Assertion: EVERY line on stdout MUST parse as valid JSON
    for (const line of stdoutLines) {
      assert.doesNotThrow(() => {
        JSON.parse(line);
      }, `Stdout line must be pure JSON, received: ${line}`);
    }

    // Verify initialize response
    const initResp = JSON.parse(stdoutLines[0]!);
    assert.equal(initResp.id, 1);
    assert.equal(initResp.result.serverInfo.name, 'acl-wallet-guard');

    // Verify tools/list response
    const listResp = JSON.parse(stdoutLines[1]!);
    assert.equal(listResp.id, 2);
    const toolNames = listResp.result.tools.map((t: any) => t.name);
    assert.ok(toolNames.includes('list_capabilities'));
    assert.ok(toolNames.includes('prepare_transfer'));

    // Verify tools/call response
    const callResp = JSON.parse(stdoutLines[2]!);
    assert.equal(callResp.id, 3);
    const parsedText = JSON.parse(callResp.result.content[0].text);
    assert.ok(Array.isArray(parsedText.chains));
    assert.ok(!('per_tx' in parsedText), 'Privacy: spending limits must not be present');

    // Verify stderr received diagnostic logs
    assert.ok(stderrLines.some((l) => l.includes('[ACL MCP Gateway]')));
  });
});
