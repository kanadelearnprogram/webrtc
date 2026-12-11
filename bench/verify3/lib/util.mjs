// Shared helpers for round-3 verification harnesses.
import { execSync, spawnSync } from 'node:child_process'
import { mkdirSync, writeFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { performance } from 'node:perf_hooks'

export const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
export const MB = 1024 * 1024
export function pct(values, p) {
  if (!values.length) return 0
  const s = Float64Array.from(values).sort()
  return s[Math.min(s.length - 1, Math.max(0, Math.ceil((p / 100) * s.length) - 1))]
}
export function median(values) {
  if (!values.length) return 0
  const s = Float64Array.from(values).sort()
  return s[Math.floor(s.length / 2)]
}
export function summarize(values) {
  return {
    count: values.length,
    p50: +pct(values, 50).toFixed(3), p90: +pct(values, 90).toFixed(3),
    p99: +pct(values, 99).toFixed(3), p999: +pct(values, 99.9).toFixed(3),
    mean: +(values.reduce((a, b) => a + b, 0) / Math.max(1, values.length)).toFixed(3),
    max: +(Math.max(0, ...values)).toFixed(3),
  }
}
export function rssOf(pid) {
  try { return Number(execSync('ps -o rss= -p ' + pid, { encoding: 'utf8' }).trim()) * 1024 } catch { return 0 }
}
export function writeJson(path, value) { mkdirSync(dirname(path), { recursive: true }); writeFileSync(path, JSON.stringify(value, null, 2)) }
export function esbuild(args, cwd) {
  const binary = resolve(cwd, 'node_modules/.bin/esbuild')
  const run = spawnSync(binary, args, { cwd, encoding: 'utf8' })
  if (run.status !== 0) throw new Error('esbuild failed: ' + (run.stderr || run.stdout || '').slice(-2000))
  return run
}
export function nowMs() { return performance.now() }
