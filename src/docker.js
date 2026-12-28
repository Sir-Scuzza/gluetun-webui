'use strict';

const http = require('http');
const https = require('https');
const fs = require('fs');

const DEFAULT_TIMEOUT_MS = 3000;
const DEFAULT_SOCKET = '/var/run/docker.sock';
const MAX_BODY_BYTES = 5 * 1024 * 1024;
const GENERIC_ERROR = 'Docker API unavailable';

function stripContainerName(name) {
  return String(name || '').replace(/^\//, '');
}

function containerNames(container) {
  const names = Array.isArray(container && container.Names) ? container.Names : [];
  return names.map(stripContainerName).filter(Boolean);
}

function parseHealth(status) {
  const text = String(status || '').toLowerCase();
  if (text.includes('(unhealthy)')) return 'unhealthy';
  if (text.includes('(healthy)')) return 'healthy';
  if (text.includes('(health: starting)') || text.includes('(starting)')) return 'starting';
  return 'none';
}

function parseDockerHost(raw) {
  const value = String(raw || '').trim();
  if (!value) return null;

  if (value.startsWith('/') || value.startsWith('unix:')) {
    const socketPath = value.startsWith('unix://')
      ? value.slice('unix://'.length)
      : value.startsWith('unix:')
        ? value.slice('unix:'.length)
        : value;
    if (!socketPath) return null;
    return { type: 'unix', socketPath };
  }

  let urlString = value;
  if (value.startsWith('tcp://')) {
    urlString = `http://${value.slice('tcp://'.length)}`;
  } else if (!/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(value)) {
    urlString = `http://${value}`;
  }

  let parsed;
  try {
    parsed = new URL(urlString);
  } catch (_) {
    return null;
  }

  const protocol = parsed.protocol.replace(':', '');
  if (protocol !== 'http' && protocol !== 'https') return null;
  if (!parsed.hostname) return null;

  const port = parsed.port
    ? Number(parsed.port)
    : protocol === 'https' ? 443 : 2375;

  return {
    type: protocol,
    hostname: parsed.hostname,
    port,
  };
}

function socketReadable(socketPath) {
  try {
    fs.accessSync(socketPath, fs.constants.R_OK);
    return true;
  } catch (_) {
    return false;
  }
}

function resolveDockerConfig(env = process.env) {
  if (String(env.DOCKER_ENABLED || '').toLowerCase() === 'false') {
    return { enabled: false, target: null };
  }

  const host = env.DOCKER_HOST;
  if (host) {
    const target = parseDockerHost(host);
    if (!target) return { enabled: true, target: null, invalid: true };
    return { enabled: true, target };
  }

  if (socketReadable(DEFAULT_SOCKET)) {
    return { enabled: true, target: { type: 'unix', socketPath: DEFAULT_SOCKET } };
  }

  return { enabled: false, target: null };
}

function dockerRequest(target, apiPath, timeoutMs = DEFAULT_TIMEOUT_MS) {
  return new Promise((resolve, reject) => {
    if (!target) {
      reject(new Error('invalid docker target'));
      return;
    }

    const lib = target.type === 'https' ? https : http;
    const opts = {
      method: 'GET',
      path: apiPath,
      timeout: timeoutMs,
      headers: { Accept: 'application/json' },
    };

    if (target.type === 'unix') {
      opts.socketPath = target.socketPath;
    } else {
      opts.hostname = target.hostname;
      opts.port = target.port;
    }

    const req = lib.request(opts, (res) => {
      const chunks = [];
      let size = 0;
      res.on('data', (chunk) => {
        size += chunk.length;
        if (size > MAX_BODY_BYTES) {
          req.destroy();
          reject(new Error('response too large'));
          return;
        }
        chunks.push(chunk);
      });
      res.on('end', () => {
        resolve({
          status: res.statusCode || 0,
          body: Buffer.concat(chunks).toString('utf8'),
        });
      });
    });

    req.on('timeout', () => {
      req.destroy();
      reject(new Error('timeout'));
    });
    req.on('error', () => {
      reject(new Error('request failed'));
    });
    req.end();
  });
}

async function listContainers(target, timeoutMs = DEFAULT_TIMEOUT_MS) {
  const res = await dockerRequest(target, '/containers/json?all=1', timeoutMs);
  if (res.status !== 200) {
    throw new Error('docker api error');
  }
  let data;
  try {
    data = JSON.parse(res.body);
  } catch (_) {
    throw new Error('invalid docker response');
  }
  if (!Array.isArray(data)) {
    throw new Error('invalid docker response');
  }
  return data;
}

function idsMatch(candidate, fullId) {
  const left = String(candidate || '').toLowerCase();
  const right = String(fullId || '').toLowerCase();
  if (!left || !right) return false;
  if (left === right) return true;
  if (left.length >= 12 && right.startsWith(left)) return true;
  if (right.length >= 12 && left.startsWith(right)) return true;
  return false;
}

function findGluetunContainer(containers, targetName) {
  const needle = stripContainerName(targetName).toLowerCase();
  if (!needle) return null;

  return containers.find((container) => {
    const id = String(container.Id || '');
    if (idsMatch(needle, id)) return true;
    return containerNames(container).some((name) => name.toLowerCase() === needle);
  }) || null;
}

function networkModeTarget(mode) {
  const value = String(mode || '');
  if (value.length < 11) return null;
  if (value.slice(0, 10).toLowerCase() !== 'container:') return null;
  return value.slice(10);
}

function isAttachedToGluetun(container, gluetun) {
  if (!container || !gluetun) return false;
  if (String(container.Id || '') === String(gluetun.Id || '')) return false;

  const target = networkModeTarget(container.HostConfig && container.HostConfig.NetworkMode);
  if (!target) return false;

  const needle = stripContainerName(target).toLowerCase();
  if (idsMatch(needle, gluetun.Id)) return true;
  return containerNames(gluetun).some((name) => name.toLowerCase() === needle);
}

function summarizeContainer(container) {
  const names = containerNames(container);
  const status = String(container.Status || '');
  return {
    id: String(container.Id || '').slice(0, 12),
    name: names[0] || String(container.Id || '').slice(0, 12),
    image: String(container.Image || ''),
    state: String(container.State || ''),
    status,
    health: parseHealth(status),
  };
}

function sortContainers(list) {
  return list.slice().sort((a, b) => {
    const aRunning = a.state === 'running' ? 0 : 1;
    const bRunning = b.state === 'running' ? 0 : 1;
    if (aRunning !== bRunning) return aRunning - bRunning;
    return a.name.localeCompare(b.name, undefined, { sensitivity: 'base' });
  });
}

function emptyPayload(enabled) {
  return {
    enabled,
    available: false,
    gluetunContainer: null,
    summary: { total: 0, running: 0, stopped: 0 },
    containers: [],
  };
}

async function getConnectedContainers(targetName, env = process.env) {
  const config = resolveDockerConfig(env);
  if (!config.enabled) {
    return emptyPayload(false);
  }

  if (!config.target) {
    return { ...emptyPayload(true), error: GENERIC_ERROR };
  }

  try {
    const listed = await listContainers(config.target);
    const gluetun = findGluetunContainer(listed, targetName);
    const attached = gluetun
      ? sortContainers(listed.filter((c) => isAttachedToGluetun(c, gluetun)).map(summarizeContainer))
      : [];
    const running = attached.filter((c) => c.state === 'running').length;

    return {
      enabled: true,
      available: true,
      gluetunContainer: gluetun ? summarizeContainer(gluetun) : null,
      summary: {
        total: attached.length,
        running,
        stopped: attached.length - running,
      },
      containers: attached,
    };
  } catch (err) {
    console.error('[docker]', err && err.message ? err.message : 'request failed');
    return { ...emptyPayload(true), error: GENERIC_ERROR };
  }
}

module.exports = {
  DEFAULT_TIMEOUT_MS,
  DEFAULT_SOCKET,
  GENERIC_ERROR,
  parseHealth,
  parseDockerHost,
  resolveDockerConfig,
  listContainers,
  findGluetunContainer,
  isAttachedToGluetun,
  summarizeContainer,
  sortContainers,
  getConnectedContainers,
};
