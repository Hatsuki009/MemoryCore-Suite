import { readFile } from 'node:fs/promises';
import { createSuiteServiceController } from '../memorycore/src/service-control.mjs';

const USAGE = [
  'Usage: node bin/suite-control.mjs [--json] [--manifest FILE] <action> [service-id]',
  'Actions: status, start, stop, restart, start-all, stop-all, restart-all',
  '',
  'One-shot commands exit after completion and never listen on a port.',
  'Run from MemoryCore-Suite, for example:',
  '  npm run service -- status',
  '  npm run service -- start memorycore',
].join('\n');

const ACTIONS = new Set([
  'status',
  'start',
  'stop',
  'restart',
  'start-all',
  'stop-all',
  'restart-all',
]);

function parseArguments(argv) {
  let json = false;
  let manifest = null;
  let help = false;
  const positional = [];
  for (let index = 0; index < argv.length; index += 1) {
    const token = argv[index];
    if (token === '--json') json = true;
    else if (token === '--help' || token === '-h') help = true;
    else if (token === '--manifest') {
      manifest = argv[index + 1];
      index += 1;
      if (!manifest) throw new Error('--manifest requires a file path');
    } else if (token.startsWith('--')) {
      throw new Error(`Unknown option: ${token}`);
    } else {
      positional.push(token);
    }
  }
  const action = positional[0] || 'status';
  const serviceId = positional[1] || null;
  if (!ACTIONS.has(action)) throw new Error(`Unknown action: ${action}`);
  return { action, serviceId, json, manifest, help };
}

async function loadManifest(manifestPath) {
  const parsed = JSON.parse(await readFile(manifestPath, 'utf8'));
  const services = Array.isArray(parsed) ? parsed : parsed.services;
  if (!Array.isArray(services)) throw new Error('Manifest must be an array or have a services array');
  return services;
}

function formatLine(result) {
  const target = result.serviceId || 'all';
  const port = result.port ? `:${result.port}` : '';
  const pid = result.pid ? ` PID ${result.pid}` : '';
  return `${target}${port}${pid} ${result.state}`;
}

function printHuman(result) {
  if (Array.isArray(result.services)) {
    for (const item of result.services) {
      const state = item.running ? `running${item.pid ? ` PID ${item.pid}` : ''}` : 'stopped';
      const self = item.self ? ' [current Studio]' : '';
      console.log(`${item.id} 127.0.0.1:${item.port} ${state}${self}`);
    }
    return;
  }
  if (Array.isArray(result.results)) {
    for (const item of result.results) console.log(formatLine(item));
    return;
  }
  console.log(formatLine(result));
  if (result.message) console.log(result.message);
}

async function main() {
  const parsed = parseArguments(process.argv.slice(2));
  if (parsed.help) {
    console.log(USAGE);
    return;
  }
  if (['start', 'stop', 'restart'].includes(parsed.action) && !parsed.serviceId) {
    throw new Error(`${parsed.action} requires a service id`);
  }
  const services = parsed.manifest ? await loadManifest(parsed.manifest) : undefined;
  const controller = createSuiteServiceController(services ? { services } : {});
  const result = await controller.run(parsed.action, parsed.serviceId, {
    protectedPid: process.pid,
  });
  if (parsed.json) console.log(JSON.stringify(result, null, 2));
  else printHuman(result);
  if (!result.ok) process.exitCode = 1;
}

main().catch((error) => {
  console.error(error?.message || String(error));
  process.exitCode = 2;
});
