# play.swilliams.xyz

Static site. Cloudflare Pages serves this folder as is: no build command, output directory `/`.

- `index.html`: the launcher. It reads `games.json`.
- `games/<id>/`: one folder per game, with `index.html` and `cover.jpg` (8:5).
- `lib/`: shared libraries, version in the file name.

## Add a game
1. Put it in `games/<id>/` with a `cover.jpg`.
2. Add an entry to `games.json`. `save` is optional: the localStorage key whose `best` value shows on the tile.

## Roll back
Cloudflare Pages > the project > Deployments > pick an older one > Rollback.
