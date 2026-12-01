# Campaign media lives in Git history

The repository keeps only media that the site, a script or a test loads. Exports and review
thumbnails from finished campaigns stay in Git history and leave the current tree. The owner set
this rule on 2026-12-01.

## What left the tree on 2026-12-01

The last commit that holds every file below is `67e1f09`.

| Folder | Files | MiB |
|---|---|---|
| `creative/editor-kits/capcut` | 463 | 61.6 |
| `creative/exports/cutting-board-announce` | 8 | 1.9 |
| `creative/exports/facebook` | 6 | 14.4 |
| `creative/exports/jpo-capcut-kit` | 62 | 23.7 |
| `creative/exports/media-kit-v1` | 138 | 106.0 |
| `creative/motion/finale-hype` | 6 | 26.8 |
| Total | 683 | 234.2 |

These are exports for the Poblano finale, the Jalapeño Open review kit and the Cutting Board
announcement. The finale campaign closed when the event was cancelled, and the other two events
are over. Only images and video left. Copy, plans, JSON, CSV and the Clip Desk code are still here.

## What stayed

- 24 export and motion files that a script in `scripts/media-kit/` names as an input.
- The mascot masters in `public/images/mascots` and `creative/mascots/sources`. Scripts read them.
- `scripts/apparel`: the art, the references and the 2026 summer print files.
  `render-apparel.mjs` did not run cleanly on 2026-12-01, so the print files are not treated
  as rebuildable.
- `docs/evidence/screen-reviews`: the home page review is still open.

## Getting a file back

The scripts that wrote the exports are in `scripts/media-kit/` (`npm run creative:render`,
`npm run creative:build`). They were not re-run for this change. To read one removed file, run
`git show 67e1f09:<path> > <file>`. To look at a whole folder, run
`git checkout 67e1f09 -- <folder>`, and undo it afterwards with
`git restore --staged --worktree <folder>`. Do not commit the restored files.

The Jalapeño review page at `creative/editor-kits/capcut/jpo-review/` lists clips whose
thumbnails are no longer in the tree. Restore that folder from `67e1f09` to use the page again.
