'use strict';

const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const {
  parseHealth,
  parseDockerHost,
  resolveDockerConfig,
  findGluetunContainer,
  isAttachedToGluetun,
  sortContainers,
  getConnectedContainers,
} = require('../src/docker');
const {
  GLUETUN_ID,
  mockContainers,
  startMockDocker,
  closeServer,
  tempSocketPath,
} = require('../test-support/helpers');

describe('docker helpers', () => {
  it('parses health from Docker status text', () => {
    assert.equal(parseHealth('Up 3 days (healthy)'), 'healthy');
    assert.equal(parseHealth('Up 2 days (unhealthy)'), 'unhealthy');
    assert.equal(parseHealth('Up 1 day (health: starting)'), 'starting');
    assert.equal(parseHealth('Up 2 days'), 'none');
    assert.equal(parseHealth('Exited (0) 2 hours ago'), 'none');
  });

  it('parses DOCKER_HOST variants', () => {
    assert.deepEqual(parseDockerHost('http://proxy:2375'), { type: 'http', hostname: 'proxy', port: 2375 });
    assert.deepEqual(parseDockerHost('tcp://proxy:2375'), { type: 'http', hostname: 'proxy', port: 2375 });
    assert.deepEqual(parseDockerHost('https://proxy:2376'), { type: 'https', hostname: 'proxy', port: 2376 });
    assert.deepEqual(parseDockerHost('unix:///var/run/docker.sock'), { type: 'unix', socketPath: '/var/run/docker.sock' });
    assert.deepEqual(parseDockerHost('/var/run/docker.sock'), { type: 'unix', socketPath: '/var/run/docker.sock' });
  });

  it('disables Docker when DOCKER_ENABLED=false', () => {
    const config = resolveDockerConfig({ DOCKER_ENABLED: 'false', DOCKER_HOST: 'http://127.0.0.1:2375' });
    assert.equal(config.enabled, false);
  });

  it('falls back to disabled when no host and socket is missing', () => {
    const config = resolveDockerConfig({ DOCKER_HOST: '' });
    if (!fs.existsSync('/var/run/docker.sock')) {
      assert.equal(config.enabled, false);
    }
  });

  it('matches attached containers by full id, short id, and name', () => {
    const containers = mockContainers();
    const gluetun = findGluetunContainer(containers, 'gluetunvpn');
    assert.ok(gluetun);
    assert.equal(gluetun.Id, GLUETUN_ID);

    const attached = containers.filter((c) => isAttachedToGluetun(c, gluetun));
    const names = attached.map((c) => c.Names[0].replace(/^\//, '')).sort();
    assert.deepEqual(names, ['bazarr', 'jackett', 'prowlarr', 'qbittorrent', 'radarr', 'sabnzbd', 'sonarr']);
  });

  it('sorts running containers first, then alphabetically', () => {
    const sorted = sortContainers([
      { name: 'zeta', state: 'exited' },
      { name: 'beta', state: 'running' },
      { name: 'alpha', state: 'running' },
      { name: 'mu', state: 'paused' },
    ]);
    assert.deepEqual(sorted.map((c) => c.name), ['alpha', 'beta', 'mu', 'zeta']);
  });
});

describe('docker client transports', () => {
  let tcp;
  let unix;
  let socketPath;

  before(async () => {
    tcp = await startMockDocker();
    socketPath = tempSocketPath();
    unix = await startMockDocker({ socketPath });
  });

  after(async () => {
    await closeServer(tcp.server);
    await closeServer(unix.server);
    try { fs.unlinkSync(socketPath); } catch (_) {}
  });

  it('lists connected containers over TCP DOCKER_HOST', async () => {
    const result = await getConnectedContainers('GluetunVPN', {
      DOCKER_HOST: tcp.host,
    });
    assert.equal(result.enabled, true);
    assert.equal(result.available, true);
    assert.equal(result.gluetunContainer.name, 'GluetunVPN');
    assert.equal(result.summary.total, 7);
    assert.equal(result.summary.running, 5);
    assert.equal(result.summary.stopped, 2);
    assert.deepEqual(
      result.containers.map((c) => c.name),
      ['prowlarr', 'qbittorrent', 'radarr', 'sabnzbd', 'sonarr', 'bazarr', 'jackett']
    );
    assert.equal(result.containers.find((c) => c.name === 'qbittorrent').health, 'healthy');
    assert.equal(result.containers.find((c) => c.name === 'sonarr').health, 'unhealthy');
    assert.equal(result.containers.find((c) => c.name === 'radarr').health, 'none');
    assert.equal(result.containers.find((c) => c.name === 'sabnzbd').health, 'starting');
    assert.equal(result.containers[0].id.length, 12);
  });

  it('lists connected containers over a Unix socket', async () => {
    const result = await getConnectedContainers('GluetunVPN', {
      DOCKER_HOST: unix.host,
    });
    assert.equal(result.available, true);
    assert.equal(result.summary.running, 5);
    assert.equal(result.summary.stopped, 2);
  });

  it('degrades gracefully when the Docker proxy is unreachable', async () => {
    const result = await getConnectedContainers('GluetunVPN', {
      DOCKER_HOST: 'http://127.0.0.1:1',
    });
    assert.equal(result.enabled, true);
    assert.equal(result.available, false);
    assert.equal(result.error, 'Docker API unavailable');
    assert.equal(result.containers.length, 0);
  });

  it('degrades gracefully when the Docker proxy returns 403', async () => {
    const denied = await startMockDocker({ statusCode: 403 });
    try {
      const result = await getConnectedContainers('GluetunVPN', {
        DOCKER_HOST: denied.host,
      });
      assert.equal(result.enabled, true);
      assert.equal(result.available, false);
      assert.equal(result.error, 'Docker API unavailable');
    } finally {
      await closeServer(denied.server);
    }
  });
});
