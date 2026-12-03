// 服务器监控：单次 exec 往返采集，用分隔符切段，避免每条指标一个通道。
// 对应 Finallyshell 的「启用 exec 通道（服务器监控）」。

const SEP = '\n@@SEP@@\n';

const SCRIPT = [
  'hostname 2>/dev/null || cat /proc/sys/kernel/hostname',
  'echo @@SEP@@',
  'cat /proc/loadavg 2>/dev/null',
  'echo @@SEP@@',
  'head -1 /proc/stat 2>/dev/null; sleep 0.25; head -1 /proc/stat 2>/dev/null',
  'echo @@SEP@@',
  'free -b 2>/dev/null | head -2',
  'echo @@SEP@@',
  'df -P -B1 / 2>/dev/null | tail -1',
  'echo @@SEP@@',
  'cat /proc/uptime 2>/dev/null',
  'echo @@SEP@@',
  'uname -r 2>/dev/null; nproc 2>/dev/null',
  'echo @@SEP@@',
  'cat /etc/os-release 2>/dev/null | grep -E "^(PRETTY_NAME)=" ',
].join('; ');

function parseCpu(block) {
  const lines = block.split('\n').filter((l) => l.startsWith('cpu '));
  if (lines.length < 2) return null;
  const read = (l) => l.trim().split(/\s+/).slice(1).map(Number);
  const a = read(lines[0]);
  const b = read(lines[1]);
  const sum = (arr) => arr.reduce((x, y) => x + y, 0);
  const totalA = sum(a);
  const totalB = sum(b);
  const idleA = a[3] + (a[4] || 0);
  const idleB = b[3] + (b[4] || 0);
  const dt = totalB - totalA;
  const di = idleB - idleA;
  if (dt <= 0) return null;
  return Math.max(0, Math.min(100, ((dt - di) / dt) * 100));
}

/**
 * 采集一次监控数据。
 * @param {import('ssh2').Client} client
 * @returns {Promise<object>}
 */
export function collect(client, timeoutMs = 6000) {
  return new Promise((resolve, reject) => {
    let done = false;
    const timer = setTimeout(() => {
      if (done) return;
      done = true;
      reject(new Error('监控采集超时'));
    }, timeoutMs);

    client.exec(SCRIPT, (err, stream) => {
      if (err) {
        clearTimeout(timer);
        if (!done) { done = true; reject(err); }
        return;
      }
      let out = '';
      stream.on('data', (d) => { out += d.toString('utf8'); });
      stream.stderr.on('data', () => {});
      stream.on('close', () => {
        clearTimeout(timer);
        if (done) return;
        done = true;
        try {
          resolve(parse(out));
        } catch (e) {
          reject(e);
        }
      });
    });
  });
}

function parse(raw) {
  const parts = raw.split('@@SEP@@').map((s) => s.trim());
  const [hostname, loadavg, cpuBlock, memBlock, dfLine, uptimeStr, kern, osLine] = parts;

  const load = (loadavg || '').split(/\s+/).slice(0, 3).map(Number);
  const cpu = parseCpu(cpuBlock || '');

  let mem = null;
  const memLine = (memBlock || '').split('\n').find((l) => /^Mem:/.test(l.trim()));
  if (memLine) {
    const n = memLine.trim().split(/\s+/).slice(1).map(Number);
    // Mem: total used free shared buff/cache available
    if (n.length >= 6) mem = { total: n[0], used: n[1], free: n[2], buffCache: n[4], available: n[5] };
    else if (n.length >= 3) mem = { total: n[0], used: n[1], free: n[2], buffCache: 0, available: n[2] };
  }

  let disk = null;
  if (dfLine) {
    const f = dfLine.trim().split(/\s+/);
    if (f.length >= 4) disk = { total: Number(f[1]), used: Number(f[2]), available: Number(f[3]), mount: f[5] || '/' };
  }

  const up = Number((uptimeStr || '').split(/\s+/)[0]) || 0;
  const [kernRel, ncpu] = (kern || '').split('\n');
  const osName = (osLine || '').replace(/^PRETTY_NAME=/, '').replace(/^"|"$/g, '');

  return {
    hostname: hostname || '',
    load: load.filter((n) => Number.isFinite(n)),
    cpu: cpu == null ? null : Math.round(cpu * 10) / 10,
    mem,
    disk,
    uptimeSec: Math.round(up),
    kernel: kernRel || '',
    cpus: Number(ncpu) || 0,
    os: osName || '',
    ts: Date.now(),
  };
}
