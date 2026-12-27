import * as fs from 'node:fs';
import * as path from 'node:path';
import { openRepoStore } from '../adapters/sqlite-store.js';
import { runArchCheck } from '../checks/engine.js';
import { normalizeRepoRoot } from '../core/paths.js';
import { ensureRepoSynced } from '../core/sync.js';
import { extractRuntimeManifest } from '../extractors/manifest-extractor.js';
import { queryCommunitiesAndGodNodes, recomputeCommunities } from '../store/communities.js';

export interface ReportResult {
  files: string[];
  modularityQ: number;
  clusters: number;
  nodeCount: number;
  edgeCount: number;
}

/**
 * Generates offline, zero-dependency human-inspectable `GRAPH_REPORT.md` and/or
 * interactive `graph.html` Architecture & Blast-Radius Explorer.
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
      `SELECT f.id, f.rel_path, f.lang, f.loc, f.layer,
              COALESCE(c.cluster_id, 0) AS cid,
              COALESCE(c.label, 'core') AS clabel,
              COALESCE(c.degree, 0) AS deg,
              COALESCE(c.bridge_score, 0) AS bridge
       FROM files f LEFT JOIN communities c ON c.file_id = f.id
       WHERE f.layer != 'doc' ORDER BY COALESCE(c.degree, 0) DESC, f.id LIMIT 650`,
    )
    .all() as Array<{
    id: number;
    rel_path: string;
    lang: string;
    loc: number;
    layer: string;
    cid: number;
    clabel: string;
    deg: number;
    bridge: number;
  }>;

  const edges = store.db
    .prepare(
      `SELECT DISTINCT from_file_id AS s, to_file_id AS t, kind, confidence, to_fqn
       FROM edges
       WHERE kind IN ('imports','calls','provides_di','injects_di')
         AND to_file_id IS NOT NULL AND from_file_id != to_file_id
       LIMIT 2500`,
    )
    .all() as Array<{ s: number; t: number; kind: string; confidence: string; to_fqn: string }>;

  const check = await runArchCheck(repoRoot, { scope: 'all', env: opts.env });

  if (writeMd) {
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
    const callStats = store.db
      .prepare(
        `SELECT COUNT(*) AS total, SUM(CASE WHEN to_file_id IS NOT NULL THEN 1 ELSE 0 END) AS resolved
         FROM edges WHERE kind = 'calls'`,
      )
      .get() as { total: number; resolved: number | null };
    const totalCalls = Number(callStats.total ?? 0);
    const resolvedCalls = Number(callStats.resolved ?? 0);
    const unresInternalRow = store.db
      .prepare(
        `SELECT COUNT(*) AS n FROM edges e
         WHERE e.kind = 'calls' AND e.to_file_id IS NULL
           AND EXISTS (SELECT 1 FROM symbols s WHERE s.name = e.to_fqn)`,
      )
      .get() as { n: number };
    const unresolvedInternal = Number(unresInternalRow.n ?? 0);
    const internalCalls = resolvedCalls + unresolvedInternal;
    const edgeResolutionPct = internalCalls > 0 ? Math.round((resolvedCalls / internalCalls) * 1000) / 10 : 100;
    const provRows = store.db
      .prepare(
        `SELECT confidence, COUNT(*) AS n FROM edges
         WHERE kind = 'calls' AND to_file_id IS NOT NULL
         GROUP BY confidence ORDER BY n DESC LIMIT 8`,
      )
      .all() as Array<{ confidence: string; n: number }>;
    const provSummary = provRows.map((p) => `${p.confidence}=${p.n}`).join(', ');
    const symCount = Number((store.db.prepare('SELECT COUNT(*) AS n FROM symbols').get() as { n: number }).n);
    const manifest = extractRuntimeManifest(repoRoot);

    const fileIdToRel = new Map<number, string>();
    const nodeIds = new Set<number>();
    for (const n of nodes) {
      fileIdToRel.set(Number(n.id), n.rel_path);
      nodeIds.add(Number(n.id));
    }

    const symPreviewByFile = new Map<number, string[]>();
    for (const s of store.db
      .prepare('SELECT file_id, kind, name, start_line FROM symbols ORDER BY file_id, start_line')
      .all() as Array<{ file_id: number; kind: string; name: string; start_line: number }>) {
      const fid = Number(s.file_id);
      if (!nodeIds.has(fid)) continue;
      const list = symPreviewByFile.get(fid) ?? [];
      if (list.length < 10) {
        list.push(`${s.kind} ${s.name} (L${s.start_line})`);
        symPreviewByFile.set(fid, list);
      }
    }

    const seams = edges
      .filter((e) => e.to_fqn.startsWith('ipc:') || e.to_fqn.startsWith('api:') || e.confidence === 'ipc_seam' || e.confidence === 'api_route')
      .slice(0, 80)
      .map((e) => ({
        from: fileIdToRel.get(Number(e.s)) ?? `#${e.s}`,
        to: fileIdToRel.get(Number(e.t)) ?? `#${e.t}`,
        target: e.to_fqn,
        kind: e.to_fqn.startsWith('ipc:') ? 'IPC' : 'API',
      }));

    const payload = JSON.stringify({
      repoName: path.basename(repoRoot),
      q: commStats.modularityQ,
      stats: {
        files: commStats.files,
        symbols: symCount,
        edges: edges.length,
        totalCalls,
        resolvedCalls,
        internalCalls,
        edgeResolutionPct,
        provSummary,
        seams: seams.length,
        findings: check.findings.length,
        deploy: manifest.deploySignals,
        mixedDeploy: manifest.mixedDeploy,
      },
      communities: communities.map((c) => ({ label: c.label, count: c.fileCount, hub: c.hub, deg: c.hubDegree })),
      godNodes: godNodes.map((g) => ({ path: g.relPath, cluster: g.clusterLabel, deg: g.degree, bridge: g.bridgeScore })),
      seams,
      findings: check.findings.slice(0, 60).map((f) => ({ rule: f.rule, sev: f.severity, file: f.file, line: f.line, msg: f.message })),
      nodes: nodes.map((n) => ({
        id: Number(n.id),
        name: n.rel_path,
        lang: n.lang,
        loc: Number(n.loc),
        layer: n.layer,
        c: Number(n.cid),
        cl: n.clabel,
        d: Number(n.deg),
        b: Number(n.bridge),
        syms: symPreviewByFile.get(Number(n.id)) ?? [],
      })),
      edges: edges.map((e) => ({
        s: Number(e.s),
        t: Number(e.t),
        k: e.kind,
        cf: e.confidence,
        fq: e.to_fqn.startsWith('ipc:') || e.to_fqn.startsWith('api:') ? e.to_fqn : '',
      })),
    }).replace(/</g, '\\u003c');

    const html = `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><title>Besra Architecture Explorer</title>
<style>
*{box-sizing:border-box}
body{margin:0;background:#090d16;color:#e2e8f0;font:12.5px/1.45 ui-sans-serif,system-ui,-apple-system,sans-serif;overflow:hidden;height:100vh;display:flex;flex-direction:column}
#topbar{display:flex;align-items:center;gap:14px;padding:8px 16px;background:#0f172a;border-bottom:1px solid #1e293b;flex-shrink:0}
#topbar h1{margin:0;font-size:14px;font-weight:700;letter-spacing:.02em;color:#38bdf8}
.kpi{background:#111827;border:1px solid #1f2937;border-radius:6px;padding:3px 9px;font-size:11.5px;color:#cbd5e1}
.kpi b{color:#f8fafc;margin-left:3px}
.kpi.warn b{color:#fbbf24}.kpi.ok b{color:#34d399}.kpi.err b{color:#fb7185}
#main{display:flex;flex:1;min-height:0;position:relative}
#left{width:280px;background:#0b1120;border-right:1px solid #1e293b;display:flex;flex-direction:column;flex-shrink:0}
#tabs{display:flex;border-bottom:1px solid #1e293b}
.tab{flex:1;background:none;border:none;color:#94a3b8;padding:8px 4px;font-size:11px;font-weight:600;cursor:pointer;border-bottom:2px solid transparent}
.tab.active{color:#38bdf8;border-bottom-color:#38bdf8}
#search{margin:8px;background:#0f172a;color:#e2e8f0;border:1px solid #334155;border-radius:6px;padding:6px 9px;font-size:12px;outline:none}
#search:focus{border-color:#38bdf8}
#leftBody{flex:1;overflow:auto;padding:4px 8px 12px}
.item{padding:6px 8px;border-radius:5px;cursor:pointer;border:1px solid transparent;margin-bottom:3px;font-size:11.5px}
.item:hover{background:#1e293b88;border-color:#334155}
.item .sub{color:#64748b;font-size:10.5px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.badge{display:inline-block;font-size:10px;padding:1px 5px;border-radius:4px;background:#1e293b;color:#94a3b8;margin-right:4px}
.badge.ipc{background:#3b0764;color:#e879f9}.badge.api{background:#064e3b;color:#6ee7b7}.badge.err{background:#4c0519;color:#fda4af}.badge.warn{background:#451a03;color:#fcd34d}
#canvasWrap{flex:1;position:relative;overflow:hidden}
canvas{display:block;width:100%;height:100%;cursor:grab}
#controls{position:absolute;bottom:10px;left:10px;display:flex;gap:6px;background:#0f172add;border:1px solid #1e293b;border-radius:6px;padding:5px 8px;font-size:11px}
#controls label{display:flex;align-items:center;gap:4px;color:#cbd5e1;cursor:pointer}
#right{width:300px;background:#0b1120;border-left:1px solid #1e293b;padding:12px;overflow:auto;flex-shrink:0}
#right h2{margin:0 0 6px;font-size:13px;word-break:break-all;color:#f8fafc}
#right h3{margin:12px 0 4px;font-size:11px;text-transform:uppercase;letter-spacing:.06em;color:#64748b}
.pill{display:inline-block;padding:1px 6px;border-radius:99px;font-size:10.5px;margin:1px 3px 1px 0;background:#1e293b;color:#cbd5e1}
.hop1{color:#fbbf24}.hop2{color:#fb7185}
</style></head>
<body>
<div id="topbar">
  <h1 id="title">BESRA EXPLORER</h1>
  <div class="kpi">Files <b id="kFiles"></b></div>
  <div class="kpi">Symbols <b id="kSyms"></b></div>
  <div class="kpi" id="kResWrap">Internal Calls <b id="kRes"></b></div>
  <div class="kpi">Seams <b id="kSeams"></b></div>
  <div class="kpi">Modularity Q <b id="kQ"></b></div>
  <div class="kpi" id="kFindWrap">Contracts <b id="kFind"></b></div>
</div>
<div id="main">
  <div id="left">
    <input id="search" placeholder="Filter file, cluster, or layer...">
    <div id="tabs">
      <button class="tab active" data-tab="sub">Subsystems</button>
      <button class="tab" data-tab="seams">Seams</button>
      <button class="tab" data-tab="health">Contracts</button>
    </div>
    <div id="leftBody"></div>
  </div>
  <div id="canvasWrap">
    <canvas id="cv"></canvas>
    <div id="controls">
      <label><input type="checkbox" id="tImports" checked>Imports</label>
      <label><input type="checkbox" id="tCalls" checked>Calls</label>
      <label><input type="checkbox" id="tSeams" checked>IPC/API</label>
      <button id="resetBtn" style="background:#1e293b;color:#e2e8f0;border:1px solid #334155;border-radius:4px;padding:1px 6px;cursor:pointer;font-size:10.5px">Reset View</button>
    </div>
  </div>
  <div id="right"><div style="color:#64748b">Click any node to simulate its <b>1-hop (amber)</b> &amp; <b>2-hop (coral)</b> blast radius.<br><br>Scroll to zoom &bull; Drag background to pan &bull; Drag nodes to inspect clusters.</div></div>
</div>
<script>
const D=${payload};
document.getElementById('title').textContent='BESRA — '+D.repoName;
document.getElementById('kFiles').textContent=D.stats.files;
document.getElementById('kSyms').textContent=D.stats.symbols;
document.getElementById('kRes').textContent=D.stats.edgeResolutionPct+'% ('+D.stats.resolvedCalls+'/'+D.stats.internalCalls+')';
document.getElementById('kResWrap').title=D.stats.provSummary||'';
document.getElementById('kResWrap').classList.add(D.stats.edgeResolutionPct>=75?'ok':'warn');
document.getElementById('kSeams').textContent=D.stats.seams;
document.getElementById('kQ').textContent=D.q;
document.getElementById('kFind').textContent=D.stats.findings===0?'Clean':D.stats.findings+' issue(s)';
document.getElementById('kFindWrap').classList.add(D.stats.findings===0?'ok':'err');

const colors=['#38bdf8','#a78bfa','#34d399','#fbbf24','#fb7185','#f97316','#2dd4bf','#818cf8'];
const cv=document.getElementById('cv'),ctx=cv.getContext('2d'),right=document.getElementById('right'),leftBody=document.getElementById('leftBody');
const searchEl=document.getElementById('search');
let W=0,H=0,camX=0,camY=0,zoom=1,sel=null,dragNode=null,panning=false,px=0,py=0,filter='',activeTab='sub';
const byId=new Map(),byName=new Map(),revAdj=new Map(),fwdAdj=new Map();
D.nodes.forEach((n,i)=>{const a=i/Math.max(1,D.nodes.length)*Math.PI*2,rad=160+Math.min(260,Math.sqrt(D.nodes.length)*16);n.x=Math.cos(a)*rad;n.y=Math.sin(a)*rad;n.vx=0;n.vy=0;byId.set(n.id,n);byName.set(n.name,n);revAdj.set(n.id,[]);fwdAdj.set(n.id,[]);});
const edges=D.edges.map(e=>({a:byId.get(e.s),b:byId.get(e.t),k:e.k,cf:e.cf,fq:e.fq})).filter(e=>e.a&&e.b);
edges.forEach(e=>{revAdj.get(e.b.id).push(e);fwdAdj.get(e.a.id).push(e);});
let hop1=new Set(),hop2=new Set();
function selectNode(n){sel=n;hop1=new Set();hop2=new Set();if(!n){right.innerHTML='<div style="color:#64748b">Click any node to simulate its 1-hop &amp; 2-hop blast radius.</div>';return;}
  for(const e of revAdj.get(n.id)){hop1.add(e.a.id);}
  for(const id of hop1){for(const e of revAdj.get(id)){if(e.a.id!==n.id&&!hop1.has(e.a.id))hop2.add(e.a.id);}}
  const h1List=[...hop1].map(id=>byId.get(id)).filter(Boolean);
  const h2List=[...hop2].map(id=>byId.get(id)).filter(Boolean);
  const outList=fwdAdj.get(n.id).map(e=>e.b.name+(e.cf?' ['+e.cf+']':'')).slice(0,12);
  const tests=h1List.concat(h2List).filter(x=>x.layer==='test').map(x=>x.name);
  right.innerHTML='<h2>'+n.name+'</h2>'
    +'<span class="pill">'+n.lang+'</span><span class="pill">'+n.loc+' LOC</span><span class="pill">'+n.cl+'</span><span class="pill">deg '+n.d+'</span>'
    +'<h3>Blast Radius</h3><div class="hop1">1-hop dependents ('+h1List.length+'): '+(h1List.slice(0,10).map(x=>x.name.split('/').pop()).join(', ')||'none')+'</div>'
    +'<div class="hop2" style="margin-top:4px">2-hop dependents ('+h2List.length+'): '+(h2List.slice(0,10).map(x=>x.name.split('/').pop()).join(', ')||'none')+'</div>'
    +'<h3>Affected Tests ('+tests.length+')</h3><div>'+(tests.slice(0,8).join('<br>')||'none')+'</div>'
    +'<h3>Symbols</h3><div>'+(n.syms.map(s=>'<code>'+s+'</code>').join('<br>')||'none')+'</div>'
    +'<h3>Direct Outgoing</h3><div class="sub">'+(outList.join('<br>')||'none')+'</div>';
}
function renderLeft(){
  if(activeTab==='sub'){
    leftBody.innerHTML='<div style="color:#64748b;font-size:10.5px;margin:4px 4px">SUBSYSTEMS ('+D.communities.length+')</div>'
      +D.communities.map(c=>'<div class="item" data-file="'+c.hub+'"><b>'+c.label+'</b> <span class="badge">'+c.count+'f</span><div class="sub">hub: '+c.hub+' (deg '+c.deg+')</div></div>').join('')
      +'<div style="color:#64748b;font-size:10.5px;margin:10px 4px 4px">GOD NODES</div>'
      +D.godNodes.slice(0,10).map(g=>'<div class="item" data-file="'+g.path+'">'+g.path.split('/').pop()+' <span class="badge">deg '+g.deg+'</span><div class="sub">'+g.path+'</div></div>').join('');
  }else if(activeTab==='seams'){
    leftBody.innerHTML=D.seams.length?D.seams.map(s=>'<div class="item" data-file="'+s.from+'"><span class="badge '+s.kind.toLowerCase()+'">'+s.kind+'</span>'+s.target+'<div class="sub">'+s.from+' &rarr; '+s.to+'</div></div>').join(''):'<div style="color:#64748b;padding:8px">No cross-language IPC/API seams indexed.</div>';
  }else{
    leftBody.innerHTML=D.findings.length?D.findings.map(f=>'<div class="item" data-file="'+f.file+'"><span class="badge '+f.sev+'">'+f.rule+'</span>'+f.file+':'+f.line+'<div class="sub">'+f.msg+'</div></div>').join(''):'<div style="color:#34d399;padding:8px">All contract checks clean.</div>';
  }
  leftBody.querySelectorAll('[data-file]').forEach(el=>el.onclick=()=>{const n=byName.get(el.getAttribute('data-file'));if(n){selectNode(n);camX=-n.x*zoom;camY=-n.y*zoom;}});
}
document.querySelectorAll('.tab').forEach(b=>b.onclick=()=>{document.querySelectorAll('.tab').forEach(x=>x.classList.remove('active'));b.classList.add('active');activeTab=b.dataset.tab;renderLeft();});
searchEl.oninput=()=>{filter=searchEl.value.trim().toLowerCase();};
document.getElementById('resetBtn').onclick=()=>{camX=0;camY=0;zoom=1;selectNode(null);};
function resize(){const r=cv.parentElement.getBoundingClientRect();W=cv.width=Math.max(1,r.width);H=cv.height=Math.max(1,r.height);}
resize();window.onresize=resize;
const toWorld=(sx,sy)=>({x:(sx-W/2-camX)/zoom,y:(sy-H/2-camY)/zoom});
const pickNode=(sx,sy)=>{const w=toWorld(sx,sy);let best=18/zoom,hit=null;for(const n of D.nodes){const d=Math.hypot(n.x-w.x,n.y-w.y);if(d<best){best=d;hit=n;}}return hit;};
cv.onmousedown=e=>{const r=cv.getBoundingClientRect(),sx=e.clientX-r.left,sy=e.clientY-r.top;const n=pickNode(sx,sy);if(n){dragNode=n;selectNode(n);}else{panning=true;}px=sx;py=sy;};
window.onmousemove=e=>{const r=cv.getBoundingClientRect(),sx=e.clientX-r.left,sy=e.clientY-r.top;if(dragNode){const w=toWorld(sx,sy);dragNode.x=w.x;dragNode.y=w.y;dragNode.vx=0;dragNode.vy=0;}else if(panning){camX+=sx-px;camY+=sy-py;}px=sx;py=sy;};
window.onmouseup=()=>{dragNode=null;panning=false;};
cv.onwheel=e=>{e.preventDefault();const f=e.deltaY<0?1.12:0.89;zoom=Math.max(0.18,Math.min(4,zoom*f));};
renderLeft();
let stepCount=0;
function tick(){
  if(stepCount<240){
    stepCount++;
    for(let i=0;i<D.nodes.length;i++){const a=D.nodes[i];if(a===dragNode)continue;a.vx+=(-a.x)*0.002;a.vy+=(-a.y)*0.002;for(let j=i+1;j<D.nodes.length;j++){const b=D.nodes[j];let dx=a.x-b.x,dy=a.y-b.y,d2=dx*dx+dy*dy+1;if(d2<42000){const f=240/d2;a.vx+=dx*f;a.vy+=dy*f;b.vx-=dx*f;b.vy-=dy*f;}}}
    for(const e of edges){const dx=e.b.x-e.a.x,dy=e.b.y-e.a.y;e.a.vx+=dx*0.012;e.a.vy+=dy*0.012;e.b.vx-=dx*0.012;e.b.vy-=dy*0.012;}
    for(const n of D.nodes){if(n===dragNode)continue;n.vx*=0.8;n.vy*=0.8;n.x+=n.vx;n.y+=n.vy;}
  }
  const showImp=document.getElementById('tImports').checked,showCalls=document.getElementById('tCalls').checked,showSeams=document.getElementById('tSeams').checked;
  ctx.clearRect(0,0,W,H);ctx.save();ctx.translate(W/2+camX,H/2+camY);ctx.scale(zoom,zoom);
  for(const e of edges){
    const isSeam=Boolean(e.fq);if(isSeam&&!showSeams)continue;if(!isSeam&&e.k==='imports'&&!showImp)continue;if(!isSeam&&e.k==='calls'&&!showCalls)continue;
    const isH1=sel&&(e.b===sel||e.a===sel),isH2=sel&&hop1.has(e.b.id)&&hop2.has(e.a.id);
    ctx.strokeStyle=isH1?'#fbbf24':isH2?'#fb7185':isSeam?'#e879f9cc':sel?'#1e293b33':'#33415566';
    ctx.lineWidth=(isH1||isSeam?1.8:0.9)/zoom;
    ctx.beginPath();ctx.moveTo(e.a.x,e.a.y);ctx.lineTo(e.b.x,e.b.y);ctx.stroke();
  }
  for(const n of D.nodes){
    const match=!filter||n.name.toLowerCase().includes(filter)||n.cl.toLowerCase().includes(filter)||n.layer.toLowerCase().includes(filter);
    const inSel=!sel||n===sel||hop1.has(n.id)||hop2.has(n.id);
    ctx.globalAlpha=(match&&inSel)?1:0.15;
    const r=4+Math.min(11,n.d*1.15);
    ctx.fillStyle=n===sel?'#ffffff':hop1.has(n.id)?'#fbbf24':hop2.has(n.id)?'#fb7185':colors[n.c%colors.length];
    ctx.beginPath();ctx.arc(n.x,n.y,r,0,Math.PI*2);ctx.fill();
    if(n===sel||hop1.has(n.id)||n.d>=3||(filter&&match)){ctx.fillStyle='#f1f5f9';ctx.font=(10/Math.max(0.65,zoom))+'px ui-sans-serif,system-ui';ctx.fillText(n.name.split('/').pop(),n.x+r+3,n.y+3);}
  }
  ctx.restore();ctx.globalAlpha=1;requestAnimationFrame(tick);
}
tick();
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
