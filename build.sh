#!/bin/bash
# Copies the working game into the site: local three.js, plus a way back to the launcher.
set -e
cd "$(dirname "$0")"
SRC=${1:?folder with the working game}
cp "$SRC"/{index.html,assets.js,bodies.js} public/games/laneshooter/
python3 - <<'P'
p="public/games/laneshooter/index.html";s=open(p).read()
def r(a,b):
    global s
    assert s.count(a)==1,a;s=s.replace(a,b)
r('https://cdn.jsdelivr.net/npm/three@0.160.0/build/three.min.js','../../lib/three-0.160.0.min.js')
r('<title>LaneShooter</title>','<title>LaneShooter</title>\n<link rel="icon" href="../../icon.svg">\n<meta property="og:title" content="LaneShooter"><meta property="og:description" content="Run the bridge, grow your squad, beat the boss."><meta property="og:image" content="https://play.swilliams.xyz/games/laneshooter/cover.jpg">')
r('<input id="ve" type="range" min="0" max="100"></label></div></div>','<input id="ve" type="range" min="0" max="100"></label></div>\n<a id="home" href="../../">Return to all games</a></div>')
r('#go{width:100%;','#home{display:block;text-align:center;margin-top:14px;padding:11px;border:2px solid #5a4676;border-radius:10px;color:var(--ink);text-decoration:none}#home:hover{background:#3b2a58}\n#go{width:100%;')
import re # testing tools stay in the artifact
s=re.sub(r"<!--test-->.*?<!--/test-->\n?","",s,flags=re.S);s=re.sub(r"/\*test\*/.*?/\*/test\*/\n?","",s,flags=re.S)
assert not re.search(r"\btst\b|Boss only|\$\('t[aclmpgbtzuknqxhf]'\)|/?test\*/",s),"test tools left in"
open(p,'w').write(s)
P
# the game carries its own stamp, so it can tell when the site has a newer one
stamp() { python3 - <<'P'
import json,re
v=next(x["updated"] for x in json.load(open("public/games.json")) if x["id"]=="laneshooter")
p="public/games/laneshooter/index.html";s=open(p).read()
s,n=re.subn(r"const VER='[^']*'","const VER='"+v+"'",s);assert n==1
open(p,"w").write(s)
P
}
stamp
# stamp the launcher with the time, only when the game really changed
if [ -n "$(git status --porcelain public/games/laneshooter)" ]; then
  python3 - <<'P'
import json,datetime
p="public/games.json";g=json.load(open(p))
for x in g:
    if x["id"]=="laneshooter":x["updated"]=datetime.datetime.now(datetime.timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")
open(p,"w").write(json.dumps(g,indent=2)+"\n")
P
  stamp
fi
echo built
