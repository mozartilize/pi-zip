#!/usr/bin/env python3
"""C: exact cosine top-K distinct entries, with deterministic winning chunks and session-qualified scope."""
from __future__ import annotations
import argparse
import json
import time
from pathlib import Path
import numpy as np
from embed import read_jsonl, verify, quantiles

def rank_entries(documents: list[dict], vectors: np.ndarray, query: dict, qvec: np.ndarray, topk: int) -> list[dict]:
    eligible = set(query["eligible"]["conclusions"] + query["eligible"]["evidence"] + query["exact_entry_ids"])
    rows = [i for i,d in enumerate(documents) if d["session_hash"] == query["session_hash"]
            and d["entry_id"] in eligible and d["seq"] < query["asof_seq"]]
    if not rows:
        return []
    scores = vectors[rows] @ qvec
    best = {}
    for row, score in zip(rows, scores):
        d = documents[row]; entry = d["entry_id"]
        previous = best.get(entry)
        if previous is None or float(score) > previous[0] or (float(score) == previous[0] and d["doc_id"] < previous[1]["doc_id"]):
            best[entry] = (float(score), d)
    exact = [entry for entry in query["exact_entry_ids"] if entry in best]
    rest = sorted((e for e in best if e not in exact), key=lambda e: (-best[e][0], best[e][1]["doc_id"]))[:topk]
    pool = []
    rank = 0
    for entry in exact + rest:
        score, d = best[entry]
        is_exact = entry in exact
        if not is_exact:
            rank += 1
        pool.append(dict(doc_id=d["doc_id"], entry_id=entry, session_hash=d["session_hash"], score=score,
                         vector_rank=None if is_exact else rank, exact=is_exact, excerpt=d["body"],
                         block_index=d["block_index"], char_start=d["char_start"]))
    return pool

def main() -> None:
    p = argparse.ArgumentParser(); p.add_argument("--run", required=True); p.add_argument("--topk", type=int, default=30)
    args = p.parse_args()
    if args.topk < 8:
        raise ValueError("topk must be >=8")
    run = Path(args.run).resolve(); manifest = verify(run)
    meta = json.loads((run/"embed_meta.json").read_text())
    if meta["artifacts"] != manifest["artifacts"] or meta["recipe_version"] != manifest["recipe_version"]:
        raise ValueError("stale embedding artifacts")
    documents = read_jsonl(run/"documents.jsonl"); queries = read_jsonl(run/"queries.jsonl")
    if meta["doc_ids"] != [d["doc_id"] for d in documents] or meta["query_ids"] != [q["query_id"] for q in queries]:
        raise ValueError("incomplete or reordered embedding inputs")
    dim = meta["dim"]
    vectors = np.fromfile(run/"doc_vectors.f32", dtype="<f4").reshape(len(documents),dim)
    qvecs = np.fromfile(run/"query_vectors.f32", dtype="<f4").reshape(len(queries),dim)
    for matrix in (vectors,qvecs):
        if not np.isfinite(matrix).all() or not np.allclose(np.linalg.norm(matrix,axis=1),1,atol=1e-4):
            raise ValueError("vectors must be finite and normalized")
    out, all_times, scanned = [], [], []
    for q, qvec in zip(queries, qvecs):
        started = time.perf_counter()
        pool = rank_entries(documents,vectors,q,qvec,args.topk)
        ms = (time.perf_counter()-started)*1000
        all_times.append(ms)
        if pool: scanned.append(ms)
        out.append(dict(query_id=q["query_id"], arm="C", pool=pool, ms=ms,
                        artifacts=manifest["artifacts"], recipe_version=manifest["recipe_version"]))
    (run/"vector_hits.jsonl").write_text("".join(json.dumps(r)+"\n" for r in out))
    timing = dict(queries=len(queries), with_candidates=len(scanned), ranking_ms=quantiles(all_times),
                  nonempty_ranking_ms=quantiles(scanned), documents=len(documents), dim=dim,
                  note="Includes scope filtering, cosine and pool construction. Query inference is separate in embed_meta.json.")
    (run/"timing.semantic.json").write_text(json.dumps(timing,indent=2)+"\n")
    print(json.dumps(timing))

if __name__ == "__main__": main()
