'use strict';

const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const {
  startMockGluetun,
  startMockDocker,
  closeServer,
  tempSocketPath,
  startWebui,
  stopChild,
  fetchJson,
} = require('../test-support/helpers');

describe('HTTP API', () => {
  let gluetun;
  let docker;
  let unix;
  let socketPath;
  let webui;
  let webuiUnix;
  let webuiDisabled;
  let webuiDown;
  let webuiNoHost;
  const port = 3100 + Math.floor(Math.random() * 200);
  const unixPort = port + 1;
  const disabledPort = port + 2;
  const downPort = port + 3;
  const noHostPort = port + 4;

  before(async () => {
    gluetun = await startMockGluetun();
    docker = await startMockDocker();
    socketPath = tempSocketPath();
    unix = await startMockDocker({ socketPath });

    webui = await startWebui({
      PORT: String(port),
      GLUETUN_CONTROL_URL: gluetun.url,
      GLUETUN_NAME: 'GluetunVPN',
      DOCKER_HOST: docker.host,
    });
    webuiUnix = await startWebui({
      PORT: String(unixPort),
      GLUETUN_CONTROL_URL: gluetun.url,
      GLUETUN_NAME: 'GluetunVPN',
      DOCKER_HOST: unix.host,
    });
    webuiDisabled = await startWebui({
      PORT: String(disabledPort),
      GLUETUN_CONTROL_URL: gluetun.url,
      GLUETUN_NAME: 'GluetunVPN',
      DOCKER_ENABLED: 'false',
    });
    webuiDown = await startWebui({
      PORT: String(downPort),
      GLUETUN_CONTROL_URL: gluetun.url,
      GLUETUN_NAME: 'GluetunVPN',
      DOCKER_HOST: 'http://127.0.0.1:1',
    });
    webuiNoHost = await startWebui({
      PORT: String(noHostPort),
      GLUETUN_CONTROL_URL: gluetun.url,
      GLUETUN_NAME: 'GluetunVPN',
      DOCKER_HOST: '',
    });
  });

  after(async () => {
    await Promise.all([
      stopChild(webui),
      stopChild(webuiUnix),
      stopChild(webuiDisabled),
      stopChild(webuiDown),
      stopChild(webuiNoHost),
    ]);
    await closeServer(gluetun.server);
    await closeServer(docker.server);
    await closeServer(unix.server);
    try { fs.unlinkSync(socketPath); } catch (_) {}
  });

  it('GET /api/health returns Gluetun health', async () => {
    const { status, body } = await fetchJson(`http://127.0.0.1:${port}/api/health`);
    assert.equal(status, 200);
    assert.equal(body.ok, true);
    assert.equal(body.vpnStatus.ok, true);
    assert.equal(body.vpnStatus.data.status, 'running');
  });

  it('GET /api/1/containers returns 5 running and 2 stopped containers over TCP', async () => {
    const { status, body } = await fetchJson(`http://127.0.0.1:${port}/api/1/containers`);
    assert.equal(status, 200);
    assert.equal(body.ok, true);
    assert.equal(body.enabled, true);
    assert.equal(body.available, true);
    assert.equal(body.summary.running, 5);
    assert.equal(body.summary.stopped, 2);
    assert.equal(body.containers.length, 7);
    assert.equal(body.gluetunContainer.name, 'GluetunVPN');
  });

  it('GET /api/containers works over a Unix socket DOCKER_HOST', async () => {
    const { status, body } = await fetchJson(`http://127.0.0.1:${unixPort}/api/containers`);
    assert.equal(status, 200);
    assert.equal(body.enabled, true);
    assert.equal(body.available, true);
    assert.equal(body.summary.total, 7);
  });

  it('hides Docker data when DOCKER_ENABLED=false', async () => {
    const { status, body } = await fetchJson(`http://127.0.0.1:${disabledPort}/api/1/containers`);
    assert.equal(status, 200);
    assert.equal(body.enabled, false);
    assert.equal(body.available, false);
    assert.equal(body.containers.length, 0);
    assert.equal(body.error, undefined);
  });

  it('degrades gracefully when DOCKER_HOST is unset', async () => {
    const { status, body } = await fetchJson(`http://127.0.0.1:${noHostPort}/api/1/containers`);
    assert.equal(status, 200);
    if (!fs.existsSync('/var/run/docker.sock')) {
      assert.equal(body.enabled, false);
      assert.equal(body.available, false);
      assert.equal(body.containers.length, 0);
    } else {
      assert.equal(typeof body.enabled, 'boolean');
    }
  });

  it('does not fail the UI API when the Docker proxy is down', async () => {
    const health = await fetchJson(`http://127.0.0.1:${downPort}/api/health`);
    assert.equal(health.status, 200);
    assert.equal(health.body.ok, true);

    const containers = await fetchJson(`http://127.0.0.1:${downPort}/api/1/containers`);
    assert.equal(containers.status, 200);
    assert.equal(containers.body.enabled, true);
    assert.equal(containers.body.available, false);
    assert.equal(containers.body.error, 'Docker API unavailable');
  });
});
