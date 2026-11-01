const CELL = { EMPTY: 0, HABITAT: 1, CORRIDOR: 2, BARRIER: 3 };

const TOOL_CONFIG = [
    { key: CELL.HABITAT, label: 'Habitat', color: '#2b8a3e' },
    { key: CELL.CORRIDOR, label: 'Corridor', color: '#2f6fdb' },
    { key: CELL.BARRIER, label: 'Barrier', color: '#2f2a25' },
    { key: CELL.EMPTY, label: 'Erase', color: '#d9d5cf' }
];

const state = {
    rows: 24,
    cols: 24,
    grid: [],
    tool: CELL.HABITAT,
    widthThreshold: 2,
    analysis: null,
    painting: false,
    theme: 'light',
    layer: 'paint',
    animationTimer: null,
    animationIndex: 0,
    animationSteps: [],
    selectedPatch: null,
    // Shortest path state
    shortestPath: {
        source: null,       // patch id (number)
        target: null,       // patch id (number)
        pathIds: [],        // ordered array of patch ids on the path
        pathCells: new Set(),// grid cell keys on the path corridor cells
        totalCost: null,
        pendingGraphClick: false // waiting for 2nd graph node click
    },
    // Per-edge weights: key = "min(a,b),max(a,b)" → number
    edgeWeights: {},
    // Pending weight modal state
    _pendingEdge: null
};

const gridCanvas = document.getElementById('gridCanvas');
const gctx = gridCanvas.getContext('2d');
const graphCanvas = document.getElementById('graphCanvas');
const graphCtx = graphCanvas.getContext('2d');
const toast = document.getElementById('toast');

const els = {
    toolButtons: document.getElementById('toolButtons'),
    rows: document.getElementById('rows'),
    cols: document.getElementById('cols'),
    widthThreshold: document.getElementById('widthThreshold'),
    statusBox: document.getElementById('statusBox'),
    patchCount: document.getElementById('patchCount'),
    linkCount: document.getElementById('linkCount'),
    largestComponent: document.getElementById('largestComponent'),
    reachableCount: document.getElementById('reachableCount'),
    patchList: document.getElementById('patchList'),
    componentSummary: document.getElementById('componentSummary'),
    timeline: document.getElementById('timeline'),
    playbackLabel: document.getElementById('playbackLabel'),
    selectedPatchLabel: document.getElementById('selectedPatchLabel'),
    liveModeLabel: document.getElementById('liveModeLabel'),
    autosummary: document.getElementById('autosummary'),
    sourceNode: document.getElementById('sourceNode'),
    targetNode: document.getElementById('targetNode'),
    findPathBtn: document.getElementById('findPathBtn'),
    clearPathBtn: document.getElementById('clearPathBtn'),
    pathResult: document.getElementById('pathResult'),
    pathTitle: document.getElementById('pathTitle'),
    pathRoute: document.getElementById('pathRoute'),
    pathCost: document.getElementById('pathCost')
};

function createGrid(r, c) {
    return Array.from({ length: r }, () => Array(c).fill(CELL.EMPTY));
}

function showToast(text) {
    toast.textContent = text;
    toast.classList.add('show');
    clearTimeout(showToast.t);
    showToast.t = setTimeout(() => toast.classList.remove('show'), 2200);
}

function setStatus(text, tone = '') {
    document.getElementById('statusBox').className = `status ${tone}`.trim();
    document.getElementById('statusBox').innerHTML = text;
}

function resizeCanvas(canvas) {
    const rect = canvas.getBoundingClientRect();
    const dpr = window.devicePixelRatio || 1;
    const w = Math.round(rect.width * dpr);
    const h = Math.round(rect.height * dpr);
    if (canvas.width !== w || canvas.height !== h) {
        canvas.width = w;
        canvas.height = h;
    }
    const ctx = canvas.getContext('2d');
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    return { width: rect.width, height: rect.height };
}

function idx(r, c) {
    return r * state.cols + c;
}

function neighbors4(r, c) {
    return [[r - 1, c], [r + 1, c], [r, c - 1], [r, c + 1]]
        .filter(([nr, nc]) => nr >= 0 && nc >= 0 && nr < state.rows && nc < state.cols);
}

// ── Edge weight helpers ──────────────────────────────────────────────────────

function edgeKey(a, b) {
    return `${Math.min(a, b)},${Math.max(a, b)}`;
}

function getEdgeWeight(a, b) {
    return state.edgeWeights[edgeKey(a, b)] ?? 1;
}

function setEdgeWeight(a, b, w) {
    state.edgeWeights[edgeKey(a, b)] = w;
}

// ── Dijkstra's shortest path on the patch graph ──────────────────────────────

function dijkstra(startId, endId, adjacency) {
    const n = adjacency.length;
    const dist = Array(n).fill(Infinity);
    const prev = Array(n).fill(null);
    const visited = new Set();
    // priority queue as sorted array [cost, nodeId]
    const pq = [];

    dist[startId] = 0;
    pq.push([0, startId]);

    while (pq.length > 0) {
        // pop minimum cost entry
        pq.sort((a, b) => a[0] - b[0]);
        const [cost, curr] = pq.shift();

        if (visited.has(curr)) continue;
        visited.add(curr);

        if (curr === endId) break;

        for (const neighbor of adjacency[curr]) {
            const w = getEdgeWeight(curr, neighbor);
            const newDist = dist[curr] + w;
            if (newDist < dist[neighbor]) {
                dist[neighbor] = newDist;
                prev[neighbor] = curr;
                pq.push([newDist, neighbor]);
            }
        }
    }

    if (dist[endId] === Infinity) {
        return { path: [], totalCost: Infinity };
    }

    // reconstruct
    const path = [];
    let cur = endId;
    while (cur !== null) {
        path.unshift(cur);
        cur = prev[cur];
    }

    return { path, totalCost: dist[endId] };
}

// Collect all corridor cells that lie between two patches along the found path
function collectPathCells(pathIds, analysis) {
    const cells = new Set();
    for (let i = 0; i < pathIds.length - 1; i++) {
        const a = pathIds[i];
        const b = pathIds[i + 1];
        // find corridor groups that touch both patches
        analysis.corridorGroups.forEach(group => {
            if (group.valid && group.touches.includes(a) && group.touches.includes(b)) {
                group.cells.forEach(([r, c]) => cells.add(`${r},${c}`));
            }
        });
        // also include the habitat cells of the patches themselves
        analysis.patches[a].cells.forEach(([r, c]) => cells.add(`${r},${c}`));
        analysis.patches[b].cells.forEach(([r, c]) => cells.add(`${r},${c}`));
    }
    return cells;
}

function runShortestPath() {
    const src = parseInt(els.sourceNode.value, 10);
    const tgt = parseInt(els.targetNode.value, 10);

    if (!state.analysis) {
        showToast('Run analysis first'); return;
    }
    if (isNaN(src) || isNaN(tgt)) {
        showToast('Select source and target patches'); return;
    }
    if (src === tgt) {
        showToast('Source and target must differ'); return;
    }

    const { path, totalCost } = dijkstra(src, tgt, state.analysis.adjacency);

    state.shortestPath.source = src;
    state.shortestPath.target = tgt;
    state.shortestPath.pathIds = path;
    state.shortestPath.totalCost = totalCost;
    state.shortestPath.pathCells = path.length > 0
        ? collectPathCells(path, state.analysis)
        : new Set();

    if (path.length === 0) {
        els.pathResult.classList.remove('hidden');
        els.pathTitle.textContent = '⚠ No path found';
        els.pathTitle.style.color = 'var(--color-error)';
        els.pathRoute.textContent = 'No valid corridor links connect these patches at the current width threshold.';
        els.pathCost.textContent = '';
    } else {
        els.pathResult.classList.remove('hidden');
        els.pathTitle.textContent = '✓ Shortest path found';
        els.pathTitle.style.color = 'var(--color-success)';
        els.pathRoute.textContent = path.map(id => `Patch ${id + 1}`).join(' → ');
        els.pathCost.textContent = `Total weight: ${totalCost.toFixed(2)}  ·  ${path.length} patches`;
    }

    // Switch to path layer automatically
    state.layer = 'path';
    document.querySelectorAll('[data-layer]').forEach(b => b.classList.remove('active'));
    document.querySelector('[data-layer="path"]')?.classList.add('active');
    els.liveModeLabel.textContent = 'Mode: path';

    drawGrid();
    drawGraph();
    showToast(path.length ? `Path: ${path.map(id => `P${id + 1}`).join('→')}` : 'No path found');
}

function clearPath() {
    state.shortestPath = {
        source: null, target: null, pathIds: [],
        pathCells: new Set(), totalCost: null, pendingGraphClick: false
    };
    els.pathResult.classList.add('hidden');
    els.sourceNode.value = '';
    els.targetNode.value = '';
    drawGrid();
    drawGraph();
    showToast('Path cleared');
}

// Populate source/target dropdowns after analysis
function populatePathSelects() {
    const patches = state.analysis?.patches || [];
    [els.sourceNode, els.targetNode].forEach(sel => {
        const prev = sel.value;
        sel.innerHTML = '<option value="">— select —</option>';
        patches.forEach(p => {
            const opt = document.createElement('option');
            opt.value = p.id;
            opt.textContent = `Patch ${p.id + 1} (${p.size} cells)`;
            sel.appendChild(opt);
        });
        sel.value = prev;
    });
}

// ── Weight modal helpers ─────────────────────────────────────────────────────

function openWeightModal(a, b) {
    state._pendingEdge = { a, b };
    document.getElementById('edgeWeightInput').value = getEdgeWeight(a, b);
    document.getElementById('weightModal').classList.add('open');
}

function initWeightModal() {
    const modal = document.getElementById('weightModal');
    document.getElementById('closeWeightModal').addEventListener('click', () => {
        modal.classList.remove('open');
        state._pendingEdge = null;
    });
    document.getElementById('cancelWeightModal').addEventListener('click', () => {
        modal.classList.remove('open');
        state._pendingEdge = null;
    });
    document.getElementById('confirmWeightModal').addEventListener('click', () => {
        if (state._pendingEdge) {
            const w = Math.max(0.1, parseFloat(document.getElementById('edgeWeightInput').value) || 1);
            setEdgeWeight(state._pendingEdge.a, state._pendingEdge.b, w);
            showToast(`Edge P${state._pendingEdge.a + 1}↔P${state._pendingEdge.b + 1} weight set to ${w}`);
        }
        modal.classList.remove('open');
        state._pendingEdge = null;
        drawGraph();
    });
    modal.addEventListener('click', e => {
        if (e.target === modal) {
            modal.classList.remove('open');
            state._pendingEdge = null;
        }
    });
}

// ── Graph canvas click: select nodes for path OR double-click edge to set weight ─

let _graphClickTimer = null;
let _graphNodePositions = []; // populated in drawGraph

function handleGraphClick(evt) {
    if (!state.analysis || !state.analysis.patches.length) return;

    const rect = graphCanvas.getBoundingClientRect();
    const scaleX = graphCanvas.getBoundingClientRect().width / graphCanvas.getBoundingClientRect().width;
    const mx = evt.clientX - rect.left;
    const my = evt.clientY - rect.top;

    // Check if click hits a node
    let hitNode = null;
    for (const node of _graphNodePositions) {
        const dx = mx - node.x;
        const dy = my - node.y;
        if (Math.sqrt(dx * dx + dy * dy) <= 26) {
            hitNode = node.p.id;
            break;
        }
    }

    if (hitNode !== null) {
        _handleNodeClick(hitNode);
        return;
    }

    // Check if click hits an edge (for weight setting)
    _handleEdgeClick(mx, my);
}

function _handleNodeClick(patchId) {
    const sp = state.shortestPath;

    if (sp.source === null) {
        // First node: set source
        sp.source = patchId;
        els.sourceNode.value = patchId;
        state.selectedPatch = patchId;
        els.selectedPatchLabel.textContent = `Patch ${patchId + 1} (source)`;
        showToast(`Source: Patch ${patchId + 1} — click target`);
        sp.pendingGraphClick = true;
        drawGraph();
        drawGrid();
    } else if (sp.pendingGraphClick && sp.target === null && patchId !== sp.source) {
        // Second node: set target and run
        sp.target = patchId;
        els.targetNode.value = patchId;
        sp.pendingGraphClick = false;
        runShortestPath();
    } else {
        // Reset and start fresh
        sp.source = patchId;
        sp.target = null;
        sp.pathIds = [];
        sp.pathCells = new Set();
        sp.totalCost = null;
        sp.pendingGraphClick = true;
        els.sourceNode.value = patchId;
        els.targetNode.value = '';
        els.pathResult.classList.add('hidden');
        state.selectedPatch = patchId;
        els.selectedPatchLabel.textContent = `Patch ${patchId + 1} (source)`;
        showToast(`Source: Patch ${patchId + 1} — click target`);
        drawGraph();
        drawGrid();
    }
}

function _handleEdgeClick(mx, my) {
    if (!state.analysis) return;
    const a = state.analysis;
    const n = _graphNodePositions;

    for (let i = 0; i < n.length; i++) {
        const neighbors = [...a.adjacency[n[i].p.id]];
        for (const j of neighbors) {
            if (j <= n[i].p.id) continue; // avoid duplicates
            const nodeJ = n.find(nd => nd.p.id === j);
            if (!nodeJ) continue;
            // distance from point to line segment
            const dist = pointToSegmentDist(mx, my, n[i].x, n[i].y, nodeJ.x, nodeJ.y);
            if (dist < 10) {
                openWeightModal(n[i].p.id, j);
                return;
            }
        }
    }
}

function pointToSegmentDist(px, py, ax, ay, bx, by) {
    const dx = bx - ax, dy = by - ay;
    const lenSq = dx * dx + dy * dy;
    if (lenSq === 0) return Math.hypot(px - ax, py - ay);
    let t = ((px - ax) * dx + (py - ay) * dy) / lenSq;
    t = Math.max(0, Math.min(1, t));
    return Math.hypot(px - (ax + t * dx), py - (ay + t * dy));
}

// ── Core data structures ─────────────────────────────────────────────────────

class UnionFind {
    constructor(n) {
        this.parent = Array.from({ length: n }, (_, i) => i);
        this.size = Array(n).fill(1);
    }
    find(x) {
        while (this.parent[x] !== x) {
            this.parent[x] = this.parent[this.parent[x]];
            x = this.parent[x];
        }
        return x;
    }
    union(a, b) {
        a = this.find(a); b = this.find(b);
        if (a === b) return false;
        if (this.size[a] < this.size[b]) [a, b] = [b, a];
        this.parent[b] = a;
        this.size[a] += this.size[b];
        return true;
    }
    compSize(x) { return this.size[this.find(x)]; }
}

function initTheme() {
    state.theme = matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light';
    document.documentElement.setAttribute('data-theme', state.theme);
    document.getElementById('themeToggle').addEventListener('click', () => {
        state.theme = state.theme === 'dark' ? 'light' : 'dark';
        document.documentElement.setAttribute('data-theme', state.theme);
        drawGrid();
        drawGraph();
    });
}

function renderMiniMap() {
    const holder = document.getElementById('miniMap');
    holder.innerHTML = '';
    const cells = [
        [8, 10, '#2b8a3e'], [16, 28, '#2b8a3e'], [22, 14, '#2f6fdb'], [22, 18, '#2f6fdb'],
        [22, 22, '#2f6fdb'], [12, 22, '#2f6fdb'], [18, 22, '#2f6fdb'], [12, 14, '#d9d5cf'],
        [14, 14, '#2f2a25'], [16, 14, '#2f2a25'], [18, 14, '#2f2a25'], [20, 14, '#2f2a25']
    ];
    cells.forEach(([r, c, color], i) => {
        const el = document.createElement('div');
        el.className = 'cell';
        el.style.left = (c * 2.3) + '%';
        el.style.top = (r * 2.3) + '%';
        el.style.width = '18px';
        el.style.height = '18px';
        el.style.background = color;
        el.style.opacity = .9;
        el.style.animation = `fadeUp .5s ease ${i * 30}ms forwards`;
        holder.appendChild(el);
    });
}

function renderToolButtons() {
    els.toolButtons.innerHTML = '';
    TOOL_CONFIG.forEach(tool => {
        const btn = document.createElement('button');
        btn.className = `btn tool-btn ${state.tool === tool.key ? 'active' : ''}`;
        btn.innerHTML = `<span class="box" style="background:${tool.color}"></span>${tool.label}`;
        btn.addEventListener('click', () => {
            state.tool = tool.key;
            renderToolButtons();
        });
        els.toolButtons.appendChild(btn);
    });
}

// ── Color for grid cells ─────────────────────────────────────────────────────

function colorForCell(value, key) {
    const invalid = state.analysis?.invalidCorridors?.has(key);
    const componentMap = state.analysis?.componentColorMap || new Map();
    const componentColor = componentMap.get(key);

    // Path layer: highlight shortest-path cells in amber
    if (state.layer === 'path') {
        if (state.shortestPath.pathCells.has(key)) return '#f59e0b';
        if (value === CELL.HABITAT) return '#2b8a3e';
        if (value === CELL.CORRIDOR) return invalid ? '#e7a61a' : '#2f6fdb';
        if (value === CELL.BARRIER) return '#2f2a25';
        return '#d9d5cf';
    }

    if (state.layer === 'width' && invalid) return '#e7a61a';
    if (state.layer === 'components' && componentColor) return componentColor;
    if (state.layer === 'reachability' && state.analysis?.visitedSet?.has(key)) return '#01696f';
    if (value === CELL.HABITAT) return '#2b8a3e';
    if (value === CELL.CORRIDOR) return invalid ? '#e7a61a' : '#2f6fdb';
    if (value === CELL.BARRIER) return '#2f2a25';
    return '#d9d5cf';
}

function drawGrid() {
    const { width, height } = resizeCanvas(gridCanvas);
    const cellW = width / state.cols;
    const cellH = height / state.rows;
    gctx.clearRect(0, 0, width, height);

    for (let r = 0; r < state.rows; r++) {
        for (let c = 0; c < state.cols; c++) {
            const key = `${r},${c}`;
            gctx.fillStyle = colorForCell(state.grid[r][c], key);
            gctx.fillRect(c * cellW, r * cellH, cellW, cellH);
            gctx.strokeStyle = 'rgba(120,112,100,0.18)';
            gctx.strokeRect(c * cellW, r * cellH, cellW, cellH);
        }
    }

    // Highlight selected patch outline
    if (state.selectedPatch != null && state.analysis) {
        gctx.strokeStyle = 'rgba(161,44,123,0.9)';
        gctx.lineWidth = 2;
        state.analysis.patches[state.selectedPatch]?.cells.forEach(([r, c]) => {
            gctx.strokeRect(c * cellW + 1, r * cellH + 1, cellW - 2, cellH - 2);
        });
    }

    // Draw animated dashes on path layer over path cells
    if (state.layer === 'path' && state.shortestPath.pathCells.size > 0) {
        gctx.save();
        gctx.strokeStyle = 'rgba(245,158,11,0.85)';
        gctx.lineWidth = 2;
        gctx.setLineDash([4, 3]);
        state.shortestPath.pathCells.forEach(key => {
            const [r, c] = key.split(',').map(Number);
            gctx.strokeRect(c * cellW + 1, r * cellH + 1, cellW - 2, cellH - 2);
        });
        gctx.setLineDash([]);
        gctx.restore();
    }
}

function pointerToCell(evt) {
    const rect = gridCanvas.getBoundingClientRect();
    const x = evt.clientX - rect.left;
    const y = evt.clientY - rect.top;
    const c = Math.floor((x / rect.width) * state.cols);
    const r = Math.floor((y / rect.height) * state.rows);
    return (r >= 0 && c >= 0 && r < state.rows && c < state.cols) ? [r, c] : null;
}

// ── Analysis ─────────────────────────────────────────────────────────────────

function computePatchComponents() {
    const patchId = Array.from({ length: state.rows }, () => Array(state.cols).fill(-1));
    const patches = [];
    let id = 0;

    for (let r = 0; r < state.rows; r++) {
        for (let c = 0; c < state.cols; c++) {
            if (state.grid[r][c] !== CELL.HABITAT || patchId[r][c] !== -1) continue;
            const queue = [[r, c]];
            patchId[r][c] = id;
            const cells = [];

            while (queue.length) {
                const [cr, cc] = queue.shift();
                cells.push([cr, cc]);
                for (const [nr, nc] of neighbors4(cr, cc)) {
                    if (state.grid[nr][nc] === CELL.HABITAT && patchId[nr][nc] === -1) {
                        patchId[nr][nc] = id;
                        queue.push([nr, nc]);
                    }
                }
            }

            const centroid = cells.reduce((a, [rr, cc]) => [a[0] + cc, a[1] + rr], [0, 0]).map(v => v / cells.length);
            patches.push({ id, cells, size: cells.length, centroid });
            id++;
        }
    }

    return { patches, patchId };
}

function computeCorridors(patchId) {
    const invalidCorridors = new Set();
    const corridorGroups = [];
    const seen = Array.from({ length: state.rows }, () => Array(state.cols).fill(false));

    for (let r = 0; r < state.rows; r++) {
        for (let c = 0; c < state.cols; c++) {
            if (state.grid[r][c] !== CELL.CORRIDOR || seen[r][c]) continue;

            const q = [[r, c]];
            seen[r][c] = true;
            const cells = [];
            const touches = new Set();
            let valid = true;

            while (q.length) {
                const [cr, cc] = q.shift();
                cells.push([cr, cc]);

                const horiz = (cc > 0 && state.grid[cr][cc - 1] === CELL.CORRIDOR ? 1 : 0) + 1 +
                    (cc < state.cols - 1 && state.grid[cr][cc + 1] === CELL.CORRIDOR ? 1 : 0);
                const vert = (cr > 0 && state.grid[cr - 1][cc] === CELL.CORRIDOR ? 1 : 0) + 1 +
                    (cr < state.rows - 1 && state.grid[cr + 1][cc] === CELL.CORRIDOR ? 1 : 0);
                const localWidth = Math.max(horiz, vert);

                if (localWidth < state.widthThreshold) {
                    invalidCorridors.add(`${cr},${cc}`);
                    valid = false;
                }

                for (const [nr, nc] of neighbors4(cr, cc)) {
                    if (state.grid[nr][nc] === CELL.CORRIDOR && !seen[nr][nc]) {
                        seen[nr][nc] = true;
                        q.push([nr, nc]);
                    }
                    if (state.grid[nr][nc] === CELL.HABITAT && patchId[nr][nc] !== -1) {
                        touches.add(patchId[nr][nc]);
                    }
                }
            }

            corridorGroups.push({ cells, touches: [...touches], valid, length: cells.length });
        }
    }

    return { corridorGroups, invalidCorridors };
}

function computeAnalysis() {
    state.widthThreshold = Math.max(1, Number(document.getElementById('widthThreshold').value) || 1);

    const { patches, patchId } = computePatchComponents();
    const { corridorGroups, invalidCorridors } = computeCorridors(patchId);

    const uf = new UnionFind(state.rows * state.cols);
    const walkable = (r, c) => state.grid[r][c] === CELL.HABITAT ||
        (state.grid[r][c] === CELL.CORRIDOR && !invalidCorridors.has(`${r},${c}`));

    for (let r = 0; r < state.rows; r++) {
        for (let c = 0; c < state.cols; c++) {
            if (walkable(r, c)) {
                for (const [nr, nc] of neighbors4(r, c)) {
                    if (walkable(nr, nc)) uf.union(idx(r, c), idx(nr, nc));
                }
            }
        }
    }

    // Build adjacency as Sets (for connectivity checks)
    const adjacency = Array.from({ length: patches.length }, () => new Set());

    // Auto-assign corridor-length-based weights if no manual weight has been set
    corridorGroups.forEach(group => {
        if (!group.valid || group.touches.length < 2) return;
        for (let i = 0; i < group.touches.length; i++) {
            for (let j = i + 1; j < group.touches.length; j++) {
                const a = group.touches[i];
                const b = group.touches[j];
                adjacency[a].add(b);
                adjacency[b].add(a);

                // Auto-weight = corridor cell count (resistance proxy) if not manually set
                const key = edgeKey(a, b);
                if (!(key in state.edgeWeights)) {
                    state.edgeWeights[key] = group.length;
                }
            }
        }
    });

    const componentColorPalette = ['#3a7d44', '#2f6fdb', '#964219', '#7a39bb', '#0f766e', '#d19900'];
    const componentColorMap = new Map();

    for (let r = 0; r < state.rows; r++) {
        for (let c = 0; c < state.cols; c++) {
            if (walkable(r, c)) {
                const root = uf.find(idx(r, c));
                componentColorMap.set(`${r},${c}`, componentColorPalette[root % componentColorPalette.length]);
            }
        }
    }

    const bfsVisited = [];
    const visitedSet = new Set();
    const patchReachable = new Set();
    const q = [];
    const parent = [];

    outer:
    for (let r = 0; r < state.rows; r++) {
        for (let c = 0; c < state.cols; c++) {
            if (walkable(r, c)) { q.push([r, c]); break outer; }
        }
    }

    const seen = Array.from({ length: state.rows }, () => Array(state.cols).fill(false));
    if (q.length) {
        const [sr, sc] = q[0];
        seen[sr][sc] = true;

        while (q.length) {
            const [cr, cc] = q.shift();
            bfsVisited.push([cr, cc]);
            visitedSet.add(`${cr},${cc}`);

            if (state.grid[cr][cc] === CELL.HABITAT && patchId[cr][cc] !== -1) {
                patchReachable.add(patchId[cr][cc]);
            }

            for (const [nr, nc] of neighbors4(cr, cc)) {
                if (!seen[nr][nc] && walkable(nr, nc)) {
                    seen[nr][nc] = true;
                    parent.push([[cr, cc], [nr, nc]]);
                    q.push([nr, nc]);
                }
            }
        }
    }

    const largestComponent = patches.length
        ? Math.max(...patches.map(p => uf.compSize(idx(p.cells[0][0], p.cells[0][1]))))
        : 0;

    const animationSteps = [];
    corridorGroups.forEach((g, i) => {
        animationSteps.push({
            title: `Check corridor ${i + 1}`,
            detail: g.valid
                ? `Touches ${g.touches.length} patches, ${g.length} cells, passes width threshold.`
                : `Rejected by width rule.`,
            cells: g.cells
        });
    });

    parent.slice(0, 24).forEach((edge, i) => {
        animationSteps.push({
            title: `BFS step ${i + 1}`,
            detail: `Expanded from (${edge[0][0]},${edge[0][1]}) to (${edge[1][0]},${edge[1][1]}).`,
            cells: [edge[1]]
        });
    });

    adjacency.forEach((set, i) => {
        const neighbors = [...set].sort((a, b) => a - b);
        animationSteps.push({
            title: `Patch ${i + 1} graph`,
            detail: set.size
                ? `Connected to ${neighbors.map(v => `Patch ${v + 1} (w=${getEdgeWeight(i, v).toFixed(1)})`).join(', ')}.`
                : 'No valid links yet.',
            patch: i
        });
    });

    state.analysis = {
        patches, patchId, corridorGroups, invalidCorridors,
        adjacency, bfsVisited, visitedSet, patchReachable,
        largestComponent, componentColorMap, animationSteps
    };
}

// ── Results rendering ────────────────────────────────────────────────────────

function animateNumbers(el, target) {
    const start = Number(el.textContent) || 0;
    const duration = 400;
    const t0 = performance.now();

    function frame(t) {
        const p = Math.min(1, (t - t0) / duration);
        el.textContent = Math.round(start + (target - start) * p);
        if (p < 1) requestAnimationFrame(frame);
    }
    requestAnimationFrame(frame);
}

function updateResults() {
    const a = state.analysis;

    if (!a) {
        ['patchCount', 'linkCount', 'largestComponent', 'reachableCount'].forEach(id =>
            document.getElementById(id).textContent = '0');
        els.patchList.innerHTML = '';
        els.componentSummary.textContent = 'Awaiting analysis';
        els.timeline.innerHTML = '';
        els.selectedPatchLabel.textContent = 'No patch selected';
        els.autosummary.textContent = 'No analysis yet';
        drawGraph();
        return;
    }

    const linkCount = a.adjacency.reduce((s, set) => s + set.size, 0) / 2;

    animateNumbers(document.getElementById('patchCount'), a.patches.length);
    animateNumbers(document.getElementById('linkCount'), linkCount);
    animateNumbers(document.getElementById('largestComponent'), a.largestComponent);
    animateNumbers(document.getElementById('reachableCount'), a.patchReachable.size);

    els.componentSummary.textContent = `${a.invalidCorridors.size} invalid cells`;
    els.autosummary.textContent = `${a.patches.length} patches · ${linkCount} links`;
    els.patchList.innerHTML = '';

    a.patches.forEach(p => {
        const neighbors = [...a.adjacency[p.id]].sort((x, y) => x - y);
        const item = document.createElement('button');
        item.className = 'patch-item';
        item.type = 'button';

        const neighborStr = neighbors.length
            ? neighbors.map(n => `P${n + 1}(w=${getEdgeWeight(p.id, n).toFixed(1)})`).join(', ')
            : 'none';

        item.innerHTML = `
            <div>
                <strong>Patch ${p.id + 1}</strong>
                <div class="hint">${p.size} habitat cells · centroid (${p.centroid[1].toFixed(1)}, ${p.centroid[0].toFixed(1)})</div>
                <div class="hint">Neighbors: ${neighborStr}</div>
            </div>
            <span class="badge">${a.patchReachable.has(p.id) ? 'reachable' : 'isolated'}</span>`;

        item.addEventListener('click', () => {
            state.selectedPatch = p.id;
            els.selectedPatchLabel.textContent = `Patch ${p.id + 1}`;
            drawGrid();
            drawGraph();
        });
        els.patchList.appendChild(item);
    });

    populatePathSelects();
    renderTimeline();

    if (a.patches.length < 2) setStatus('Only one habitat patch exists. Add more habitat or split regions with barriers.', 'warn');
    else if (linkCount === 0) setStatus('Patches found, but no valid corridor links connect them at the current width threshold.', 'err');
    else if (a.invalidCorridors.size > 0) setStatus('Connectivity computed. Some corridor cells failed the width rule. Click graph nodes to find shortest path.', 'warn');
    else setStatus('Connectivity computed. Edge weights shown on graph links. Click two patch nodes to find the shortest path.', 'ok');

    drawGraph();
    drawGrid();
}

function renderTimeline(active = -1) {
    els.timeline.innerHTML = '';
    const steps = state.analysis?.animationSteps || [];

    if (!steps.length) {
        els.timeline.innerHTML = '<div class="hint">Run analysis to populate the animated solver timeline.</div>';
        return;
    }

    steps.forEach((step, i) => {
        const el = document.createElement('div');
        el.className = `step ${i === active ? 'active' : ''}`;
        el.innerHTML = `<div class="dot"></div><div><strong>${step.title}</strong><div class="hint">${step.detail}</div></div>`;
        els.timeline.appendChild(el);
    });
}

// ── Graph drawing with weighted edges and path highlight ─────────────────────

function drawGraph() {
    const { width, height } = resizeCanvas(graphCanvas);
    graphCtx.clearRect(0, 0, width, height);
    graphCtx.fillStyle = getComputedStyle(document.documentElement).getPropertyValue('--color-surface-offset');
    graphCtx.fillRect(0, 0, width, height);

    const a = state.analysis;
    if (!a || !a.patches.length) {
        graphCtx.fillStyle = getComputedStyle(document.documentElement).getPropertyValue('--color-text-muted');
        graphCtx.font = '600 16px Satoshi, sans-serif';
        graphCtx.fillText('Run analysis to render the patch graph.', 20, 36);
        return;
    }

    const nodes = a.patches.map((p, i) => {
        const angle = (Math.PI * 2 * i) / Math.max(1, a.patches.length);
        const radius = Math.min(width, height) * 0.32;
        return {
            x: width / 2 + Math.cos(angle) * radius,
            y: height / 2 + Math.sin(angle) * radius,
            p
        };
    });

    // Store for hit-testing
    _graphNodePositions = nodes;

    const sp = state.shortestPath;
    // Build path edge set for highlight
    const pathEdges = new Set();
    for (let i = 0; i < sp.pathIds.length - 1; i++) {
        pathEdges.add(edgeKey(sp.pathIds[i], sp.pathIds[i + 1]));
    }

    // Draw edges
    nodes.forEach((node, i) => {
        [...a.adjacency[node.p.id]].forEach(j => {
            if (j < i) return;
            const nodeJ = nodes[j];
            const w = getEdgeWeight(node.p.id, j);
            const isOnPath = pathEdges.has(edgeKey(node.p.id, j));

            graphCtx.lineWidth = isOnPath ? 4 : 2;
            graphCtx.strokeStyle = isOnPath ? '#f59e0b' : '#2f6fdb';

            if (isOnPath) {
                graphCtx.setLineDash([8, 4]);
            } else {
                graphCtx.setLineDash([]);
            }

            graphCtx.beginPath();
            graphCtx.moveTo(node.x, node.y);
            graphCtx.lineTo(nodeJ.x, nodeJ.y);
            graphCtx.stroke();
            graphCtx.setLineDash([]);

            // Draw weight label at midpoint
            const mx = (node.x + nodeJ.x) / 2;
            const my = (node.y + nodeJ.y) / 2;
            const label = w === Math.round(w) ? String(w) : w.toFixed(1);

            // Badge background
            graphCtx.fillStyle = isOnPath ? '#f59e0b' : getComputedStyle(document.documentElement).getPropertyValue('--color-surface-2') || '#f9f8f5';
            const tw = graphCtx.measureText(label).width + 10;
            roundRect(graphCtx, mx - tw / 2, my - 10, tw, 20, 6);
            graphCtx.fill();

            graphCtx.fillStyle = isOnPath ? '#1a1a1a' : getComputedStyle(document.documentElement).getPropertyValue('--color-text') || '#28251d';
            graphCtx.font = `700 11px Satoshi, sans-serif`;
            graphCtx.textAlign = 'center';
            graphCtx.textBaseline = 'middle';
            graphCtx.fillText(label, mx, my);
        });
    });

    // Draw nodes
    nodes.forEach(node => {
        const highlight = state.selectedPatch === node.p.id;
        const isSource = sp.source === node.p.id;
        const isTarget = sp.target === node.p.id;
        const isOnPath = sp.pathIds.includes(node.p.id);

        let fillColor = a.patchReachable.has(node.p.id) ? '#2b8a3e' : '#964219';
        if (isSource) fillColor = '#22c55e';
        if (isTarget) fillColor = '#ef4444';
        if (isOnPath && !isSource && !isTarget) fillColor = '#f59e0b';

        const radius = highlight ? 26 : 22;

        graphCtx.fillStyle = fillColor;
        graphCtx.beginPath();
        graphCtx.arc(node.x, node.y, radius, 0, Math.PI * 2);
        graphCtx.fill();

        if (highlight || isSource || isTarget) {
            graphCtx.strokeStyle = isSource ? '#16a34a' : isTarget ? '#dc2626' : '#d163a7';
            graphCtx.lineWidth = 3;
            graphCtx.beginPath();
            graphCtx.arc(node.x, node.y, radius, 0, Math.PI * 2);
            graphCtx.stroke();
        }

        graphCtx.fillStyle = '#fff';
        graphCtx.font = '700 14px Satoshi, sans-serif';
        graphCtx.textAlign = 'center';
        graphCtx.textBaseline = 'middle';
        graphCtx.fillText(String(node.p.id + 1), node.x, node.y);

        graphCtx.fillStyle = getComputedStyle(document.documentElement).getPropertyValue('--color-text');
        graphCtx.font = '600 11px Satoshi, sans-serif';
        graphCtx.fillText(`${node.p.size}c`, node.x, node.y + 34);

        // Source/target label
        if (isSource) {
            graphCtx.fillStyle = '#22c55e';
            graphCtx.font = '700 10px Satoshi, sans-serif';
            graphCtx.fillText('FROM', node.x, node.y - 36);
        }
        if (isTarget) {
            graphCtx.fillStyle = '#ef4444';
            graphCtx.font = '700 10px Satoshi, sans-serif';
            graphCtx.fillText('TO', node.x, node.y - 36);
        }
    });

    // Hint when waiting for second click
    if (sp.pendingGraphClick && sp.source !== null && sp.target === null) {
        graphCtx.fillStyle = getComputedStyle(document.documentElement).getPropertyValue('--color-primary') || '#01696f';
        graphCtx.font = '600 13px Satoshi, sans-serif';
        graphCtx.textAlign = 'center';
        graphCtx.textBaseline = 'top';
        graphCtx.fillText('Click a target patch node', width / 2, 8);
    }
}

// Utility: draw rounded rect path
function roundRect(ctx, x, y, w, h, r) {
    ctx.beginPath();
    ctx.moveTo(x + r, y);
    ctx.lineTo(x + w - r, y);
    ctx.quadraticCurveTo(x + w, y, x + w, y + r);
    ctx.lineTo(x + w, y + h - r);
    ctx.quadraticCurveTo(x + w, y + h, x + w - r, y + h);
    ctx.lineTo(x + r, y + h);
    ctx.quadraticCurveTo(x, y + h, x, y + h - r);
    ctx.lineTo(x, y + r);
    ctx.quadraticCurveTo(x, y, x + r, y);
    ctx.closePath();
}

// ── Analysis trigger ─────────────────────────────────────────────────────────

function analyze() {
    computeAnalysis();
    updateResults();
    showToast('Landscape analyzed');
}

function playAnimation() {
    if (!state.analysis) analyze();

    clearInterval(state.animationTimer);
    state.animationIndex = 0;
    const steps = state.analysis?.animationSteps || [];
    if (!steps.length) return;

    els.playbackLabel.textContent = 'playing';

    state.animationTimer = setInterval(() => {
        if (state.animationIndex >= steps.length) {
            clearInterval(state.animationTimer);
            els.playbackLabel.textContent = 'done';
            renderTimeline();
            drawGrid();
            drawGraph();
            return;
        }

        const step = steps[state.animationIndex];
        renderTimeline(state.animationIndex);

        if (typeof step.patch === 'number') {
            state.selectedPatch = step.patch;
            els.selectedPatchLabel.textContent = `Patch ${step.patch + 1}`;
        }

        if (step.cells?.length) {
            const overlaySet = new Set(step.cells.map(([r, c]) => `${r},${c}`));
            if (state.analysis) state.analysis.visitedSet = new Set([...state.analysis.visitedSet, ...overlaySet]);
        }

        drawGrid();
        drawGraph();
        state.animationIndex++;
    }, 500);
}

function pauseAnimation() {
    clearInterval(state.animationTimer);
    els.playbackLabel.textContent = 'paused';
}

// ── Grid management ──────────────────────────────────────────────────────────

function rebuildGrid() {
    state.rows = Math.max(8, Math.min(60, Number(document.getElementById('rows').value) || 24));
    state.cols = Math.max(8, Math.min(60, Number(document.getElementById('cols').value) || 24));
    state.grid = createGrid(state.rows, state.cols);
    state.analysis = null;
    state.selectedPatch = null;
    state.edgeWeights = {};
    clearPath();
    updateResults();
    drawGrid();
    drawGraph();
    setStatus(`Created a fresh ${state.rows}×${state.cols} grid.`);
}

function clearMap() {
    state.grid = createGrid(state.rows, state.cols);
    state.analysis = null;
    state.selectedPatch = null;
    state.edgeWeights = {};
    clearPath();
    updateResults();
    drawGrid();
    drawGraph();
    setStatus('Grid cleared. Paint a new landscape.');
}

function loadSample() {
    state.rows = 24;
    state.cols = 24;
    document.getElementById('rows').value = 24;
    document.getElementById('cols').value = 24;
    state.grid = createGrid(24, 24);
    state.edgeWeights = {};

    for (let r = 4; r <= 8; r++) for (let c = 3; c <= 7; c++) state.grid[r][c] = CELL.HABITAT;
    for (let r = 14; r <= 18; r++) for (let c = 16; c <= 20; c++) state.grid[r][c] = CELL.HABITAT;
    for (let r = 9; r <= 13; r++) for (let c = 10; c <= 13; c++) state.grid[r][c] = CELL.BARRIER;
    for (let r = 8; r <= 16; r++) state.grid[r][10] = CELL.CORRIDOR;
    for (let c = 10; c <= 16; c++) state.grid[16][c] = CELL.CORRIDOR;
    for (let r = 8; r <= 16; r++) state.grid[r][11] = CELL.CORRIDOR;
    state.grid[12][11] = CELL.EMPTY;

    state.analysis = null;
    state.selectedPatch = null;
    clearPath();
    updateResults();
    drawGrid();
    drawGraph();
    setStatus('Sample loaded. Try width 2 and width 1, then run Analyze and click two patch nodes to find the shortest path.', 'warn');
    showToast('Demo landscape loaded');
}

// ── Export / Import ──────────────────────────────────────────────────────────

function exportJSON() {
    const payload = {
        rows: state.rows,
        cols: state.cols,
        widthThreshold: Number(document.getElementById('widthThreshold').value) || 1,
        grid: state.grid,
        edgeWeights: state.edgeWeights
    };
    const blob = new Blob([JSON.stringify(payload, null, 2)], { type: 'application/json' });
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = 'habitat-connectivity-plan.json';
    a.click();
    URL.revokeObjectURL(a.href);
    showToast('JSON exported');
}

function exportPNG() {
    gridCanvas.toBlob(blob => {
        const a = document.createElement('a');
        a.href = URL.createObjectURL(blob);
        a.download = 'habitat-connectivity-grid.png';
        a.click();
        URL.revokeObjectURL(a.href);
        showToast('PNG exported');
    });
}

function exportReport() {
    const a = state.analysis;
    const linkCount = a ? a.adjacency.reduce((s, set) => s + set.size, 0) / 2 : 0;
    const sp = state.shortestPath;

    const lines = [
        'Habitat Connectivity Report',
        '===========================',
        `Rows: ${state.rows}`,
        `Cols: ${state.cols}`,
        `Width threshold: ${document.getElementById('widthThreshold').value}`,
        `Patches: ${a ? a.patches.length : 0}`,
        `Valid links: ${linkCount}`,
        `Largest component: ${a ? a.largestComponent : 0}`,
        `Reachable patches: ${a ? a.patchReachable.size : 0}`,
        `Invalid corridor cells: ${a ? a.invalidCorridors.size : 0}`,
        '',
        'Edge weights:',
        ...Object.entries(state.edgeWeights).map(([k, v]) => {
            const [a, b] = k.split(',');
            return `  Patch ${parseInt(a) + 1} ↔ Patch ${parseInt(b) + 1}: ${v}`;
        }),
        '',
        sp.pathIds.length
            ? `Shortest path: ${sp.pathIds.map(id => `Patch ${id + 1}`).join(' → ')} (total weight: ${sp.totalCost?.toFixed(2)})`
            : 'Shortest path: not computed'
    ].join('\n');

    const blob = new Blob([lines], { type: 'text/plain' });
    const link = document.createElement('a');
    link.href = URL.createObjectURL(blob);
    link.download = 'habitat-connectivity-report.txt';
    link.click();
    URL.revokeObjectURL(link.href);
    showToast('Report exported');
}

function importJSON(file) {
    const reader = new FileReader();
    reader.onload = () => {
        try {
            const data = JSON.parse(reader.result);
            state.rows = data.rows;
            state.cols = data.cols;
            state.grid = data.grid;
            state.edgeWeights = data.edgeWeights || {};
            document.getElementById('rows').value = data.rows;
            document.getElementById('cols').value = data.cols;
            document.getElementById('widthThreshold').value = data.widthThreshold || 2;
            state.analysis = null;
            state.selectedPatch = null;
            clearPath();
            updateResults();
            drawGrid();
            drawGraph();
            setStatus('Plan imported successfully.', 'ok');
            showToast('JSON imported');
        } catch (e) {
            setStatus('Import failed. Please use a valid planner JSON file.', 'err');
        }
    };
    reader.readAsText(file);
}

// ── Undo / Redo ──────────────────────────────────────────────────────────────

const history = { stack: [], index: -1 };

function pushUndo() {
    history.stack = history.stack.slice(0, history.index + 1);
    history.stack.push(JSON.parse(JSON.stringify(state.grid)));
    history.index++;
    if (history.stack.length > 50) { history.stack.shift(); history.index--; }
}

function undo() {
    if (history.index <= 0) return;
    history.index--;
    state.grid = JSON.parse(JSON.stringify(history.stack[history.index]));
    state.analysis = null;
    updateResults(); drawGrid(); drawGraph();
    showToast('Undo');
}

function redo() {
    if (history.index >= history.stack.length - 1) return;
    history.index++;
    state.grid = JSON.parse(JSON.stringify(history.stack[history.index]));
    state.analysis = null;
    updateResults(); drawGrid(); drawGraph();
    showToast('Redo');
}

// ── Paint with undo tracking ─────────────────────────────────────────────────

let paintStrokeStarted = false;

function paintAt(evt) {
    if (!paintStrokeStarted) { pushUndo(); paintStrokeStarted = true; }
    const cell = pointerToCell(evt);
    if (!cell) return;
    const [r, c] = cell;
    state.grid[r][c] = state.tool;
    state.analysis = null;
    state.selectedPatch = null;
    updateResults(); drawGrid(); drawGraph();
}

// ── Particles ────────────────────────────────────────────────────────────────

function initParticles() {
    const canvas = document.getElementById('particleCanvas');
    if (!canvas) return;
    const ctx = canvas.getContext('2d');
    let particles = [];
    const COUNT = 50;

    function resize() { canvas.width = window.innerWidth; canvas.height = window.innerHeight; }
    resize();
    window.addEventListener('resize', resize);

    for (let i = 0; i < COUNT; i++) {
        particles.push({
            x: Math.random() * canvas.width,
            y: Math.random() * canvas.height,
            r: Math.random() * 2.5 + 1,
            dx: (Math.random() - 0.5) * 0.4,
            dy: (Math.random() - 0.5) * 0.4,
            o: Math.random() * 0.5 + 0.2
        });
    }

    function draw() {
        ctx.clearRect(0, 0, canvas.width, canvas.height);
        const isDark = state.theme === 'dark';
        particles.forEach(p => {
            p.x += p.dx; p.y += p.dy;
            if (p.x < 0) p.x = canvas.width;
            if (p.x > canvas.width) p.x = 0;
            if (p.y < 0) p.y = canvas.height;
            if (p.y > canvas.height) p.y = 0;
            ctx.beginPath();
            ctx.arc(p.x, p.y, p.r, 0, Math.PI * 2);
            ctx.fillStyle = isDark ? `rgba(79,152,163,${p.o})` : `rgba(1,105,111,${p.o})`;
            ctx.fill();
        });

        for (let i = 0; i < particles.length; i++) {
            for (let j = i + 1; j < particles.length; j++) {
                const dx = particles[i].x - particles[j].x;
                const dy = particles[i].y - particles[j].y;
                const dist = Math.sqrt(dx * dx + dy * dy);
                if (dist < 120) {
                    ctx.beginPath();
                    ctx.moveTo(particles[i].x, particles[i].y);
                    ctx.lineTo(particles[j].x, particles[j].y);
                    ctx.strokeStyle = isDark
                        ? `rgba(79,152,163,${0.12 * (1 - dist / 120)})`
                        : `rgba(1,105,111,${0.1 * (1 - dist / 120)})`;
                    ctx.lineWidth = 0.8;
                    ctx.stroke();
                }
            }
        }
        requestAnimationFrame(draw);
    }
    draw();
}

// ── Scroll-reveal ────────────────────────────────────────────────────────────

function initReveal() {
    const observer = new IntersectionObserver((entries) => {
        entries.forEach(entry => {
            if (entry.isIntersecting) entry.target.classList.add('visible');
        });
    }, { threshold: 0.12 });
    document.querySelectorAll('.reveal').forEach(el => observer.observe(el));
}

// ── Hamburger ────────────────────────────────────────────────────────────────

function initHamburger() {
    const btn = document.getElementById('hamburgerBtn');
    const drawer = document.getElementById('mobileDrawer');
    if (!btn || !drawer) return;
    btn.addEventListener('click', () => {
        btn.classList.toggle('open');
        drawer.classList.toggle('open');
        btn.setAttribute('aria-expanded', drawer.classList.contains('open'));
    });
    drawer.querySelectorAll('a').forEach(a => {
        a.addEventListener('click', () => {
            btn.classList.remove('open');
            drawer.classList.remove('open');
            btn.setAttribute('aria-expanded', 'false');
        });
    });
}

// ── Keyboard shortcuts ────────────────────────────────────────────────────────

function initShortcuts() {
    const modal = document.getElementById('shortcutsModal');
    const openBtn = document.getElementById('shortcutsBtn');
    const closeBtn = document.getElementById('closeShortcuts');
    if (openBtn && modal) openBtn.addEventListener('click', () => modal.classList.add('open'));
    if (closeBtn && modal) closeBtn.addEventListener('click', () => modal.classList.remove('open'));
    if (modal) modal.addEventListener('click', e => { if (e.target === modal) modal.classList.remove('open'); });

    document.addEventListener('keydown', e => {
        if (e.target.tagName === 'INPUT' || e.target.tagName === 'TEXTAREA' || e.target.tagName === 'SELECT') return;
        if (e.ctrlKey && e.key === 'z') { e.preventDefault(); undo(); return; }
        if (e.ctrlKey && e.key === 'y') { e.preventDefault(); redo(); return; }
        switch (e.key) {
            case '1': state.tool = CELL.HABITAT; renderToolButtons(); showToast('Habitat brush'); break;
            case '2': state.tool = CELL.CORRIDOR; renderToolButtons(); showToast('Corridor brush'); break;
            case '3': state.tool = CELL.BARRIER; renderToolButtons(); showToast('Barrier brush'); break;
            case '4': state.tool = CELL.EMPTY; renderToolButtons(); showToast('Eraser'); break;
            case 'a': case 'A': analyze(); break;
            case 'p': case 'P': playAnimation(); break;
            case ' ': e.preventDefault(); pauseAnimation(); break;
            case 'c': case 'C': clearMap(); break;
            case 's': case 'S': loadSample(); break;
            case 't': case 'T':
                state.theme = state.theme === 'dark' ? 'light' : 'dark';
                document.documentElement.setAttribute('data-theme', state.theme);
                drawGrid(); drawGraph(); break;
            case '?': if (modal) modal.classList.toggle('open'); break;
        }
    });
}

// ── Tutorial ─────────────────────────────────────────────────────────────────

function initTutorial() {
    const overlay = document.getElementById('tutorialOverlay');
    const content = document.getElementById('tutorialContent');
    const indicator = document.getElementById('tutorialStepIndicator');
    const nextBtn = document.getElementById('tutorialNext');
    const skipBtn = document.getElementById('tutorialSkip');
    const startBtn = document.getElementById('startTutorialBtn');
    if (!overlay || !startBtn) return;

    const steps = [
        { title: 'Welcome!', body: 'This tutorial will walk you through the Habitat Connectivity Planner in 5 quick steps.' },
        { title: 'Paint the grid', body: 'Select a brush from the toolbar (Habitat, Corridor, Barrier, Erase) and click or drag on the grid to paint.' },
        { title: 'Adjust settings', body: 'Change the grid size and minimum corridor width in the "Grid setup" panel on the left.' },
        { title: 'Run analysis', body: 'Click "Analyze" to run BFS + Union-Find. Edge weights are auto-assigned based on corridor length (shorter = lower cost).' },
        { title: 'Find shortest path', body: 'Click two patch nodes in the graph (or use the dropdowns) to run Dijkstra\'s algorithm and see the optimal corridor highlighted. Double-click an edge to set a custom weight.' }
    ];
    let current = 0;

    function show(i) {
        current = i;
        indicator.textContent = `Step ${i + 1} of ${steps.length}`;
        content.innerHTML = `<h4>${steps[i].title}</h4><p>${steps[i].body}</p>`;
        nextBtn.textContent = i < steps.length - 1 ? 'Next →' : 'Finish ✓';
        document.getElementById('tutorialTooltip').style.top = '50%';
        document.getElementById('tutorialTooltip').style.left = '50%';
        document.getElementById('tutorialTooltip').style.transform = 'translate(-50%, -50%) scale(1)';
    }

    startBtn.addEventListener('click', () => { overlay.classList.add('open'); show(0); });
    nextBtn.addEventListener('click', () => {
        if (current < steps.length - 1) show(current + 1);
        else overlay.classList.remove('open');
    });
    skipBtn.addEventListener('click', () => overlay.classList.remove('open'));
}

// ── Counter animation ────────────────────────────────────────────────────────

function initCounters() {
    const counters = document.querySelectorAll('.counter');
    const observer = new IntersectionObserver((entries) => {
        entries.forEach(entry => {
            if (entry.isIntersecting) {
                const el = entry.target;
                const target = parseInt(el.dataset.target, 10);
                const duration = 1200;
                const t0 = performance.now();
                function frame(t) {
                    const p = Math.min(1, (t - t0) / duration);
                    const ease = 1 - Math.pow(1 - p, 3);
                    el.textContent = Math.round(target * ease);
                    if (p < 1) requestAnimationFrame(frame);
                }
                requestAnimationFrame(frame);
                observer.unobserve(el);
            }
        });
    }, { threshold: 0.5 });
    counters.forEach(c => observer.observe(c));
}

// ── Scroll-to-top ────────────────────────────────────────────────────────────

function initScrollTop() {
    const btn = document.getElementById('scrollTopBtn');
    if (!btn) return;
    window.addEventListener('scroll', () => btn.classList.toggle('visible', window.scrollY > 400));
    btn.addEventListener('click', () => window.scrollTo({ top: 0, behavior: 'smooth' }));
}

// ── Event binding ─────────────────────────────────────────────────────────────

function bindEvents() {
    gridCanvas.addEventListener('pointerdown', e => {
        state.painting = true;
        paintStrokeStarted = false;
        paintAt(e);
    });
    window.addEventListener('pointerup', () => { state.painting = false; paintStrokeStarted = false; });
    gridCanvas.addEventListener('pointermove', e => { if (state.painting) paintAt(e); });

    document.getElementById('resizeBtn').addEventListener('click', rebuildGrid);
    document.getElementById('sampleBtn').addEventListener('click', loadSample);
    document.getElementById('loadHeroSample').addEventListener('click', () => { loadSample(); location.hash = '#planner'; });
    document.getElementById('clearBtn').addEventListener('click', clearMap);
    document.getElementById('analyzeBtn').addEventListener('click', analyze);
    document.getElementById('animateBtn').addEventListener('click', playAnimation);
    document.getElementById('pauseBtn').addEventListener('click', pauseAnimation);
    document.getElementById('exportJsonBtn').addEventListener('click', exportJSON);
    document.getElementById('exportPngBtn').addEventListener('click', exportPNG);
    document.getElementById('exportReportBtn').addEventListener('click', exportReport);
    document.getElementById('importJsonBtn').addEventListener('click', () => document.getElementById('importFile').click());
    document.getElementById('undoBtn').addEventListener('click', undo);
    document.getElementById('redoBtn').addEventListener('click', redo);
    document.getElementById('importFile').addEventListener('change', e => {
        const file = e.target.files[0];
        if (file) importJSON(file);
        e.target.value = '';
    });

    // Shortest path controls
    els.findPathBtn.addEventListener('click', runShortestPath);
    els.clearPathBtn.addEventListener('click', clearPath);

    // Graph canvas click for node selection and edge weight
    graphCanvas.addEventListener('click', handleGraphClick);

    document.querySelectorAll('[data-layer]').forEach(btn => {
        btn.addEventListener('click', () => {
            document.querySelectorAll('[data-layer]').forEach(b => b.classList.remove('active'));
            btn.classList.add('active');
            state.layer = btn.dataset.layer;
            els.liveModeLabel.textContent = `Mode: ${state.layer}`;
            drawGrid();
        });
    });

    window.addEventListener('resize', () => { drawGrid(); drawGraph(); });
}

// ── Init ──────────────────────────────────────────────────────────────────────

function init() {
    state.grid = createGrid(state.rows, state.cols);
    pushUndo();
    renderMiniMap();
    renderToolButtons();
    initTheme();
    bindEvents();
    initWeightModal();
    drawGrid();
    drawGraph();
    initParticles();
    initReveal();
    initHamburger();
    initShortcuts();
    initTutorial();
    initCounters();
    initScrollTop();
}

window.addEventListener('DOMContentLoaded', () => {
    document.querySelectorAll('.metric, .feature, .stat, .panel, .card').forEach((el, i) => {
        el.style.animation = `fadeUp .45s ease ${i * 35}ms both`;
    });
});

init();