const os = require('os');
const fs = require('fs');
const { execSync } = require('child_process');

const INTERVAL_MS = Number(process.env.INFRA_INTERVAL_MS || 5000);

let prevCpuTimes = getCpuTotals();
let prevNetBytes = getNetTotals();

function getCpuTotals() {
  const cpus = os.cpus();
  let idle = 0;
  let total = 0;
  for (const cpu of cpus) {
    for (const type in cpu.times) {
      total += cpu.times[type];
    }
    idle += cpu.times.idle;
  }
  return { idle, total };
}

function getCpuUsagePercent() {
  const curr = getCpuTotals();
  const idleDiff = curr.idle - prevCpuTimes.idle;
  const totalDiff = curr.total - prevCpuTimes.total;
  prevCpuTimes = curr;
  if (totalDiff <= 0) return 0;
  const usage = ((totalDiff - idleDiff) / totalDiff) * 100;
  return Number(Math.max(0, Math.min(100, usage)).toFixed(2));
}

function getMemoryMetrics() {
  const totalMem = os.totalmem();
  const freeMem = os.freemem();
  const usedMem = totalMem - freeMem;
  const ramUsagePercent = Number(((usedMem / totalMem) * 100).toFixed(2));
  return {
    ramTotalMb: Number((totalMem / (1024 * 1024)).toFixed(2)),
    ramUsedMb: Number((usedMem / (1024 * 1024)).toFixed(2)),
    ramUsagePercent,
  };
}

function getNetTotals() {
  let rxBytes = 0;
  let txBytes = 0;

  // En Linux (/proc/net/dev)
  if (fs.existsSync('/proc/net/dev')) {
    const lines = fs.readFileSync('/proc/net/dev', 'utf8').split('\n').slice(2);
    for (const line of lines) {
      const parts = line.trim().split(/[:\s]+/);
      if (parts.length >= 10 && parts[0] !== 'lo') {
        rxBytes += Number(parts[1]) || 0;
        txBytes += Number(parts[9]) || 0;
      }
    }
    return { rxBytes, txBytes };
  }

  // En Windows via PowerShell (estadisticas de adaptadores de red)
  if (process.platform === 'win32') {
    try {
      const cmd =
        'powershell -NoProfile -Command "Get-NetAdapterStatistics | Where-Object {$_.Name -notlike \'*Loopback*\'} | Measure-Object -Property ReceivedBytes,SentBytes -Sum | ConvertTo-Json"';
      const out = execSync(cmd, { stdio: ['ignore', 'pipe', 'ignore'] }).toString();
      const parsed = JSON.parse(out);
      const sums = Array.isArray(parsed) ? parsed : [parsed];
      for (const item of sums) {
        if (item.Property === 'ReceivedBytes') rxBytes += Number(item.Sum) || 0;
        if (item.Property === 'SentBytes') txBytes += Number(item.Sum) || 0;
      }
    } catch (_) {}
  }

  return { rxBytes, txBytes };
}

function getBandwidthMetrics(elapsedSec) {
  const curr = getNetTotals();
  const rxDelta = Math.max(0, curr.rxBytes - prevNetBytes.rxBytes);
  const txDelta = Math.max(0, curr.txBytes - prevNetBytes.txBytes);
  prevNetBytes = curr;

  const rxKBps = Number((rxDelta / 1024 / elapsedSec).toFixed(2));
  const txKBps = Number((txDelta / 1024 / elapsedSec).toFixed(2));

  return {
    netRxTotalMb: Number((curr.rxBytes / (1024 * 1024)).toFixed(2)),
    netTxTotalMb: Number((curr.txBytes / (1024 * 1024)).toFixed(2)),
    bandwidthRxKBps: rxKBps,
    bandwidthTxKBps: txKBps,
  };
}

function getTemperatureMetrics() {
  // En Linux suele exponerse en /sys/class/thermal/thermal_zone*/temp (en miligrados C)
  if (fs.existsSync('/sys/class/thermal')) {
    try {
      const zones = fs.readdirSync('/sys/class/thermal').filter((d) => d.startsWith('thermal_zone'));
      for (const z of zones) {
        const tempPath = `/sys/class/thermal/${z}/temp`;
        if (fs.existsSync(tempPath)) {
          const raw = Number(fs.readFileSync(tempPath, 'utf8').trim());
          if (!Number.isNaN(raw) && raw > 0) {
            return {
              temperatureC: Number((raw / 1000).toFixed(1)),
              tempSource: z,
            };
          }
        }
      }
    } catch (_) {}
  }

  // En Windows se puede intentar leer MSAcpi_ThermalZoneTemperature si el hardware lo expone
  if (process.platform === 'win32') {
    try {
      const cmd =
        'powershell -NoProfile -Command "Get-CimInstance -Namespace root/wmi -ClassName MSAcpi_ThermalZoneTemperature -ErrorAction Stop | Select-Object -First 1 -ExpandProperty CurrentTemperature"';
      const raw = Number(execSync(cmd, { stdio: ['ignore', 'pipe', 'ignore'] }).toString().trim());
      if (!Number.isNaN(raw) && raw > 0) {
        const celsius = Number(((raw - 2732) / 10).toFixed(1));
        return {
          temperatureC: celsius,
          tempSource: 'MSAcpi_ThermalZoneTemperature',
        };
      }
    } catch (_) {}
  }

  return {
    temperatureC: null,
    tempSource: 'unavailable',
  };
}

async function sendInfraMetric(metric) {
  const baseUrl = process.env.OPENOBSERVE_URL;
  const user = process.env.OPENOBSERVE_USER;
  const pass = process.env.OPENOBSERVE_PASS;
  const org = process.env.OPENOBSERVE_ORG || 'default';
  const stream = process.env.OPENOBSERVE_INFRA_STREAM || 'infra_metrics';

  if (!baseUrl || !user || !pass) return;

  try {
    const auth = Buffer.from(`${user}:${pass}`).toString('base64');
    const url = `${baseUrl.replace(/\/$/, '')}/api/${org}/${stream}/_json`;
    await fetch(url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Authorization': `Basic ${auth}`,
      },
      body: JSON.stringify([metric]),
    });
  } catch (err) {
    console.error('Error enviando metrica de infraestructura:', err.message);
  }
}

function collectAndSend() {
  const elapsedSec = Math.max(1, INTERVAL_MS / 1000);
  const now = new Date().toISOString();

  const payload = {
    '@timestamp': now,
    timestamp: now,
    host: os.hostname(),
    platform: process.platform,
    cpuUsagePercent: getCpuUsagePercent(),
    ...getMemoryMetrics(),
    ...getBandwidthMetrics(elapsedSec),
    ...getTemperatureMetrics(),
  };

  console.log('[INFRA]', JSON.stringify(payload));
  sendInfraMetric(payload);
}

console.log(`Iniciando monitor de infraestructura cada ${INTERVAL_MS} ms...`);
collectAndSend();
setInterval(collectAndSend, INTERVAL_MS);