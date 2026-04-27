/**
 * Knowledge Graph Swarm — dashboard + graph + shared helpers
 */
(function () {
  const STORAGE_KEY = "kg_swarm_use_agents";

  const STATE_ORDER = [
    "INIT",
    "EXTRACTING",
    "VALIDATING",
    "DEDUPLICATING",
    "CURATING",
    "EVALUATING",
    "COMPLETED",
  ];

  function getUseAgents() {
    const v = localStorage.getItem(STORAGE_KEY);
    if (v === null) return true;
    return v === "true";
  }

  function setUseAgents(val) {
    localStorage.setItem(STORAGE_KEY, String(val));
  }

  function typeColor(type) {
    const t = (type || "").toLowerCase();
    if (t === "person") return "#3b82f6";
    if (t === "organization") return "#a855f7";
    if (t === "location") return "#22c55e";
    if (t === "event") return "#eab308";
    return "#64748b";
  }

  function graphToVisData(graph) {
    if (!graph || !graph.nodes) {
      return { nodes: [], edges: [] };
    }
    const degree = {};
    (graph.edges || []).forEach((e) => {
      degree[e.source] = (degree[e.source] || 0) + 1;
      degree[e.target] = (degree[e.target] || 0) + 1;
    });
    const nodes = graph.nodes.map((n) => {
      const d = degree[n.id] || 0;
      const size = Math.max(14, Math.min(32, 18 + d * 2));
      return {
        id: n.id,
        label: n.name,
        title: `${n.name}\n${n.type}`,
        color: { background: typeColor(n.type), border: "#1e293b" },
        font: { color: "#f8fafc" },
        value: d,
        size,
        type: n.type,
      };
    });
    const edges = (graph.edges || []).map((e, i) => ({
      id: "e" + i,
      from: e.source,
      to: e.target,
      label: e.relation || "",
      arrows: "to",
      font: { align: "middle", color: "#cbd5e1", size: 11 },
      color: { color: "rgba(148,163,184,0.6)" },
    }));
    return { nodes, edges };
  }

  function updateMetrics(elPrefix, metrics) {
    if (!metrics) return;
    const set = (id, val) => {
      const el = document.getElementById(elPrefix + id);
      if (el) el.textContent = val != null ? String(val) : "—";
    };
    set("Nodes", metrics.node_count);
    set("Edges", metrics.edge_count);
    const acc = metrics.accuracy ?? metrics.validation_accuracy;
    set("Accuracy", acc != null ? acc : "—");
    set("Duplicates", metrics.duplicates_removed != null ? metrics.duplicates_removed : "—");
  }

  function renderStateMachine(activeIndex, doneThrough) {
    const pills = document.querySelectorAll(".state-pill");
    pills.forEach((p, i) => {
      p.classList.remove("active", "done");
      if (i < doneThrough) p.classList.add("done");
    });
    if (activeIndex >= 0 && pills[activeIndex]) {
      pills[activeIndex].classList.add("active");
    }
  }

  let stateAnimTimer = null;

  function animateStatesDuringProcessing() {
    let idx = 0;
    renderStateMachine(0, 0);
    stateAnimTimer = setInterval(() => {
      idx = Math.min(idx + 1, STATE_ORDER.length - 2);
      renderStateMachine(idx, idx);
      if (idx >= STATE_ORDER.length - 2) idx = 1;
    }, 550);
  }

  function stopStateAnim() {
    if (stateAnimTimer) {
      clearInterval(stateAnimTimer);
      stateAnimTimer = null;
    }
  }

  function finalizeStates() {
    stopStateAnim();
    const last = STATE_ORDER.length - 1;
    renderStateMachine(last, last);
  }

  /** Dashboard */
  function initDashboard() {
    const preview = document.getElementById("graph-network");
    if (preview && typeof vis !== "undefined" && !window.__kgNetwork) {
      window.__kgNetwork = new vis.Network(
        preview,
        { nodes: [], edges: [] },
        {
          nodes: { shape: "dot", size: 20 },
          edges: { smooth: { type: "continuous" } },
          physics: { stabilization: { iterations: 100 } },
          interaction: { hover: true, navigationButtons: true },
        }
      );
    }

    const chat = document.getElementById("chat-messages");
    const input = document.getElementById("chat-input");
    const sendBtn = document.getElementById("btn-send");
    const fileInput = document.getElementById("file-input");
    const toggle = document.getElementById("toggle-agents");
    const qaInput = document.getElementById("qa-input");
    const qaAskBtn = document.getElementById("qa-ask-btn");
    const qaAnswer = document.getElementById("qa-answer");

    if (toggle) {
      toggle.checked = getUseAgents();
      toggle.addEventListener("change", () => {
        setUseAgents(toggle.checked);
        refreshDisplayFromStore();
      });
    }

    window.__kgLastPayload = null;

    function appendBubble(text, role) {
      const div = document.createElement("div");
      div.className = "bubble " + (role === "user" ? "user" : "system");
      div.textContent = text;
      chat.appendChild(div);
      chat.scrollTop = chat.scrollHeight;
      return div;
    }

    function appendProcessing() {
      const div = document.createElement("div");
      div.className = "bubble system processing";
      div.innerHTML = '<span class="spinner"></span> Processing…';
      chat.appendChild(div);
      chat.scrollTop = chat.scrollHeight;
      return div;
    }

    function updateComparisonTable(payload) {
      if (!payload) return;
      const base = payload.without_agents && payload.without_agents.metrics;
      const swarm = payload.with_agents && payload.with_agents.metrics;
      const setText = (id, v) => {
        const el = document.getElementById(id);
        if (el) el.textContent = v != null ? String(v) : "—";
      };
      if (base) {
        setText("cmp-baseline-nodes", base.node_count);
        setText("cmp-baseline-edges", base.edge_count);
        setText("cmp-baseline-dupes", base.duplicates_removed);
        setText("cmp-baseline-acc", base.accuracy ?? base.validation_accuracy);
      }
      if (swarm) {
        setText("cmp-swarm-nodes", swarm.node_count);
        setText("cmp-swarm-edges", swarm.edge_count);
        setText("cmp-swarm-dupes", swarm.duplicates_removed);
        setText("cmp-swarm-acc", swarm.accuracy ?? swarm.validation_accuracy);
      }
    }

    function refreshDisplayFromStore() {
      const p = window.__kgLastPayload;
      if (!p) return;
      const useAgents = getUseAgents();
      const branch = useAgents ? p.with_agents : p.without_agents;
      if (!branch) return;
      updateMetrics("m-", branch.metrics);
      updateComparisonTable(p);
      if (window.__kgNetwork && branch.graph) {
        window.__kgNetwork.setData(graphToVisData(branch.graph));
      }
    }

    async function askQuestion(q) {
      const question = (q || "").trim();
      if (!question) return;
      if (qaAnswer) {
        qaAnswer.textContent = "Thinking…";
        qaAnswer.classList.remove("muted");
      }
      try {
        const res = await fetch("/api/qa", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ question, use_agents: getUseAgents() }),
        });
        const data = await res.json();
        if (!data.ok) {
          if (qaAnswer) qaAnswer.textContent = data.error || "Failed to answer.";
          return;
        }
        if (qaAnswer) qaAnswer.textContent = data.answer || "Answer not found in knowledge graph";
      } catch (e) {
        if (qaAnswer) qaAnswer.textContent = "Failed to answer (network error).";
      }
    }

    if (qaAskBtn) {
      qaAskBtn.addEventListener("click", () => askQuestion(qaInput ? qaInput.value : ""));
    }
    if (qaInput) {
      qaInput.addEventListener("keydown", (e) => {
        if (e.key === "Enter") {
          e.preventDefault();
          askQuestion(qaInput.value);
        }
      });
    }

    async function processText(text) {
      if (!text.trim()) return;
      appendBubble(text, "user");
      const procEl = appendProcessing();
      animateStatesDuringProcessing();
      if (sendBtn) sendBtn.disabled = true;
      if (fileInput) fileInput.disabled = true;

      try {
        const res = await fetch("/api/process", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ text }),
        });
        const data = await res.json();
        procEl.remove();
        stopStateAnim();
        finalizeStates();
        if (sendBtn) sendBtn.disabled = false;
        if (fileInput) fileInput.disabled = false;

        if (!data.ok) {
          appendBubble("Error: " + (data.error || "Unknown"), "system");
          return;
        }

        window.__kgLastPayload = data;
        appendBubble(data.summary || "Done.", "system");
        refreshDisplayFromStore();

        if (window.__kgNetwork) {
          const branch = getUseAgents() ? data.with_agents : data.without_agents;
          const g = graphToVisData(branch.graph);
          window.__kgNetwork.setData(g);
        }
      } catch (e) {
        procEl.remove();
        stopStateAnim();
        if (sendBtn) sendBtn.disabled = false;
        if (fileInput) fileInput.disabled = false;
        appendBubble("Network error: " + e, "system");
      }
    }

    sendBtn &&
      sendBtn.addEventListener("click", () => {
        const t = input.value;
        input.value = "";
        processText(t);
      });

    input &&
      input.addEventListener("keydown", (e) => {
        if (e.key === "Enter" && !e.shiftKey) {
          e.preventDefault();
          const t = input.value;
          input.value = "";
          processText(t);
        }
      });

    fileInput &&
      fileInput.addEventListener("change", async () => {
        const f = fileInput.files && fileInput.files[0];
        if (!f) return;
        const procEl = appendProcessing();
        animateStatesDuringProcessing();
        if (sendBtn) sendBtn.disabled = true;
        fileInput.disabled = true;
        const fd = new FormData();
        fd.append("file", f);
        try {
          const res = await fetch("/api/upload", { method: "POST", body: fd });
          const data = await res.json();
          procEl.remove();
          stopStateAnim();
          finalizeStates();
          if (sendBtn) sendBtn.disabled = false;
          fileInput.disabled = false;
          if (!data.ok) {
            appendBubble("Upload error: " + (data.error || ""), "system");
            return;
          }
          if (data.text) appendBubble("[Uploaded file content loaded]", "user");
          window.__kgLastPayload = data;
          appendBubble(data.summary || "Done.", "system");
          refreshDisplayFromStore();
          if (window.__kgNetwork) {
            const branch = getUseAgents() ? data.with_agents : data.without_agents;
            window.__kgNetwork.setData(graphToVisData(branch.graph));
          }
        } catch (e) {
          procEl.remove();
          stopStateAnim();
          if (sendBtn) sendBtn.disabled = false;
          fileInput.disabled = false;
          appendBubble("Upload failed: " + e, "system");
        }
        fileInput.value = "";
      });

    // Restore last run from server
    fetch("/api/last")
      .then((r) => r.json())
      .then((data) => {
        if (data.ok && data.with_agents) {
          window.__kgLastPayload = data;
          refreshDisplayFromStore();
          if (window.__kgNetwork) {
            const branch = getUseAgents() ? data.with_agents : data.without_agents;
            window.__kgNetwork.setData(graphToVisData(branch.graph));
          }
          if (qaAnswer) {
            qaAnswer.textContent = "Answer will appear here.";
            qaAnswer.classList.add("muted");
          }
        }
      })
      .catch(() => {});

    window.refreshMetrics = refreshDisplayFromStore;
  }

  /** Graph page */
  function initGraphPage() {
    const container = document.getElementById("graph-network");
    const toggle = document.getElementById("toggle-agents");
    const searchInput = document.getElementById("graph-search");
    const searchBtn = document.getElementById("btn-graph-search");
    const exportBtn = document.getElementById("btn-export-graph");
    const filterPerson = document.getElementById("filter-person");
    const filterOrg = document.getElementById("filter-org");
    const filterLoc = document.getElementById("filter-loc");
    const filterEvent = document.getElementById("filter-event");
    const nodeInfo = document.getElementById("graph-node-info");
    if (!container || typeof vis === "undefined") return;

    const options = {
      nodes: { shape: "dot", size: 22, borderWidth: 2 },
      edges: { smooth: { type: "continuous" } },
      physics: {
        enabled: true,
        stabilization: { iterations: 120 },
      },
      interaction: { hover: true, navigationButtons: true, keyboard: true },
    };

    const net = new vis.Network(container, { nodes: [], edges: [] }, options);
    window.__kgNetwork = net;

    let fullGraph = null;

    if (toggle) {
      toggle.checked = getUseAgents();
      toggle.addEventListener("change", () => {
        setUseAgents(toggle.checked);
        loadGraphForToggle();
      });
    }

    function applyFiltersAndRender() {
      if (!fullGraph) return;
      const allowedTypes = new Set();
      if (!filterPerson || filterPerson.checked) allowedTypes.add("Person");
      if (!filterOrg || filterOrg.checked) allowedTypes.add("Organization");
      if (!filterLoc || filterLoc.checked) allowedTypes.add("Location");
      if (!filterEvent || filterEvent.checked) allowedTypes.add("Event");

      const nodes = fullGraph.nodes.filter((n) => {
        if (!n.type || allowedTypes.size === 0) return true;
        return allowedTypes.has(n.type);
      });
      const nodeIds = new Set(nodes.map((n) => n.id));
      const edges = fullGraph.edges.filter(
        (e) => nodeIds.has(e.source) && nodeIds.has(e.target)
      );
      net.setData(graphToVisData({ nodes, edges }));
    }

    function loadGraphForToggle() {
      fetch("/api/last")
        .then((r) => r.json())
        .then((data) => {
          if (!data.ok || !data.with_agents) return;
          const branch = getUseAgents() ? data.with_agents : data.without_agents;
          fullGraph = branch.graph;
          applyFiltersAndRender();
        })
        .catch(() => {});
    }

    loadGraphForToggle();

    if (filterPerson)
      filterPerson.addEventListener("change", applyFiltersAndRender);
    if (filterOrg) filterOrg.addEventListener("change", applyFiltersAndRender);
    if (filterLoc) filterLoc.addEventListener("change", applyFiltersAndRender);
    if (filterEvent)
      filterEvent.addEventListener("change", applyFiltersAndRender);

    function highlightBySearch() {
      if (!fullGraph || !searchInput) return;
      const q = searchInput.value.trim().toLowerCase();
      if (!q) return;
      const match = (fullGraph.nodes || []).find(
        (n) => n.name && n.name.toLowerCase().includes(q)
      );
      if (!match) return;
      net.selectNodes([match.id]);
      net.focus(match.id, {
        scale: 1.4,
        animation: { duration: 500, easingFunction: "easeInOutQuad" },
      });
    }

    if (searchBtn) searchBtn.addEventListener("click", highlightBySearch);
    if (searchInput)
      searchInput.addEventListener("keydown", (e) => {
        if (e.key === "Enter") {
          e.preventDefault();
          highlightBySearch();
        }
      });

    if (exportBtn) {
      exportBtn.addEventListener("click", () => {
        if (!fullGraph) return;
        fetch("/api/last")
          .then((r) => r.json())
          .then((data) => {
            if (!data.ok) return;
            const branch = getUseAgents()
              ? data.with_agents
              : data.without_agents;
            if (!branch) return;
            const payload = {
              nodes: branch.graph.nodes,
              edges: branch.graph.edges,
              metrics: branch.metrics,
            };
            const blob = new Blob([JSON.stringify(payload, null, 2)], {
              type: "application/json",
            });
            const url = URL.createObjectURL(blob);
            const a = document.createElement("a");
            a.href = url;
            a.download = "knowledge-graph.json";
            document.body.appendChild(a);
            a.click();
            document.body.removeChild(a);
            URL.revokeObjectURL(url);
          })
          .catch(() => {});
      });
    }

    net.on("click", (params) => {
      if (!params.nodes || !params.nodes.length) return;
      const nodeId = params.nodes[0];
      if (!fullGraph || !nodeInfo) return;
      const node = (fullGraph.nodes || []).find((n) => n.id === nodeId);
      if (!node) return;
      const degree =
        (fullGraph.edges || []).filter(
          (e) => e.source === nodeId || e.target === nodeId
        ).length || 0;
      const body = nodeInfo.querySelector(".body");
      const title = nodeInfo.querySelector(".title");
      if (title) title.textContent = "Node details";
      if (body) {
        body.innerHTML = `
          <div><strong>Name:</strong> ${escapeHtml(node.name || "")}</div>
          <div><strong>Type:</strong> ${escapeHtml(node.type || "Other")}</div>
          <div><strong>Connections:</strong> ${degree}</div>
        `;
      }
      const connected = net.getConnectedNodes(nodeId);
      net.selectNodes([nodeId]);
      net.selectEdges(net.getConnectedEdges(nodeId));
      net.focus(nodeId, {
        scale: 1.3,
        animation: { duration: 400, easingFunction: "easeInOutQuad" },
      });
    });
  }

  /** Logs page */
  function initLogsPage() {
    const term = document.getElementById("logs-terminal");
    if (!term) return;
    fetch("/api/last")
      .then((r) => r.json())
      .then((data) => {
        if (!data.ok || !data.logs || !data.logs.length) {
          term.textContent = "No logs yet. Run a job from the dashboard.";
          return;
        }
        term.innerHTML = data.logs
          .map((line) => `<div class="line">${escapeHtml(line)}</div>`)
          .join("");
        term.scrollTop = term.scrollHeight;
      })
      .catch(() => {
        term.textContent = "Failed to load logs.";
      });
  }

  function escapeHtml(s) {
    const d = document.createElement("div");
    d.textContent = s;
    return d.innerHTML;
  }

  document.addEventListener("DOMContentLoaded", () => {
    const page = document.body && document.body.dataset && document.body.dataset.page;
    if (page === "dashboard") initDashboard();
    else if (page === "graph") initGraphPage();
    else if (page === "logs") initLogsPage();
  });
})();
