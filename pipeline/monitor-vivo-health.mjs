#!/usr/bin/env node
/**
 * monitor-vivo-health.mjs — Monitor VIVO pipeline component health
 *
 * Checks:
 * 1. KG endpoint availability (http://127.0.0.1:4876/vivo/editorial-context)
 * 2. GPU server availability (https://0e4b-193-153-1-210.ngrok-free.app)
 * 3. n8n workflow status
 * 4. Logs health metrics to monitoring system
 */

import https from 'node:https';
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const WORKSPACE = path.resolve(__dirname, '..');
const DATA_DIR = path.join(WORKSPACE, 'data');
const MONITOR_LOG = path.join(DATA_DIR, 'vivo-health-monitor.log');

// Ensure data dir exists
if (!fs.existsSync(DATA_DIR)) fs.mkdirSync(DATA_DIR, { recursive: true });

const ENDPOINTS = {
  kg: {
    url: 'http://127.0.0.1:4876/vivo/editorial-context',
    name: 'KG Editorial Context',
    protocol: 'http'
  },
  gpu: {
    url: 'https://0e4b-193-153-1-210.ngrok-free.app/health',
    name: 'GPU Video Server',
    protocol: 'https'
  }
};

const N8N_API = 'http://72.60.70.221:5678/api/v1/workflows/wEBu6ejfjCanHlCP';

async function checkEndpoint(key, endpoint) {
  return new Promise((resolve) => {
    const protocol = endpoint.protocol === 'https' ? https : http;
    const timeout = setTimeout(() => {
      resolve({ key, name: endpoint.name, status: 'timeout', code: null, error: 'Timeout after 5s' });
    }, 5000);

    const req = protocol.get(endpoint.url, { timeout: 5000 }, (res) => {
      clearTimeout(timeout);
      resolve({
        key,
        name: endpoint.name,
        status: res.statusCode < 400 ? 'ok' : 'degraded',
        code: res.statusCode,
        error: null
      });
    });

    req.on('error', (err) => {
      clearTimeout(timeout);
      resolve({
        key,
        name: endpoint.name,
        status: 'down',
        code: null,
        error: err.message
      });
    });
  });
}

async function checkN8nWorkflow() {
  return new Promise((resolve) => {
    const timeout = setTimeout(() => {
      resolve({ name: 'n8n Workflow', status: 'timeout', active: null });
    }, 5000);

    http.get(N8N_API, { timeout: 5000 }, (res) => {
      let data = '';
      res.on('data', chunk => { data += chunk; });
      res.on('end', () => {
        clearTimeout(timeout);
        try {
          const json = JSON.parse(data);
          resolve({
            name: 'n8n Daily Briefing Workflow',
            status: json.active === true ? 'ok' : 'degraded',
            active: json.active
          });
        } catch (e) {
          resolve({ name: 'n8n Workflow', status: 'error', active: null });
        }
      });
    }).on('error', (err) => {
      clearTimeout(timeout);
      resolve({ name: 'n8n Workflow', status: 'down', active: null, error: err.message });
    });
  });
}

async function main() {
  console.log(`[${new Date().toISOString()}] VIVO Health Check Starting...`);

  // Check all endpoints
  const checks = await Promise.all([
    checkEndpoint('kg', ENDPOINTS.kg),
    checkEndpoint('gpu', ENDPOINTS.gpu),
    checkN8nWorkflow()
  ]);

  // Build report
  const report = {
    timestamp: new Date().toISOString(),
    checks: checks,
    summary: {
      total: checks.length,
      ok: checks.filter(c => c.status === 'ok').length,
      degraded: checks.filter(c => c.status === 'degraded').length,
      down: checks.filter(c => c.status === 'down').length,
      timeout: checks.filter(c => c.status === 'timeout').length
    }
  };

  // Log results
  let logMessage = `[${report.timestamp}] Health Check Results:\n`;
  checks.forEach(c => {
    const statusEmoji = {
      'ok': '✅',
      'degraded': '⚠️ ',
      'down': '❌',
      'timeout': '⏱️ ',
      'error': '❌'
    }[c.status] || '❓';

    logMessage += `  ${statusEmoji} ${c.name}: ${c.status}`;
    if (c.code) logMessage += ` (${c.code})`;
    if (c.error) logMessage += ` - ${c.error}`;
    logMessage += '\n';
  });

  logMessage += `\nSummary: ${report.summary.ok} OK, ${report.summary.degraded} degraded, ${report.summary.down} down, ${report.summary.timeout} timeout\n`;

  // Append to log
  fs.appendFileSync(MONITOR_LOG, logMessage + '\n', 'utf8');

  // Also save JSON report for dashboard
  const jsonReport = path.join(DATA_DIR, 'vivo-health-latest.json');
  fs.writeFileSync(jsonReport, JSON.stringify(report, null, 2), 'utf8');

  // Alert if any critical services are down
  if (report.summary.down > 0 || report.summary.timeout > 0) {
    const downServices = checks
      .filter(c => ['down', 'timeout'].includes(c.status))
      .map(c => c.name)
      .join(', ');

    console.error(`\n⚠️  ALERT: Critical VIVO services offline: ${downServices}`);
    console.error(`Review: ${jsonReport}`);
  } else {
    console.log('\n✅ All VIVO services operational');
  }

  console.log(`Health log: ${MONITOR_LOG}`);
}

main().catch(err => {
  fs.appendFileSync(MONITOR_LOG, `[${new Date().toISOString()}] ERROR: ${err.message}\n`, 'utf8');
  process.exit(1);
});
