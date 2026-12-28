'use strict';

const http = require('http');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');

const GLUETUN_ID = 'aaaaaaaaaaaabbbbbbbbbbbbccccccccccccddddddddddddeeeeeeeeeeeeffff';
const OTHER_ID = 'ffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff';

function padId(prefix) {
  return (prefix + '0'.repeat(64)).slice(0, 64);
}

function mockContainers() {
  const gluetunId = GLUETUN_ID;
  const shortId = gluetunId.slice(0, 12);

  return [
    {
      Id: gluetunId,
      Names: ['/GluetunVPN'],
      Image: 'qmcgaw/gluetun:latest',
      State: 'running',
      Status: 'Up 3 days (healthy)',
      HostConfig: { NetworkMode: 'bridge' },
    },
    {
      Id: padId('111111111111'),
      Names: ['/qbittorrent'],
      Image: 'linuxserver/qbittorrent:latest',
      State: 'running',
      Status: 'Up 3 days (healthy)',
      HostConfig: { NetworkMode: `container:${gluetunId}` },
    },
    {
      Id: padId('222222222222'),
      Names: ['/sonarr'],
      Image: 'linuxserver/sonarr:latest',
      State: 'running',
      Status: 'Up 2 days (unhealthy)',
      HostConfig: { NetworkMode: `container:${shortId}` },
    },
    {
      Id: padId('333333333333'),
      Names: ['/radarr'],
      Image: 'linuxserver/radarr:latest',
      State: 'running',
      Status: 'Up 2 days',
      HostConfig: { NetworkMode: 'container:GluetunVPN' },
    },
    {
      Id: padId('444444444444'),
      Names: ['/prowlarr'],
      Image: 'linuxserver/prowlarr:latest',
      State: 'running',
      Status: 'Up 5 hours (healthy)',
      HostConfig: { NetworkMode: `container:${gluetunId}` },
    },
    {
      Id: padId('555555555555'),
      Names: ['/sabnzbd'],
      Image: 'linuxserver/sabnzbd:latest',
      State: 'running',
      Status: 'Up 1 day (health: starting)',
      HostConfig: { NetworkMode: `CONTAINER:${shortId}` },
    },
    {
      Id: padId('666666666666'),
      Names: ['/jackett'],
      Image: 'linuxserver/jackett:latest',
      State: 'exited',
      Status: 'Exited (0) 2 hours ago',
      HostConfig: { NetworkMode: 'container:gluetunvpn' },
    },
    {
      Id: padId('777777777777'),
      Names: ['/bazarr'],
      Image: 'linuxserver/bazarr:latest',
      State: 'exited',
      Status: 'Exited (137) 10 minutes ago',
      HostConfig: { NetworkMode: `container:${gluetunId}` },
    },
    {
      Id: OTHER_ID,
      Names: ['/unrelated'],
      Image: 'nginx:latest',
      State: 'running',
      Status: 'Up 10 days',
      HostConfig: { NetworkMode: 'bridge' },
    },
  ];
}

function listen(server, options) {
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(options, () => {
      server.removeListener('error', reject);
      resolve(server.address());
    });
  });
}

function closeServer(server) {
  return new Promise((resolve) => {
    if (!server) return resolve();
    server.close(() => resolve());
  });
}

async function startMockGluetun() {
  const server = http.createServer((req, res) => {
    const routes = {
      '/v1/vpn/status': { status: 'running' },
      '/v1/publicip/ip': {
        public_ip: '203.0.113.10',
        country: 'Netherlands',
        city: 'Amsterdam',
        org: 'Example VPN',
        hostname: 'nl-ams-wg-001',
      },
      '/v1/portforward': { port: 51413 },
      '/v1/dns/status': { status: 'running' },
      '/v1/vpn/settings': {
        type: 'wireguard',
        provider: { name: 'mullvad', server_selection: { hostnames: ['nl-ams-wg-001'] } },
      },
    };
    const payload = routes[req.url];
    if (!payload) {
      res.writeHead(404, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'not found' }));
      return;
    }
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(payload));
  });
  const address = await listen(server, { host: '127.0.0.1', port: 0 });
  return { server, url: `http://127.0.0.1:${address.port}` };
}

async function startMockDocker({ socketPath = null, statusCode = 200, containers = mockContainers() } = {}) {
  const handler = (req, res) => {
    if (req.method !== 'GET' || !req.url.startsWith('/containers/json')) {
      res.writeHead(404, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ message: 'not found' }));
      return;
    }
    if (statusCode !== 200) {
      res.writeHead(statusCode, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ message: 'denied' }));
      return;
    }
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(containers));
  };

  const server = http.createServer(handler);
  if (socketPath) {
    try { fs.unlinkSync(socketPath); } catch (_) {}
    await listen(server, socketPath);
    return { server, socketPath, host: `unix://${socketPath}` };
  }

  const address = await listen(server, { host: '127.0.0.1', port: 0 });
  return { server, port: address.port, host: `http://127.0.0.1:${address.port}` };
}

function tempSocketPath() {
  return path.join(os.tmpdir(), `gluetun-webui-docker-${process.pid}-${Date.now()}.sock`);
}

function waitForOutput(child, pattern, timeoutMs = 8000) {
  return new Promise((resolve, reject) => {
    let buf = '';
    const timer = setTimeout(() => {
      cleanup();
      reject(new Error(`Timed out waiting for ${pattern}. Output: ${buf}`));
    }, timeoutMs);

    function onData(chunk) {
      buf += chunk.toString();
      if (pattern.test(buf)) {
        cleanup();
        resolve(buf);
      }
    }
    function onExit(code) {
      cleanup();
      reject(new Error(`Process exited with ${code}. Output: ${buf}`));
    }
    function cleanup() {
      clearTimeout(timer);
      child.stdout.off('data', onData);
      child.stderr.off('data', onData);
      child.off('exit', onExit);
    }
    child.stdout.on('data', onData);
    child.stderr.on('data', onData);
    child.on('exit', onExit);
  });
}

async function startWebui(env) {
  const child = spawn(process.execPath, ['src/server.js'], {
    cwd: path.join(__dirname, '..'),
    env: { ...process.env, ...env },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  await waitForOutput(child, /Gluetun Web UI running on port/);
  return child;
}

function stopChild(child) {
  return new Promise((resolve) => {
    if (!child || child.exitCode !== null) return resolve();
    child.once('exit', () => resolve());
    child.kill('SIGTERM');
    setTimeout(() => {
      if (child.exitCode === null) child.kill('SIGKILL');
    }, 2000);
  });
}

async function fetchJson(url) {
  const res = await fetch(url);
  const body = await res.json();
  return { status: res.status, body };
}

module.exports = {
  GLUETUN_ID,
  mockContainers,
  startMockGluetun,
  startMockDocker,
  closeServer,
  tempSocketPath,
  startWebui,
  stopChild,
  fetchJson,
};
