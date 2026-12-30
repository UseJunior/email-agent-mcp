#!/usr/bin/env node
// Isolated runtime smoke test — packs all workspace packages as local tarballs,
// installs in a temp directory, and verifies the canonical tool identities.

import { execSync } from 'node:child_process';
import { mkdtempSync, rmSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { spawn, execFileSync } from 'node:child_process';
import { EMAIL_ACTIONS } from '../packages/email-core/dist/index.js';
import { converterContractError, toolContractError } from './isolated-runtime-contract.mjs';

// Registry actions plus the two transport-level diagnostic tools. A build is
// already required before packing; consume that same canonical registry.
const EXPECTED_TOOL_NAMES = [...EMAIL_ACTIONS.map(action => action.name), 'get_mailbox_status', 'list_mailboxes'];
const PACKAGES = [
  'email-core',
  'provider-microsoft',
  'provider-gmail',
  'email-mcp',
  'email-agent-mcp',
  'email-agent-mcp-scoped',
];

async function main() {
  const repoRoot = process.cwd();
  const tmpDir = mkdtempSync(join(tmpdir(), 'agent-email-smoke-'));

  try {
    console.error(`[smoke] Packing workspace packages into ${tmpDir}...`);

    // Pack all workspace packages
    const tarballs = [];
    for (const pkg of PACKAGES) {
      const pkgDir = join(repoRoot, 'packages', pkg);
      const output = execSync('npm pack --json', { cwd: pkgDir, encoding: 'utf-8' });
      const [info] = JSON.parse(output);
      const tarball = join(pkgDir, info.filename);
      tarballs.push(tarball);
      console.error(`[smoke] Packed ${info.name}@${info.version} (${info.filename})`);
    }

    // Initialize an isolated project and install from tarballs
    console.error('[smoke] Installing tarballs in isolated temp directory...');
    execSync('npm init -y', { cwd: tmpDir, stdio: 'pipe' });
    execSync(`npm install --no-audit --no-fund ${tarballs.join(' ')}`, {
      cwd: tmpDir,
      stdio: 'pipe',
      timeout: 120000,
    });

    // Exercise both distribution package entry points directly. Invoking the
    // package-local bins avoids npm's single .bin symlink collision when both
    // compatibility names are intentionally installed together.
    const distributions = [
      {
        label: 'email-agent-mcp',
        serverBin: join(tmpDir, 'node_modules', 'email-agent-mcp', 'bin', 'email-agent-mcp.js'),
      },
      {
        label: '@usejunior/email-agent-mcp',
        serverBin: join(tmpDir, 'node_modules', '@usejunior', 'email-agent-mcp', 'bin', 'email-agent-mcp.js'),
      },
    ];
    for (const distribution of distributions) {
      console.error(`[smoke] Starting ${distribution.label} MCP server...`);
      const result = await testMcpServer(tmpDir, distribution.serverBin);
      if (!result.success) {
        console.error(`[smoke] FAIL (${distribution.label}): ${result.error}`);
        process.exit(1);
      }
      console.error(
        `[smoke] PASS (${distribution.label}): MCP server responded with ${result.toolCount} tools`,
      );
    }

    // The repository's root override gives it a single node-html-parser. An
    // installed copy has no override, so check there which parser email-core
    // resolves and that HTML conversion works with that layout.
    console.error('[smoke] Checking HTML conversion in the installed layout...');
    const report = runConverterCheck(tmpDir);
    console.error(
      `[smoke] node-html-parser: email-core resolves ${report.parserVersion}, `
        + `node-html-markdown resolves ${report.markdownParserVersion}`,
    );
    const converterError = converterContractError(report);
    if (!converterError) {
      console.error(`[smoke] PASS (HTML conversion): ${report.conversions.length} conversions as expected`);
    }

    // Clean up tarballs
    for (const pkg of PACKAGES) {
      const pkgDir = join(repoRoot, 'packages', pkg);
      const files = execSync('ls *.tgz 2>/dev/null || true', { cwd: pkgDir, encoding: 'utf-8' }).trim();
      if (files) {
        for (const f of files.split('\n')) {
          rmSync(join(pkgDir, f), { force: true });
        }
      }
    }

    // Reported after the cleanup above, and thrown so the temp directory is removed too.
    if (converterError) throw new Error(`FAIL (HTML conversion): ${converterError}`);
  } finally {
    rmSync(tmpDir, { recursive: true, force: true });
    console.error('[smoke] Cleaned up temp directory');
  }
}

// Runs inside the installed project so that bare specifiers resolve the way
// they do for someone who installed the published packages. Made-up HTML only.
const CONVERTER_CHECK_SOURCE = String.raw`
import { createRequire } from 'node:module';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { htmlToMarkdown } from '@usejunior/email-core';

function versionResolvedBy(resolver, name) {
  let dir = dirname(resolver.resolve(name));
  for (;;) {
    try {
      const pkg = JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8'));
      if (pkg.name === name) return pkg.version;
    } catch {
      // No package.json at this level; keep walking up.
    }
    const parent = dirname(dir);
    if (parent === dir) return 'unknown';
    dir = parent;
  }
}

const coreRequire = createRequire(join(process.cwd(), 'node_modules', '@usejunior', 'email-core', 'package.json'));
const markdownRequire = createRequire(coreRequire.resolve('node-html-markdown'));

const repeats = 5000;
// Names match EXPECTED_CONVERSIONS in isolated-runtime-contract.mjs, which holds the expected output.
const cases = [
  ['ordinary', '<h2>Agenda</h2><p>See <b>notes</b></p>'],
  ['deeply nested, closed', '<div><table><tr><td>'.repeat(repeats) + 'deep text' + '</td></tr></table></div>'.repeat(repeats)],
  ['deeply nested, never closed', '<div><span><b>'.repeat(repeats) + 'deep text'],
];
const conversions = cases.map(([name, html]) => {
  const started = performance.now();
  let output;
  try {
    output = htmlToMarkdown(html);
  } catch (err) {
    output = 'threw ' + (err instanceof Error ? err.name : String(err));
  }
  return { name, output, elapsedMs: Math.round(performance.now() - started) };
});

console.log(JSON.stringify({
  parserVersion: versionResolvedBy(coreRequire, 'node-html-parser'),
  markdownParserVersion: versionResolvedBy(markdownRequire, 'node-html-parser'),
  conversions,
}));
`;

function runConverterCheck(installDir) {
  const scriptPath = join(installDir, 'converter-check.mjs');
  writeFileSync(scriptPath, CONVERTER_CHECK_SOURCE);
  const stdout = execFileSync(process.execPath, [scriptPath], {
    cwd: installDir,
    encoding: 'utf-8',
    timeout: 60000,
  });
  return JSON.parse(stdout);
}

function testMcpServer(installDir, serverBin) {
  return new Promise((resolve) => {
    const proc = spawn(serverBin, ['serve'], {
      cwd: installDir,
      stdio: ['pipe', 'pipe', 'pipe'],
      env: { ...process.env, EMAIL_AGENT_MCP_HOME: join(installDir, '.email-agent-mcp') },
    });

    let stdout = '';
    let stderr = '';
    const timeout = setTimeout(() => {
      proc.kill();
      resolve({ success: false, error: 'Timeout waiting for MCP response' });
    }, 15000);

    proc.stdout.on('data', (data) => {
      stdout += data.toString();

      // Check if we got a response to tools/list
      try {
        // JSON-RPC responses are newline-delimited
        for (const line of stdout.split('\n')) {
          if (!line.trim()) continue;
          const msg = JSON.parse(line);
          if (msg.id === 2 && msg.result?.tools) {
            clearTimeout(timeout);
            proc.kill();
            const toolCount = msg.result.tools.length;
            const error = toolContractError(msg.result.tools, EXPECTED_TOOL_NAMES);
            if (!error) {
              resolve({ success: true, toolCount });
            } else {
              resolve({ success: false, error });
            }
            return;
          }
        }
      } catch {
        // Not complete JSON yet — keep reading
      }
    });

    proc.stderr.on('data', (data) => {
      stderr += data.toString();
    });

    proc.on('error', (err) => {
      clearTimeout(timeout);
      resolve({ success: false, error: `Failed to start: ${err.message}` });
    });

    proc.on('close', (code) => {
      clearTimeout(timeout);
      if (code !== null && code !== 0) {
        resolve({ success: false, error: `Process exited with code ${code}: ${stderr}` });
      }
    });

    // Send MCP initialize request
    const initRequest = JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: {
        protocolVersion: '2024-11-05',
        capabilities: {},
        clientInfo: { name: 'smoke-test', version: '1.0.0' },
      },
    }) + '\n';

    // Wait a moment for server to start, then send requests
    setTimeout(() => {
      proc.stdin.write(initRequest);

      // After init, wait for response then send tools/list
      setTimeout(() => {
        const toolsRequest = JSON.stringify({
          jsonrpc: '2.0',
          id: 2,
          method: 'tools/list',
          params: {},
        }) + '\n';
        proc.stdin.write(toolsRequest);
      }, 2000);
    }, 1000);
  });
}

main().catch((err) => {
  console.error(`[smoke] Fatal: ${err.message}`);
  process.exit(1);
});
