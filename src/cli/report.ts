import * as fs from 'node:fs';
import * as path from 'node:path';
import { openRepoStore } from '../adapters/sqlite-store.js';
import { runArchCheck } from '../checks/engine.js';
import { normalizeRepoRoot } from '../core/paths.js';
import { ensureRepoSynced } from '../core/sync.js';
import { queryCommunitiesAndGodNodes, recomputeCommunities } from '../store/communities.js';

export interface ReportResult {
  files: string[];
  modularityQ: number;
  clusters: number;
  nodeCount: number;
  edgeCount: number;
}

/**
 * Generates offline, zero-dependency human-inspectable `GRAPH_REPORT.md` and/or `graph.html`
 * (never called during MCP turns — zero runtime overhead).
 */
export async function runBesraReport(
  rawRepoRoot: string,
  opts: { md?: boolean; html?: boolean; outDir?: string; env?: NodeJS.ProcessEnv } = {},
): Promise<ReportResult> {
  const repoRoot = normalizeRepoRoot(rawRepoRoot);
  const outDir = path.resolve(opts.outDir ?? path.join(repoRoot, '.besra'));
  fs.mkdirSync(outDir, { recursive: true });
  const writeMd = opts.md || (!opts.md && !opts.html);
  const writeHtml = Boolean(opts.html);

  const store = openRepoStore(repoRoot, { env: opts.env });
  await ensureRepoSynced(repoRoot, { store, env: opts.env });
  const commStats = recomputeCommunities(store);
  const { communities, godNodes } = queryCommunitiesAndGodNodes(store, 20, 15);
  const filesWritten: string[] = [];

  const nodes = store.db
    .prepare(
      `SELECT f.id, f.rel_path, f.layer, COALESCE(c.cluster_id, 0) AS cid, COALESCE(c.label, 'core') AS clabel, COALESCE(c.degree, 0) AS deg, COALESCE(c.bridge_score, 0) AS bridge
       FROM files f LEFT JOIN communities c ON c.file_id = f.id
       WHERE f.layer != 'doc' ORDER BY f.id LIMIT 600`,
    )
    .all() as Array<{ id: number; rel_path: string; layer: string; cid: number; clabel: string; deg: number; bridge: number }>;

  const edges = store.db
    .prepare(
      `SELECT DISTINCT from_file_id AS s, to_file_id AS t, kind
       FROM edges WHERE kind IN ('imports','calls','provides_di','injects_di') AND to_file_id IS NOT NULL AND from_file_id != to_file_id
       LIMIT 2000`,
    )
    .all() as Array<{ s: number; t: number; kind: string }>;

  if (writeMd) {
    const check = await runArchCheck(repoRoot, { scope: 'all', env: opts.env });
    const mdLines = [
      `# Besra Graph Report`,
      '',
      `- Repo: \`${repoRoot}\``,
      `- Files: ${commStats.files} | Clusters: ${commStats.clusters} | Modularity Q: **${commStats.modularityQ}**`,
      `- Edges: ${edges.length} | Check: ${check.deltaLine}`,
      '',
      '## Subsystems',
      ...communities.map((c) => `- **${c.label}** (${c.fileCount} files) — hub: \`${c.hub}\` (deg=${c.hubDegree})`),
      '',
      '## God Nodes & Bridges',
      ...godNodes.map((g) => `- \`${g.relPath}\` [${g.clusterLabel}] deg=${g.degree}, bridge=${g.bridgeScore}`),
      '',
      '## Check Summary',
      check.formatted,
      '',
    ];
    const mdPath = path.join(outDir, 'GRAPH_REPORT.md');
    fs.writeFileSync(mdPath, mdLines.join('\n'), 'utf8');
    filesWritten.push(mdPath);
  }

  if (writeHtml) {
    const payload = JSON.stringify({
      q: commStats.modularityQ,
      nodes: nodes.map((n) => ({ id: Number(n.id), name: n.rel_path, c: Number(n.cid), cl: n.clabel, d: Number(n.deg), b: Number(n.bridge) })),
      edges: edges.map((e) => ({ s: Number(e.s), t: Number(e.t), k: e.kind })),
    }).replace(/</g, '\\u003c');
    const html = `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><title>Besra Graph Report</title>
<style>body{margin:0;background:#0f172a;color:#e2e8f0;font:13px/1.4 system-ui,sans-serif;overflow:hidden}#ui{position:fixed;top:12px;left:12px;z-index:2;background:#1e293bdd;padding:10px 12px;border-radius:8px;max-width:340px}input{width:100%;box-sizing:border-box;background:#0f172a;color:#e2e8f0;border:1px solid #334155;border-radius:4px;padding:4px 8px;margin-top:6px}#info{margin-top:6px;font-size:12px;color:#cbd5e1}canvas{display:block;width:100vw;height:100vh}</style></head>
<body><div id="ui"><strong>Besra Graph</strong> <span id="stats"></span><input id="q" placeholder="Filter file or cluster..."><div id="info">Click a node to inspect neighbors.</div></div><canvas id="cv"></canvas>
<script>
const D=${payload};
const cv=document.getElementById('cv'),ctx=cv.getContext('2d'),qEl=document.getElementById('q'),info=document.getElementById('info');
document.getElementById('stats').textContent='('+D.nodes.length+' nodes, '+D.edges.length+' edges, Q='+D.q+')';
const colors=['#38bdf8','#a78bfa','#34d399','#fbbf24','#fb7185','#f97316','#2dd4bf','#818cf8'];
const W=()=>cv.width=innerWidth,H=()=>cv.height=innerHeight;W();H();onresize=()=>{W();H();};
const byId=new Map();
D.nodes.forEach((n,i)=>{const a=i/Math.max(1,D.nodes.length)*Math.PI*2;n.x=innerWidth/2+Math.cos(a)*220;n.y=innerHeight/2+Math.sin(a)*220;n.vx=0;n.vy=0;byId.set(n.id,n);});
const edges=D.edges.map(e=>({a:byId.get(e.s),b:byId.get(e.t),k:e.k})).filter(e=>e.a&&e.b);
let sel=null,filter='';
qEl.oninput=()=>{filter=qEl.value.trim().toLowerCase();};
cv.onclick=e=>{let hit=null,best=18;for(const n of D.nodes){const dx=n.x-e.clientX,dy=n.y-e.clientY,d=Math.hypot(dx,dy);if(d<best){best=d;hit=n;}}sel=hit;if(!hit){info.textContent='Click a node to inspect neighbors.';return;}const nbs=edges.filter(x=>x.a===hit||x.b===hit).map(x=>x.a===hit?x.b.name:x.a.name);info.innerHTML='<b>'+hit.name+'</b><br>cluster: '+hit.cl+' | deg: '+hit.d+' | bridge: '+hit.b+'<br>neighbors: '+(nbs.slice(0,8).join(', ')||'none');};
function tick(){const w=cv.width,h=cv.height;for(let i=0;i<D.nodes.length;i++){const a=D.nodes[i];a.vx+=(w/2-a.x)*0.002;a.vy+=(h/2-a.y)*0.002;for(let j=i+1;j<D.nodes.length;j++){const b=D.nodes[j];let dx=a.x-b.x,dy=a.y-b.y,d2=dx*dx+dy*dy+1;if(d2<36000){const f=180/d2;a.vx+=dx*f;a.vy+=dy*f;b.vx-=dx*f;b.vy-=dy*f;}}}for(const e of edges){const dx=e.b.x-e.a.x,dy=e.b.y-e.a.y;e.a.vx+=dx*0.01;e.a.vy+=dy*0.01;e.b.vx-=dx*0.01;e.b.vy-=dy*0.01;}ctx.clearRect(0,0,w,h);ctx.lineWidth=1;for(const e of edges){const hi=sel&&(e.a===sel||e.b===sel);ctx.strokeStyle=hi?'#38bdf8':'#33415588';ctx.beginPath();ctx.moveTo(e.a.x,e.a.y);ctx.lineTo(e.b.x,e.b.y);ctx.stroke();}for(const n of D.nodes){n.vx*=0.82;n.vy*=0.82;n.x+=n.vx;n.y+=n.vy;const m=!filter||n.name.toLowerCase().includes(filter)||n.cl.toLowerCase().includes(filter);const r=4+Math.min(10,n.d*1.1);ctx.globalAlpha=m?1:0.2;ctx.fillStyle=n===sel?'#ffffff':colors[n.c%colors.length];ctx.beginPath();ctx.arc(n.x,n.y,r,0,Math.PI*2);ctx.fill();if(n.d>=2||n===sel||(filter&&m)){ctx.fillStyle='#e2e8f0';ctx.fillText(n.name.split('/').pop(),n.x+r+3,n.y+4);}}ctx.globalAlpha=1;requestAnimationFrame(tick);}tick();
</script></body></html>`;
    const htmlPath = path.join(outDir, 'graph.html');
    fs.writeFileSync(htmlPath, html, 'utf8');
    filesWritten.push(htmlPath);
  }

  return {
    files: filesWritten,
    modularityQ: commStats.modularityQ,
    clusters: commStats.clusters,
    nodeCount: nodes.length,
    edgeCount: edges.length,
  };
}
