#!/usr/bin/env python3
"""Generate a Bounty Scout daily briefing for a given date from the live make.fun API.

Usage: python3 make_briefing.py 2026-12-29 [output_dir]

Reads the tool from BRIEFING_REPO (default /tmp/bscout), runs it against the live
API, and writes briefings/briefing-<date>.md into output_dir (default the repo).
Prints the path of the written file on stdout.
"""
import sys
import datetime as dt
from pathlib import Path

REPO = Path('/tmp/bscout')
OUT = None


def main():
    global OUT
    if len(sys.argv) < 2:
        print('usage: make_briefing.py <YYYY-MM-DD> [out_dir]', file=sys.stderr)
        sys.exit(2)
    date = sys.argv[1]
    out_dir = Path(sys.argv[2]) if len(sys.argv) > 2 else REPO

    sys.path.insert(0, str(REPO))
    from bounty_scout.makefun import fetch_competitions
    from bounty_scout.scoring import rank
    from bounty_scout.briefing import template_brief

    comps = fetch_competitions()
    ranked = rank(comps)
    stamp = dt.datetime.now(dt.timezone.utc).strftime('%Y-%m-%dT%H:%M:%SZ')
    note = f"make.fun 公开 API（status=open，全部分页共 {len(comps)} 场；抓取时间 {stamp}）"
    md = template_brief(ranked, note)
    # template_brief stamps today's date in the H1; for a dated briefing the
    # title has to match the bounty day, not the day we fetched the data.
    lines = md.split('\n')
    if lines and lines[0].startswith('# Bounty Scout 每日简报'):
        lines[0] = f'# Bounty Scout 每日简报 {date}'
    md = '\n'.join(lines)

    out = out_dir / 'briefings' / f'briefing-{date}.md'
    out.parent.mkdir(parents=True, exist_ok=True)
    out.write_text(md)
    print(str(out))


if __name__ == '__main__':
    main()
