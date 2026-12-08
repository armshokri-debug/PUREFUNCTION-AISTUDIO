#!/usr/bin/env node
import { readFileSync, statfsSync } from 'node:fs';
import { availableParallelism } from 'node:os';

try {
  if (process.platform !== 'linux' || process.argv.length !== 3) throw Error('usage');
  const budget = JSON.parse(readFileSync(process.argv[2], 'utf8'));
  const fields = ['tenantVcpu','reserveVcpu','tenantRamMiB','reserveRamMiB','tenantDiskMiB','backupScratchMiB','reserveDiskMiB'];
  if (!fields.every(key => Number.isSafeInteger(budget[key]) && budget[key] > 0 && budget[key] <= 1_000_000_000)
      || typeof budget.dataPath !== 'string' || !budget.dataPath.startsWith('/')) throw Error('invalid budget');
  const memoryKiB = readFileSync('/proc/meminfo', 'utf8').match(/^MemAvailable:\s+(\d+) kB$/m)?.[1];
  if (!memoryKiB) throw Error('memory unavailable');
  const fs = statfsSync(budget.dataPath, { bigint: true });
  const available = { vcpu: availableParallelism(), ramMiB: Math.floor(Number(memoryKiB) / 1024),
    diskMiB: Number(fs.bavail * fs.bsize / 1048576n) };
  const required = { vcpu: budget.tenantVcpu + budget.reserveVcpu, ramMiB: budget.tenantRamMiB + budget.reserveRamMiB,
    diskMiB: budget.tenantDiskMiB + budget.backupScratchMiB + budget.reserveDiskMiB };
  const deficits = Object.keys(required).filter(key => available[key] < required[key]);
  console.log(JSON.stringify({ status: deficits.length ? 'HOLD' : 'PASS', available, required, deficits }));
  process.exitCode = deficits.length ? 1 : 0;
} catch {
  console.error('HOLD: run on the selected Linux host with a valid private capacity budget.');
  process.exitCode = 1;
}
