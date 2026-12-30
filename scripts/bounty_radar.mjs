#!/usr/bin/env node
// Bounty Radar — scans GitHub for open, claimable bounty issues and ranks them by
// expected value = (amount USD) x (cash-out ratio) / (1 + competition).
//
// Sources (all public, no auth needed for discovery):
//   1. zhangjiayang6835-cyber/bounty-plaza   — broker mirror of GitHub bounties
//   2. GitHub issue search                   — label:bounty / "powered by Opire"
//
// Output: JSON on stdout, and a TSV snapshot written to data/ for the dashboard.

import fs from 'node:fs';
import path from 'node:path';

const CASH_RATIO = (amount) => {
  if (amount >= 1000) return 0.765;
  if (amount >= 500) return 0.783;
  if (amount >= 200) return 0.810;
  if (amount >= 50) return 0.828;
  return 0.855;
};

const UA = { 'user-agent': 'minis-earn-engine/1.0', accept: 'application/vnd.github+json' };
// Unauthenticated GitHub API is rate-limited to 60 req/h per IP and starts
// returning 403 under load. Inside Actions we have a token; locally we may not.
const GH_TOKEN = process.env.GITHUB_TOKEN || process.env.GH_TOKEN || '';
// The anonymous API allows 60 requests/hour per IP, and we share one. When the
// token is missing the scan is partial — say so rather than looking complete.
const TOKEN_SOURCE = GH_TOKEN ? 'token' : 'anonymous';

let rateLimited = null;

async function gh(path, { method = 'GET', body } = {}) {
  const headers = { ...UA };
  if (GH_TOKEN) headers.authorization = `Bearer ${GH_TOKEN}`;
  const res = await fetch(`https://api.github.com${path}`, {
    method,
    headers: { ...headers, ...(body ? { 'content-type': 'application/json' } : {}) },
    body: body ? JSON.stringify(body) : undefined
  });
  if (!res.ok) {
    // Remember the first 403/429 so main() can say the scan was partial rather
    // than reporting a small board as if it were the whole board.
    if (!rateLimited && (res.status === 403 || res.status === 429)) {
      rateLimited = {
        status: res.status,
        remaining: res.headers.get('x-ratelimit-remaining'),
        resetAt: res.headers.get('x-ratelimit-reset')
          ? new Date(Number(res.headers.get('x-ratelimit-reset')) * 1000).toISOString()
          : null
      };
    }
    return null;
  }
  return res.json();
}

function parseAmount(title, body) {
  const m = /BOUNTY\s*\$\s*([\d,]+(?:\.\d+)?)/i.exec(title || '') ||
            /Bounty:\s*\$\s*([\d,]+(?:\.\d+)?)/i.exec(body || '') ||
            /\$\s*([\d,]+(?:\.\d+)?)\s*(?:USD|bounty)/i.exec(body || '');
  return m ? Number(m[1].replace(/,/g, '')) : 0;
}

// Daily briefing bounties put the payout in neither the title nor a $ amount,
// only as prose ("…$250 / 50 paid places") inside the briefing table.
function parseBriefingAmount(body) {
  const rows = String(body || '').match(/\|\s*\$\s*([\d,]+(?:\.\d+)?)\s*\|/g) || [];
  let best = 0;
  for (const r of rows) {
    const v = Number(/\$\s*([\d,]+(?:\.\d+)?)/.exec(r)[1].replace(/,/g, ''));
    if (v > best) best = v;
  }
  return best;
}

function parseBrokerRef(body) {
  // The body carries several GitHub links: a broker-mirror link, then the real
  // upstream issue link on a "Link: https://github.com/owner/repo/issues/N" line.
  // Prefer the explicit "Link:" line; fall back to the first issue URL that is
  // including broker repos that are themselves reposts.
  const linkLine = /Link:\s*https:\/\/github\.com\/([\w.-]+)\/([\w.-]+)\/issues\/(\d+)/.exec(body || '');
  if (linkLine) {
    return { owner: linkLine[1], repo: linkLine[2], number: Number(linkLine[3]) };
  }
  const m = /https:\/\/github\.com\/([\w.-]+)\/([\w.-]+)\/issues\/(\d+)/.exec(body || '');
  if (!m) return null;
  return { owner: m[1], repo: m[2], number: Number(m[3]) };
}

// Dead / blocked targets that cannot actually be claimed or paid out.
const DEAD_PATTERNS = [
  /policy-blocked/i,
  /policy_blocked/i,
  /\[closed\]/i,
  /\bspoiler\b/i,
  /duplicate of/i
];

// Targets we already claimed (we posted /claim or opened the PR). Comments on
// those issues are ours, so counting them as "competition" hides the target
// from the radar instead of showing it as taken.
// Claimed targets live in a state file so the radar, the claim detector and
// the scheduled job all agree on what is already ours.
const CLAIMED_STATE_FILE = process.env.CLAIMED_STATE ||
  path.join(process.cwd(), 'data', 'bounties', 'claimed_briefings.json');
function claimedTargets() {
  const inline = (process.env.CLAIMED_TARGETS ||
    'laymanzzh/bounty-scout#3,laymanzzh/bounty-scout#7,laymanzzh/bounty-scout#8,' +
    'zhangjiayang6835-cyber/bounty-plaza#4600,zhangjiayang6835-cyber/bounty-plaza#4601')
    .split(',').map(s => s.trim().toLowerCase()).filter(Boolean);
  try {
    const fromFile = JSON.parse(fs.readFileSync(CLAIMED_STATE_FILE, 'utf8'));
    return [...new Set([...inline, ...fromFile.map(s => String(s).toLowerCase())])];
  } catch { return inline; }
}
const CLAIMED = claimedTargets();
function isDead(text) { return DEAD_PATTERNS.some(re => re.test(text || '')); }

function score(item) {
  const { amount, comments, hasOpire, broker } = item;
  const competition = comments + (hasOpire ? 2 : 0);
  const ratio = CASH_RATIO(amount);
  const ev = (amount * ratio) / (1 + competition * 0.35);
  // prefer tasks whose upstream repo we already have a fork of
  const forkBonus = item.ourFork ? 1.6 : 1;
  return ev * forkBonus;
}

async function scanBrokerRepo({ ourForks = [] } = {}) {
  const perPage = 100;
  const res = await gh(
    `/repos/zhangjiayang6835-cyber/bounty-plaza/issues?state=open&per_page=${perPage}&sort=created&direction=desc`
  );
  if (!res || !Array.isArray(res)) return [];
  const out = [];
  for (const it of res) {
    if (it.pull_request) continue;                       // only issues are listings
    const title = it.title || '';
    if (!/bounty/i.test(title)) continue;
    const body = it.body || '';
    const amount = parseAmount(title, body);
    if (!amount) continue;
    if (isDead(title) || isDead(body)) continue;
    const upstream = parseBrokerRef(body);
    const ourFork = upstream ? ourForks.includes(`${upstream.owner}/${upstream.repo}`.toLowerCase()) : false;
    out.push({
      kind: 'broker',
      brokerIssue: it.number,
      brokerUrl: it.html_url,
      title,
      amount,
      comments: it.comments || 0,
      hasOpire: /opire/i.test(body),
      upstream,
      ourFork,
      bodyPreview: body.slice(0, 400)
    });
  }
  return out;
}

async function scanSearch({ ourForks = [] } = {}) {
  const queries = [
    'label:bounty state:open no:assignee comments:<80',
    '"powered by Opire" in:body state:open no:assignee',
    // Daily briefing bounties: the title carries no $ amount, so the amount has to
    // come from the issue body. Without this query they never show up in the radar.
    'repo:laymanzzh/bounty-scout is:issue state:open no:assignee'
  ];
  const seen = new Set();
  const out = [];
  for (const q of queries) {
    const res = await gh(`/search/issues?q=${encodeURIComponent(q)}&per_page=50&sort=created&order=desc`);
    if (!res || !res.items) continue;
    for (const it of res.items) {
      if (it.pull_request) continue;
      const body = it.body || '';
      const amount = parseAmount(it.title, body) || parseBriefingAmount(body);
      if (!amount) continue;
      if (isDead(it.title) || isDead(body)) continue;
      const repoFull = it.repository_url.replace('https://api.github.com/repos/', '');
      if (seen.has(repoFull + '#' + it.number)) continue;
      seen.add(repoFull + '#' + it.number);
      out.push({
        kind: 'github',
        claimed: CLAIMED.includes(`${repoFull}#${it.number}`.toLowerCase()),
        owner: repoFull.split('/')[0],
        repo: repoFull.split('/')[1],
        number: it.number,
        url: it.html_url,
        title: it.title,
        amount,
        comments: it.comments || 0,
        hasOpire: /opire/i.test(body),
        ourFork: ourForks.includes(repoFull.toLowerCase()),
        claimed: CLAIMED.includes(`${repoFull}#${it.number}`.toLowerCase()),
        bodyPreview: body.slice(0, 400)
      });
    }
  }
  return out;
}

// A broker listing price is often inflated. The upstream issue carries the real
// payout ("0.25 SOL on documented maintainer acceptance", "25 USDC", ...).
// We read the upstream issue for a handful of top candidates and correct the amount.
const SOL_USD = 150;
const UPSTREAM_AMOUNT_PATTERNS = [
  /(\d+(?:\.\d+)?)\s*SOL\b/i,
  /(\d+(?:\.\d+)?)\s*USDC\b/i,
  /(\d+(?:\.\d+)?)\s*USDT\b/i,
  /reward[:\s]+\$?(\d+(?:[.,]\d+)?)/i,
  /payout[:\s]+\$?(\d+(?:[.,]\d+)?)/i,
  /bounty[:\s]+\$?(\d+(?:[.,]\d+)?)/i
];

function parseUpstreamAmount(title, body) {
  const text = (title || '') + '\n' + (body || '');
  for (const re of UPSTREAM_AMOUNT_PATTERNS) {
    const m = re.exec(text);
    if (!m) continue;
    const n = Number(m[1].replace(/,/g, ''));
    if (!isFinite(n) || n <= 0) continue;
    if (/SOL/i.test(m[0])) return { amount: n * SOL_USD, unit: 'SOL', raw: m[0].trim() };
    if (/USDC|USDT/i.test(m[0])) return { amount: n, unit: 'USD', raw: m[0].trim() };
    return { amount: n, unit: 'USD', raw: m[0].trim() };
  }
  return null;
}

// Repost bots (alfrexo95/bounty-bot and friends) copy another issue's title and
// multiply the amount. Following the chain means reading the issue the bot is
// quoting rather than the bot's own copy.
const ISSUE_LINK = /https?:\/\/github\.com\/([\w.-]+)\/([\w.-]+)\/issues\/(\d+)/;

async function resolveTrueSource(owner, repo, number, depth = 0) {
  const issue = await gh(`/repos/${owner}/${repo}/issues/${number}`);
  if (!issue || !issue.title) return null;
  const own = parseUpstreamAmount(issue.title, issue.body || '');
  // A broker mirror stays open after the upstream bounty is closed or already
  // assigned, so the mirror keeps looking claimable. Record the upstream state
  // with the amount and let the caller drop the target.
  if (own) {
    own.upstreamState = issue.state;
    own.upstreamAssignee = (issue.assignees || []).length > 0;
  }
  // If this issue itself is closed or assigned, the listing is not claimable
  // regardless of what a repost chain downstream says about the amount.
  const deadHere = (issue.state && issue.state !== 'open') ? 'state:' + issue.state
    : ((issue.assignees || []).length > 0 ? 'assigned' : null);
  if (depth >= 2) {
    if (own) own.deadUpstream = deadHere;
    return own;
  }
  let deeper = null;
  // A repost carries the original link in its body. If it points at a different
  // issue, that issue's number is the authority on the amount.
  const link = ISSUE_LINK.exec(issue.body || '');
  if (link && !(link[1] === owner && link[2] === repo && Number(link[3]) === number)) {
    deeper = await resolveTrueSource(link[1], link[2], Number(link[3]), depth + 1);
  }
  // Some bots put the real source in the title ("... Solizardking/Crust#766 —").
  if (!deeper) {
    const t = /([\w.-]+)\/([\w.-]+)#(\d+)/.exec(issue.title || '');
    if (t && (t[1] !== owner || t[2] !== repo || Number(t[3]) !== number)) {
      deeper = await resolveTrueSource(t[1], t[2], Number(t[3]), depth + 1);
    }
  }
  if (deeper) {
    // A closed/assigned upstream anywhere in the chain kills the listing.
    if (!deeper.deadUpstream && deadHere) deeper.deadUpstream = deadHere;
    return deeper;
  }
  if (own) own.deadUpstream = deadHere;
  return own;
}

async function correctTopAmounts(items) {
  const top = items.slice(0, 12);
  await Promise.all(top.map(async it => {
    const src = it.upstream || (it.brokerUrl ? (() => {
      const m = /\/([\w.-]+)\/([\w.-]+)\/issues\/(\d+)/.exec(it.brokerUrl);
      return m ? { owner: m[1], repo: m[2], number: Number(m[3]) } : null;
    })() : null);
    if (!src) return;
    const real = await resolveTrueSource(src.owner, src.repo, src.number);
    if (!real) return;
    it.real_amount = Number(real.amount.toFixed(2));
    it.real_unit = real.unit;
    if (real.deadUpstream) it.deadUpstream = real.deadUpstream;
    it.listed_amount = it.amount;
    it.amount = real.amount;
    it.inflated = real.amount < it.listed_amount;
    it.ev = score(it);
  }));
  top.sort((a, b) => b.ev - a.ev);
  return items;
}

async function main() {
  const args = process.argv.slice(2);
  const ourForks = (process.env.OUR_FORKS || 'bad-antics/lateralus-lang,solizardking/crust')
    .split(',').map(s => s.trim().toLowerCase()).filter(Boolean);

  const [broker, search] = await Promise.all([
    scanBrokerRepo({ ourForks }),
    scanSearch({ ourForks })
  ]);

  const all = [...broker, ...search];
  for (const it of all) it.ev = score(it);
  all.sort((a, b) => b.ev - a.ev);

  // Correct inflated broker labels against the real upstream payout.
  await correctTopAmounts(all);
  all.sort((a, b) => b.ev - a.ev);
  // Drop targets whose upstream bounty is already closed or taken.
  for (let i = all.length - 1; i >= 0; i--) {
    if (all[i].deadUpstream) all.splice(i, 1);
  }

  const top = all.slice(0, 40).map(it => ({
    ev: Number(it.ev.toFixed(1)),
    amount: it.amount,
    cash: Number((it.amount * CASH_RATIO(it.amount)).toFixed(2)),
    listed_amount: it.listed_amount || null,
    inflated: !!it.inflated,
    competition: it.comments + (it.hasOpire ? 2 : 0),
    claimed: !!it.claimed,
    ourFork: !!it.ourFork,
    opire: !!it.hasOpire,
    title: it.title.slice(0, 110),
    url: it.url || it.brokerUrl,
    upstream: it.upstream ? `${it.upstream.owner}/${it.upstream.repo}#${it.upstream.number}` : null
  }));

  if (rateLimited) {
    console.error(`[radar] PARTIAL SCAN — GitHub API rate limited (HTTP ${rateLimited.status}); ` +
      `the board may be incomplete. reset at ${rateLimited.resetAt}`);
  }
  console.log(JSON.stringify({ ts: new Date().toISOString(), total: all.length, auth: TOKEN_SOURCE, top }, null, 2));

  const dir = path.join(process.cwd(), 'data', 'bounties');
  fs.mkdirSync(dir, { recursive: true });
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  fs.writeFileSync(path.join(dir, `bounties_${stamp}.json`), JSON.stringify(top, null, 2));
  fs.writeFileSync(path.join(dir, 'latest.json'), JSON.stringify(top, null, 2));
}

main().catch(e => { console.error('radar failed:', e.message); process.exit(1); });
