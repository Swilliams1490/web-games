# play.swilliams.xyz

Site on Cloudflare Workers: static files, plus `/api/scores` for the shared top runs. Every push to `main` goes live.

- `public/index.html`: the launcher. It reads `public/games.json`.
- `public/games/<id>/`: one folder per game, with `index.html` and `cover.jpg` (8:5).
- `public/lib/`: shared libraries, version in the file name.
- `src/worker.js`: the score service. It stores a random run id, level, squad size and time in a Durable Object.
- `wrangler.jsonc`: Cloudflare settings. There is no build command.

## Add a game
1. Put it in `public/games/<id>/` with a `cover.jpg`.
2. Add an entry to `public/games.json`. `updated` is a UTC time shown on the tile; `build.sh` sets it for LaneShooter when the game changes. `save` is optional: the localStorage key whose `best` value shows on the tile.

## Roll back
Cloudflare > Workers & Pages > web-games > Deployments > pick an older one > Rollback. Or revert the commit.
