import { performance } from 'node:perf_hooks';
import type { BesraStore } from '../adapters/sqlite-store.js';

export interface CommunitySummary {
  clusterId: number;
  label: string;
  fileCount: number;
  hub: string;
  hubDegree: number;
}

export interface GodNodeEntry {
  relPath: string;
  clusterLabel: string;
  degree: number;
  bridgeScore: number;
}

const GENERIC_DIRS = new Set(['src', 'lib', 'app', 'pkg', 'core', 'main', 'java', 'com', 'internal']);

function pickClusterLabel(paths: readonly string[]): string {
  const counts = new Map<string, number>();
  for (const rel of paths) {
    const segs = rel.split('/').slice(0, -1);
    let picked = '';
    for (let i = segs.length - 1; i >= 0; i--) {
      const s = segs[i]!.toLowerCase();
      if (s && !GENERIC_DIRS.has(s) && s.length >= 2) {
        picked = s;
        break;
      }
    }
    if (!picked) {
      picked = (rel.split('/').pop() ?? rel).replace(/\.[^.]+$/, '').toLowerCase();
    }
    if (picked) counts.set(picked, (counts.get(picked) ?? 0) + 1);
  }
  let best = 'core';
  let bestCnt = -1;
  for (const [k, v] of [...counts.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))) {
    if (v > bestCnt) {
      bestCnt = v;
      best = k;
    }
  }
  return best;
}

/**
 * Pure-TS deterministic Label Propagation clustering over file `imports` + `calls` edges.
 * Discovers real functional subsystems and high-risk God Nodes with zero LLM or native deps.
 */
export function recomputeCommunities(store: BesraStore, onProgress?: (done: number, total: number) => void): {
  clusters: number;
  files: number;
  modularityQ: number;
  durationMs: number;
} {
  const t0 = performance.now();
  let fileRows = store.db
    .prepare("SELECT id, rel_path FROM files WHERE layer NOT IN ('doc', 'test') ORDER BY id")
    .all() as Array<{ id: number; rel_path: string }>;
  if (fileRows.length === 0) {
    fileRows = store.db
      .prepare("SELECT id, rel_path FROM files WHERE layer != 'doc' ORDER BY id")
      .all() as Array<{ id: number; rel_path: string }>;
  }

  if (fileRows.length === 0) {
    store.db.exec('DELETE FROM communities;');
    return { clusters: 0, files: 0, modularityQ: 0, durationMs: Math.round((performance.now() - t0) * 10) / 10 };
  }

  const ids: number[] = [];
  const pathById = new Map<number, string>();
  const labelById = new Map<number, number>();
  const adj = new Map<number, Map<number, number>>();
  const fanIn = new Map<number, number>();

  for (const r of fileRows) {
    const id = Number(r.id);
    ids.push(id);
    pathById.set(id, r.rel_path);
    labelById.set(id, id);
    adj.set(id, new Map());
    fanIn.set(id, 0);
  }

  const edgeRows = store.db
    .prepare(
      `SELECT from_file_id, to_file_id, kind
       FROM edges
       WHERE kind IN ('imports', 'calls') AND to_file_id IS NOT NULL AND from_file_id != to_file_id`,
    )
    .all() as Array<{ from_file_id: number; to_file_id: number; kind: string }>;

  for (const e of edgeRows) {
    const a = Number(e.from_file_id);
    const b = Number(e.to_file_id);
    if (!adj.has(a) || !adj.has(b)) continue;
    const w = e.kind === 'calls' ? 2 : 1;
    const ma = adj.get(a)!;
    const mb = adj.get(b)!;
    ma.set(b, (ma.get(b) ?? 0) + w);
    mb.set(a, (mb.get(a) ?? 0) + w);
    fanIn.set(b, (fanIn.get(b) ?? 0) + 1);
  }

  // Deterministic Newman-Girvan modularity-gain clustering (O(1) community volume updates).
  const nodeStrength = new Map<number, number>();
  const commVol = new Map<number, number>();
  let twoM = 0;
  for (const id of ids) {
    let k = 0;
    for (const w of adj.get(id)!.values()) k += w;
    nodeStrength.set(id, k);
    commVol.set(id, k);
    twoM += k;
  }

  const totalSteps = ids.length * 8;
  let step = 0;
  const wToComm = new Map<number, number>();
  for (let iter = 0; iter < 8; iter++) {
    let changed = 0;
    for (const id of ids) {
      step++;
      if (onProgress && step % 200 === 0) onProgress(Math.min(step, totalSteps), totalSteps);
      const neighbors = adj.get(id)!;
      if (neighbors.size === 0) continue;
      const ku = nodeStrength.get(id)!;
      const cur = labelById.get(id)!;
      const curVolWithoutU = (commVol.get(cur) ?? ku) - ku;
      wToComm.clear();
      for (const [nb, w] of neighbors) {
        const l = labelById.get(nb)!;
        wToComm.set(l, (wToComm.get(l) ?? 0) + w);
      }
      const modScore = (label: number, volExcl: number): number => {
        const wIn = wToComm.get(label) ?? 0;
        return twoM > 0 ? wIn - (ku * volExcl) / twoM : wIn;
      };
      let bestLabel = cur;
      let bestScore = modScore(cur, curVolWithoutU);
      for (const l of wToComm.keys()) {
        if (l === cur) continue;
        const sc = modScore(l, commVol.get(l) ?? 0);
        if (sc > bestScore + 1e-9 || (Math.abs(sc - bestScore) <= 1e-9 && l < bestLabel)) {
          bestScore = sc;
          bestLabel = l;
        }
      }
      if (bestLabel !== cur) {
        commVol.set(cur, curVolWithoutU);
        commVol.set(bestLabel, (commVol.get(bestLabel) ?? 0) + ku);
        labelById.set(id, bestLabel);
        changed++;
      }
    }
    if (changed === 0) break;
  }

  // Compute exact Newman-Girvan modularity Q in [ -0.5, 1.0 ].
  let modularityQ = 0;
  if (twoM > 0) {
    let eSum = 0;
    let volSqSum = 0;
    const seenCommVol = new Map<number, number>();
    for (const id of ids) {
      const c = labelById.get(id)!;
      seenCommVol.set(c, (seenCommVol.get(c) ?? 0) + (nodeStrength.get(id) ?? 0));
      for (const [nb, w] of adj.get(id)!) {
        if (labelById.get(nb) === c) eSum += w;
      }
    }
    for (const vol of seenCommVol.values()) volSqSum += vol * vol;
    modularityQ = Math.round(((eSum / twoM) - (volSqSum / (twoM * twoM))) * 1000) / 1000;
  }

  // Group files by final cluster label and compute stable names + bridge scores.
  const membersByCluster = new Map<number, number[]>();
  for (const id of ids) {
    const cl = labelById.get(id)!;
    const arr = membersByCluster.get(cl) ?? [];
    arr.push(id);
    membersByCluster.set(cl, arr);
  }

  const clusterNameById = new Map<number, string>();
  const sortedClusters = [...membersByCluster.entries()].sort((a, b) => b[1].length - a[1].length || a[0] - b[0]);
  const remapId = new Map<number, number>();
  const baseLabelCounts = new Map<string, number>();
  const rawNames: Array<{ cid: number; base: string; hubStem: string }> = [];
  let nextIdx = 1;
  for (const [rawId, members] of sortedClusters) {
    const cid = nextIdx++;
    remapId.set(rawId, cid);
    const memberPaths = members.map((m) => pathById.get(m)!);
    const base = pickClusterLabel(memberPaths);
    const hubPath = [...members].sort((a, b) => (adj.get(b)?.size ?? 0) - (adj.get(a)?.size ?? 0) || pathById.get(a)!.localeCompare(pathById.get(b)!))[0]!;
    const hubStem = (pathById.get(hubPath)!.split('/').pop() ?? '').replace(/\.[^.]+$/, '').toLowerCase();
    baseLabelCounts.set(base, (baseLabelCounts.get(base) ?? 0) + 1);
    rawNames.push({ cid, base, hubStem });
  }
  // Disambiguate duplicate cluster labels (e.g., two disconnected `data` components -> `data/dealdto`, `data/customerentity`).
  for (const { cid, base, hubStem } of rawNames) {
    clusterNameById.set(cid, (baseLabelCounts.get(base) ?? 0) > 1 && hubStem && hubStem !== base ? `${base}/${hubStem}` : base);
  }

  const insStmt = store.db.prepare(
    'INSERT INTO communities (file_id, cluster_id, label, degree, bridge_score) VALUES (?, ?, ?, ?, ?)',
  );
  store.transaction(() => {
    store.db.exec('DELETE FROM communities;');
    for (const id of ids) {
      const cid = remapId.get(labelById.get(id)!)!;
      const label = clusterNameById.get(cid)!;
      const neighbors = adj.get(id)!;
      const degree = neighbors.size;
      let crossNeighbors = 0;
      for (const nb of neighbors.keys()) {
        if (remapId.get(labelById.get(nb)!) !== cid) crossNeighbors++;
      }
      const inDeg = fanIn.get(id) ?? 0;
      const bridgeScore = Math.round(crossNeighbors * Math.log2(2 + inDeg) * 100) / 100;
      insStmt.run(id, cid, label, degree, bridgeScore);
    }
  });

  return {
    clusters: sortedClusters.length,
    files: ids.length,
    modularityQ,
    durationMs: Math.round((performance.now() - t0) * 10) / 10,
  };
}

export function queryCommunitiesAndGodNodes(
  store: BesraStore,
  maxClusters = 5,
  maxGodNodes = 5,
): { communities: CommunitySummary[]; godNodes: GodNodeEntry[] } {
  const clusterRows = store
    .stmt(
      `SELECT c.cluster_id, c.label, COUNT(*) AS cnt,
              (SELECT f2.rel_path FROM communities c2 JOIN files f2 ON f2.id = c2.file_id
               WHERE c2.cluster_id = c.cluster_id ORDER BY (f2.layer NOT IN ('doc', 'test')) DESC, c2.degree DESC, f2.rel_path ASC LIMIT 1) AS hub,
              MAX(c.degree) AS hub_deg
       FROM communities c
       GROUP BY c.cluster_id, c.label
       ORDER BY cnt DESC, c.cluster_id ASC
       LIMIT ?`,
    )
    .all(maxClusters) as Array<{
    cluster_id: number;
    label: string;
    cnt: number;
    hub: string | null;
    hub_deg: number;
  }>;

  const godRows = store
    .stmt(
      `SELECT f.rel_path, c.label, c.degree, c.bridge_score
       FROM communities c JOIN files f ON f.id = c.file_id
       WHERE c.degree >= 2 AND f.layer NOT IN ('doc', 'test')
       ORDER BY c.bridge_score DESC, c.degree DESC, f.rel_path ASC
       LIMIT ?`,
    )
    .all(maxGodNodes) as Array<{
    rel_path: string;
    label: string;
    degree: number;
    bridge_score: number;
  }>;

  return {
    communities: clusterRows.map((r) => ({
      clusterId: Number(r.cluster_id),
      label: r.label,
      fileCount: Number(r.cnt),
      hub: r.hub ?? '',
      hubDegree: Number(r.hub_deg),
    })),
    godNodes: godRows.map((r) => ({
      relPath: r.rel_path,
      clusterLabel: r.label,
      degree: Number(r.degree),
      bridgeScore: Number(r.bridge_score),
    })),
  };
}
