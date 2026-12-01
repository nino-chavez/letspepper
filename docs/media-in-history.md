# Campaign media lives in Git history

The repository keeps only media that the site, a script or a test loads, and nothing a script can
rebuild. Exports and review thumbnails from finished campaigns stay in Git history and leave the
current tree. The owner set this rule on 2026-12-01.

## What left the tree on 2026-12-01

The last commit that holds every file below is `67e1f09`.

| Folder | Files | MiB |
|---|---|---|
| `creative/editor-kits/capcut` | 463 | 61.6 |
| `creative/exports/cutting-board-announce` | 8 | 1.9 |
| `creative/exports/facebook` | 6 | 14.4 |
| `creative/exports/jpo-capcut-kit` | 62 | 23.7 |
| `creative/exports/media-kit-v1` | 138 | 106.0 |
| `creative/motion/finale-hype` | 1 | 23.9 |
| `scripts/apparel/2026-summer` | 13 | 27.7 |
| Total | 691 | 259.1 |

These are exports for the Poblano finale, the Jalapeño Open review kit, the Cutting Board
announcement and the 2026 summer apparel renders. The finale campaign closed when the event was
cancelled, and the other events are over. Only images, video and audio left. Copy, plans,
manifests, JSON, CSV and the Clip Desk code are still here.

## Rebuild before you use the creative tools

`creative/exports/media-kit-v1/` is now build output, and `.gitignore` ignores it.

- Run `npm run creative:build` before you open Clip Desk or run `npm run creative:check`.
  Clip Desk loads `capcut/guides/reel-safe-zones.png` and writes `audio/energy-rise.wav`
  into edit plans, and the preflight needs every file in `manifest-static.json`.
- Run `node scripts/apparel/render-apparel.mjs` to rebuild the print files and mockups under
  `scripts/apparel/2026-summer/`.
- Both need the Playwright browser this repo pins: `npx playwright install chromium`.

Checked on 2026-12-01 in a clean checkout of this change. The build rebuilt 111 of the 138 kit
files and the preflight passed. The other 27 are QC report images under `reports/mascot-qc`
and `reports/motion-qc`; no build step writes them. The apparel script rebuilt all 13 files.
Rebuilt files are not byte-identical to the removed ones. For the exact file that was posted or
printed, read it from `67e1f09`.

## What stayed

- The mascot masters in `public/images/mascots` and `creative/mascots/sources`, the apparel art
  in `scripts/apparel/assets` and `scripts/apparel/ref`. Scripts read them.
- The finale-hype motion project's own inputs (`creative/motion/finale-hype/assets`). Its
  rendered video left.
- `docs/evidence/screen-reviews`: the home page review is still open.

## Not rebuildable from this repo

The Jalapeño review thumbnails, storyboards and contact sheets
(`creative/editor-kits/capcut/jpo-review/`), `creative/exports/jpo-capcut-kit`,
`creative/exports/facebook`, `creative/exports/cutting-board-announce` and the finale-hype
render were not rebuilt by `creative:build`. Read them from history: `git show 67e1f09:<path> >
<file>` for one file, or `git checkout 67e1f09 -- <folder>` for a folder, undone afterwards with
`git restore --staged --worktree <folder>`. Do not commit the restored files. The review page
at `jpo-review/` lists clips whose thumbnails are gone until that folder is restored.
