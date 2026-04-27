"""
Orchestrates multi-agent state machine and baseline (extraction-only) path.
States: INIT → EXTRACTING → VALIDATING → DEDUPLICATING → CURATING → EVALUATING → COMPLETED
"""
from __future__ import annotations

from collections import Counter
from typing import Any, Callable

import curator
import deduplicator
import evaluator
import extractor
import validator


LogFn = Callable[[str], None]


def _ensure_entities_from_relations(
    entities: list[dict[str, Any]],
    relations: list[dict[str, Any]],
) -> list[dict[str, Any]]:
    """Add missing endpoints as Other so graph can include all edges."""
    texts = {e["text"].lower() for e in entities}
    out = list(entities)
    for r in relations:
        for key in ("source", "target"):
            t = (r.get(key) or "").strip()
            if not t:
                continue
            tl = t.lower()
            if tl not in texts:
                texts.add(tl)
                out.append({"text": t, "label": "MISC", "type": "Other"})
    return out


def _count_raw_duplicates(entities: list[dict[str, Any]], relations: list[dict[str, Any]]) -> int:
    keys = [e["text"].strip().lower() for e in entities]
    keys += [
        (r.get("source") or "").lower()
        + "|"
        + (r.get("target") or "").lower()
        + "|"
        + (r.get("relation") or "").lower()
        for r in relations
    ]
    c = Counter(keys)
    return sum(max(0, v - 1) for v in c.values())


def build_baseline_graph(
    extract_result: dict[str, Any],
) -> tuple[dict[str, Any], dict[str, Any]]:
    """Extraction only: merge endpoints, no validation/dedupe/synonyms."""
    entities = extract_result["entities"]
    relations = extract_result["relations"]
    merged = _ensure_entities_from_relations(entities, relations)
    # Light normalize: only exact case-insensitive duplicate nodes for stable ids
    by_key: dict[str, dict] = {}
    for e in merged:
        k = e["text"].strip().lower()
        if k not in by_key:
            by_key[k] = e
    ent_list = list(by_key.values())
    raw_dup = _count_raw_duplicates(merged, relations)

    # Relations as-is (curator standardizes; use build with standardize off — use curator.build_graph with raw rel text)
    graph = curator.build_graph(ent_list, relations)
    # Re-apply edges with raw relation strings where standard map might change — build_graph already standardizes.
    # For baseline comparison fairness, still show structured graph; metric duplicates = raw_dup
    val_result = validator.validate(merged, relations)
    acc = val_result.get("relation_accuracy", val_result["validation_accuracy"])

    meta = {
        "duplicates": raw_dup,
        "validation_accuracy": acc,
        "relation_accuracy": acc,
        "node_count": len(graph["nodes"]),
        "edge_count": len(graph["edges"]),
    }
    return graph, meta


def run_full_pipeline(
    text: str,
    log: LogFn | None = None,
) -> dict[str, Any]:
    logs: list[str] = []

    def _log(msg: str) -> None:
        logs.append(msg)
        if log:
            log(msg)

    _log("[INIT] Pipeline started")
    _log("[STATE] INIT → EXTRACTING")

    ex = extractor.extract(text)
    _log(f"[EXTRACTING] {len(ex['entities'])} entities, {len(ex['relations'])} relations (raw)")

    _log("[STATE] EXTRACTING → VALIDATING")
    merged_for_val = _ensure_entities_from_relations(ex["entities"], ex["relations"])
    val = validator.validate(merged_for_val, ex["relations"])
    rel_acc = val.get("relation_accuracy", val["validation_accuracy"])
    _log(
        f"[VALIDATOR] relation_accuracy={rel_acc:.3f} "
        f"entities={len(val['entities'])} rels={len(val['relations'])}"
    )

    _log("[STATE] VALIDATING → DEDUPLICATING")
    ded = deduplicator.run(val["entities"], val["relations"], use_similarity=False)
    _log(f"[DEDUPLICATOR] removed {ded['duplicates_removed']} duplicates")

    _log("[STATE] DEDUPLICATING → CURATING")
    cur = curator.run(ded["entities"], ded["relations"])
    graph = cur["graph"]
    _log(f"[CURATOR] nodes={len(graph['nodes'])} edges={len(graph['edges'])}")

    _log("[STATE] CURATING → EVALUATING")
    ev = evaluator.evaluate(
        graph,
        duplicates_removed=ded["duplicates_removed"],
        validation_accuracy=rel_acc,
    )
    _log(
        f"[EVALUATOR] density={ev['graph_density']} nodes={ev['node_count']} edges={ev['edge_count']}"
    )

    _log("[STATE] EVALUATING → COMPLETED")
    _log("[COMPLETED] OK")

    return {
        "graph": graph,
        "metrics": ev,
        "validation_accuracy": rel_acc,
        "logs": logs,
    }


def run_baseline_only(
    text: str,
    log: LogFn | None = None,
) -> dict[str, Any]:
    logs: list[str] = []

    def _log(msg: str) -> None:
        logs.append(msg)
        if log:
            log(msg)

    _log("[INIT] Baseline (extraction only)")
    _log("[STATE] INIT → EXTRACTING")
    ex = extractor.extract(text)
    _log(f"[EXTRACTING] {len(ex['entities'])} entities, {len(ex['relations'])} relations")

    graph, meta = build_baseline_graph(ex)
    dup = meta["duplicates"]
    acc = meta["relation_accuracy"]

    ev = evaluator.evaluate(
        graph,
        duplicates_removed=0,
        validation_accuracy=acc,
        baseline_duplicates=dup,
    )
    ev["duplicates_removed"] = dup  # show raw duplicate count for baseline mode
    _log(f"[BASELINE] nodes={ev['node_count']} dup_estimate={dup} accuracy={acc:.3f}")
    _log("[COMPLETED] baseline OK")

    return {
        "graph": graph,
        "metrics": ev,
        "validation_accuracy": acc,
        "logs": logs,
    }


def run_both(text: str) -> dict[str, Any]:
    """Run extraction once; then full and baseline branches for comparison."""
    logs: list[str] = []
    logs.append("[STATE] INIT → EXTRACTING")
    ex = extractor.extract(text)
    logs.append(
        f"[EXTRACTING] raw: {len(ex['entities'])} entities, {len(ex['relations'])} relations"
    )

    # Baseline (extraction-only path)
    logs.append("[BASELINE] building graph without validator/deduplicator/curator agents")
    base_graph, base_meta = build_baseline_graph(ex)
    base_ev = evaluator.evaluate(
        base_graph,
        duplicates_removed=0,
        validation_accuracy=base_meta["relation_accuracy"],
        baseline_duplicates=base_meta["duplicates"],
    )
    base_ev["duplicates_removed"] = base_meta["duplicates"]
    logs.append(
        f"[BASELINE] nodes={base_ev['node_count']} edges={base_ev['edge_count']} "
        f"dup≈{base_meta['duplicates']} accuracy={base_meta['relation_accuracy']:.3f}"
    )

    # Full pipeline from same extraction
    logs.append("[STATE] EXTRACTING → VALIDATING")
    merged_for_val = _ensure_entities_from_relations(ex["entities"], ex["relations"])
    val = validator.validate(merged_for_val, ex["relations"])
    rel_acc = val.get("relation_accuracy", val["validation_accuracy"])
    logs.append(
        f"[VALIDATOR] kept entities={len(val['entities'])} rels={len(val['relations'])} "
        f"relation_accuracy={rel_acc:.3f}"
    )

    logs.append("[STATE] VALIDATING → DEDUPLICATING")
    ded = deduplicator.run(val["entities"], val["relations"], use_similarity=False)
    logs.append(f"[DEDUPLICATOR] duplicates_removed={ded['duplicates_removed']}")

    logs.append("[STATE] DEDUPLICATING → CURATING")
    cur = curator.run(ded["entities"], ded["relations"])
    graph = cur["graph"]
    logs.append(f"[CURATOR] nodes={len(graph['nodes'])} edges={len(graph['edges'])}")

    logs.append("[STATE] CURATING → EVALUATING")
    full_ev = evaluator.evaluate(
        graph,
        duplicates_removed=ded["duplicates_removed"],
        validation_accuracy=rel_acc,
    )
    logs.append(
        f"[EVALUATOR] nodes={full_ev['node_count']} edges={full_ev['edge_count']} "
        f"density={full_ev['graph_density']}"
    )
    logs.append("[STATE] EVALUATING → COMPLETED")
    logs.append("[COMPLETED] multi-agent run finished")

    return {
        "extraction": ex,
        "with_agents": {
            "graph": graph,
            "metrics": full_ev,
            "validation_accuracy": rel_acc,
        },
        "without_agents": {
            "graph": base_graph,
            "metrics": base_ev,
            "validation_accuracy": base_meta["relation_accuracy"],
        },
        "logs": logs,
    }
