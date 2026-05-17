import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';

const proc = spawn('npx', ['tsx', 'src/index.ts'], {
  cwd: process.cwd(),
  stdio: ['pipe', 'pipe', 'inherit'],
});

const rl = createInterface({ input: proc.stdout });

const requests = [
  { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'smoke', version: '0.0.1' } } },
  { jsonrpc: '2.0', method: 'notifications/initialized', params: {} },
  { jsonrpc: '2.0', id: 2, method: 'tools/list' },
  { jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'ping', arguments: {} } },
];

let received = 0;
const expected = requests.filter((r) => 'id' in r).length;

rl.on('line', (line) => {
  if (!line.trim()) return;
  try {
    const msg = JSON.parse(line);
    if ('id' in msg) {
      console.log(`\n--- response id=${msg.id} ---`);
      console.log(JSON.stringify(msg, null, 2));
      received++;
      if (received === expected) {
        setTimeout(() => {
          proc.kill('SIGTERM');
          process.exit(0);
        }, 200);
      }
    }
  } catch {
    console.log('[non-json stdout]', line);
  }
});

setTimeout(() => {
  console.error('smoke test timed out after 15s');
  proc.kill('SIGTERM');
  process.exit(1);
}, 15000);

for (const req of requests) {
  proc.stdin.write(JSON.stringify(req) + '\n');
}
