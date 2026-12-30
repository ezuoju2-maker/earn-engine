#!/usr/bin/env node
// Bounty Scout daily briefing claim — detection helper.
//
// The laymanzzh/bounty-scout repo publishes one $250 briefing bounty per day at
// 17:00Z. This script finds briefing issues that nobody has claimed yet, so the
// agent can claim one, generate the briefing from the live make.fun API and open
// the PR before anyone else does.
//
// Usage: node scripts/briefing_claim.mjs            # JSON: { next: {...} | null }
//        node scripts/briefing_claim.mjs --markdown # also print the generated briefing
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

const REPO = 'laymanzzh/bounty-scout';
const UA = { 'user-agent': 'minis-earn-engine/1.0', accept: 'application/vnd.github+json' };
const TOKEN = process.env.GITHUB_TOKEN || process.env.GH_TOKEN || '';
const WORK = process.env.BRIEFING_WORK || '/tmp/bscout';
const PY = process.env.PYTHON_BIN || 'python3';

async function gh(p) {
  const headers = { ...UA };
  if (TOKEN) headers.authorization = `Bearer ${TOKEN}`;
  const r = await fetch('https://api.github.com' + p, { headers });
  if (!r.ok) {
    // The anonymous API allows 60 requests/hour per IP and we share one.
    // Report it clearly instead of pretending the board is empty.
    const left = r.headers.get('x-ratelimit-remaining');
    const reset = r.headers.get('x-ratelimit-reset');
    if (r.status === 403 || r.status === 429) {
      const when = reset ? new Date(Number(reset) * 1000).toISOString() : 'unknown';
      console.error(JSON.stringify({ error: 'rate_limited', remaining: left, reset_at: when }));
      process.exit(3);
    }
    return null;
  }
  return r.json();
}

// Issues we already claimed — our own /claim comments would otherwise look
// like competition and hide the target.
const CLAIMED = (process.env.CLAIMED_BRIEFINGS ||
    'laymanzzh/bounty-scout#3,laymanzzh/bounty-scout#7,laymanzzh/bounty-scout#8')
  .split(',').map(s => s.trim().toLowerCase()).filter(Boolean);

async function main() {
  const issues = await gh(`/repos/${REPO}/issues?state=open&per_page=50`);
  if (!Array.isArray(issues)) {
    console.error('github api unreachable');
    process.exit(1);
  }
  const briefs = issues.filter(i => !i.pull_request && /简报|Briefing/i.test(i.title || ''));
  const candidates = [];
  for (const i of briefs) {
    const key = `${REPO}#${i.number}`.toLowerCase();
    if (CLAIMED.includes(key)) continue;
    // Zero comments = nobody has even looked at it.
    if ((i.comments || 0) > 0) continue;
    candidates.push({
      number: i.number,
      title: i.title,
      created_at: i.created_at,
      url: i.html_url,
      comments: i.comments
    });
  }
  // Newest first: the daily bounty is the one that matters, but an older
  // unclaimed one is still worth money.
  candidates.sort((a, b) => String(b.created_at).localeCompare(String(a.created_at)));
  const next = candidates[0] || null;
  console.log(JSON.stringify({ checked: briefs.length, candidates, next }, null, 2));

  // Record the claim so the next run does not pick the same target again.
  if (process.env.CLAIMED_STATE) {
    const f = process.env.CLAIMED_STATE;
    let seen = [];
    try { seen = JSON.parse(fs.readFileSync(f, 'utf8')); } catch { seen = []; }
    const key = `${REPO}#${next.number}`;
    if (!seen.includes(key)) {
      seen.push(key);
      fs.writeFileSync(f, JSON.stringify(seen, null, 2));
    }
  }

  if (next && process.argv.includes('--markdown')) {
    const date = (next.title.match(/(\d{4}-\d{2}-\d{2})/) || [])[1];
    if (!date) return;
    const md = generateBriefing(date);
    if (md) console.log(md);
  }
}

// Generate the briefing with the repo's own tool (live make.fun API).
function generateBriefing(date) {
  try {
    const out = execFileSync(PY, [path.join(WORK, 'scripts', 'make_briefing.py'), date], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe']
    });
    return out;
  } catch (e) {
    console.error('briefing generation failed:', (e.stderr || e.message || '').toString().slice(0, 300));
    return null;
  }
}

main();
