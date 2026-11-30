// Nightly maintenance (wrangler.toml → [triggers] crons):
//   1. roll up yesterday (and any missed day in the last week) into daily_stats
//   2. clear raw IPs older than IP_RETENTION_DAYS (the /24 or /48 prefix is kept)
//   3. delete raw analytics, watch sessions and audit rows older than RETENTION_DAYS; drop empty guest visitors
//   4. mark cloud uploads stuck in 'uploading' for more than 24 h as failed

import { DAY_MS, dayOf, rollupDay } from './stats.js';

export async function runMaintenance(env, now = Date.now()) {
  const report = {};
  const today = dayOf(now);

  // 1. Rollups for the last 7 complete days that are missing (or yesterday, always refreshed).
  const { results } = await env.DB.prepare("SELECT day FROM daily_stats WHERE metric = 'rolled_up' AND day >= ?")
    .bind(dayOf(now - 8 * DAY_MS))
    .all();
  const done = new Set(results.map((r) => r.day));
  const yesterday = dayOf(now - DAY_MS);
  report.rolledUp = [];
  for (let i = 7; i >= 1; i -= 1) {
    const day = dayOf(now - i * DAY_MS);
    if (day >= today) continue;
    if (day === yesterday || !done.has(day)) {
      await rollupDay(env, day);
      report.rolledUp.push(day);
    }
  }

  const ipCutoff = now - (Number(env.IP_RETENTION_DAYS) || 30) * DAY_MS;
  const cutoff = now - (Number(env.RETENTION_DAYS) || 180) * DAY_MS;
  const res = await env.DB.batch([
    // 2.
    env.DB.prepare('UPDATE visits SET ip = NULL WHERE ip IS NOT NULL AND started_at < ?').bind(ipCutoff),
    // 3.
    env.DB.prepare('DELETE FROM events WHERE at < ?').bind(cutoff),
    env.DB.prepare('DELETE FROM visits WHERE started_at < ?').bind(cutoff),
    env.DB.prepare('DELETE FROM watch_sessions WHERE started_at < ?').bind(cutoff),
    env.DB.prepare("DELETE FROM watch_progress WHERE owner LIKE 'v:%' AND last_watched_at < ?").bind(cutoff),
    env.DB.prepare('DELETE FROM visitors WHERE user_id IS NULL AND last_seen_at < ? AND NOT EXISTS (SELECT 1 FROM visits WHERE visitor_id = visitors.id)').bind(cutoff),
    env.DB.prepare('DELETE FROM audit_log WHERE at < ?').bind(cutoff),
    env.DB.prepare('DELETE FROM anon_pings WHERE day < ?').bind(dayOf(cutoff)),
    // 4.
    env.DB.prepare(
      "UPDATE videos SET status = 'failed', error = 'Upload was not completed within 24 hours.', updated_at = ? WHERE status = 'uploading' AND created_at < ?"
    ).bind(now, now - DAY_MS),
  ]);
  const changes = res.map((r) => r.meta?.changes ?? 0);
  Object.assign(report, {
    ipsCleared: changes[0],
    eventsDeleted: changes[1],
    visitsDeleted: changes[2],
    watchSessionsDeleted: changes[3],
    guestProgressDeleted: changes[4],
    visitorsDeleted: changes[5],
    auditDeleted: changes[6],
    pingsDeleted: changes[7],
    staleUploadsFailed: changes[8],
  });
  return report;
}
