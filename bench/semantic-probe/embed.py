#!/usr/bin/env python3
"""Local E5 encoder. Frozen inputs, exact snapshot revision, one prefix, versioned cache, measured token coverage."""
from __future__ import annotations
import argparse
import hashlib
import json
import os
import resource
import time
from pathlib import Path
import numpy as np

PINNED_REVISION = "614241f622f53c4eeff9890bdc4f31cfecc418b3"
PREPROCESS_VERSION = "e5-input-v2"

def digest(text: str) -> str:
    return hashlib.sha256(text.encode()).hexdigest()

def read_jsonl(path: Path) -> list[dict]:
    return [json.loads(line) for line in path.read_text().splitlines() if line.strip()]

def verify(run: Path) -> dict:
    m = json.loads((run / "manifest.json").read_text())
    if m["recipe_version"] != "probe-2":
        raise ValueError("stale recipe; collect a new run")
    if "implementation_hashes" not in m:
        raise ValueError("missing implementation provenance; collect a fresh run")
    for name, expected in m["implementation_hashes"].items():
        if digest((Path(__file__).parent / name).read_text()) != expected:
            raise ValueError(f"implementation changed during run: {name}")
    for name in ("documents", "queries"):
        if digest((run / f"{name}.jsonl").read_text()) != m["artifacts"][name]:
            raise ValueError(f"stale {name}")
    return m

def quantiles(xs: list[float]) -> dict:
    s = sorted(xs)
    return dict(count=len(xs), p50=s[len(s)//2] if s else None,
                p95=s[min(len(s)-1, int(.95*len(s)))] if s else None, total=sum(xs))

def fit(text: str, tokenizer, limit: int) -> tuple[str, int, int]:
    """Reserve special tokens and verify the decoded head/tail fits after retokenization."""
    ids = tokenizer.encode(text, add_special_tokens=False, verbose=False)
    original = len(ids) + tokenizer.num_special_tokens_to_add(pair=False)
    if original <= limit:
        return text, original, original
    budget = limit - tokenizer.num_special_tokens_to_add(pair=False)
    while budget > 2:
        head = int(budget * .45)
        candidate = tokenizer.decode(ids[:head] + ids[-(budget-head):], skip_special_tokens=True)
        used = len(tokenizer.encode(candidate, add_special_tokens=True, verbose=False))
        if used <= limit:
            return candidate, original, used
        budget -= max(1, used-limit)
    raise ValueError("cannot fit model input")

def cache_key(model: str, revision: str, recipe: str, limit: int, prefix: str, text: str) -> str:
    return digest(json.dumps([model, revision, recipe, PREPROCESS_VERSION, limit, prefix, text]))

def main() -> None:
    p = argparse.ArgumentParser()
    p.add_argument("--run", required=True)
    p.add_argument("--model", default="intfloat/multilingual-e5-small")
    p.add_argument("--revision", default=PINNED_REVISION)
    p.add_argument("--device", default="cpu")
    p.add_argument("--batch-size", type=int, default=32)
    p.add_argument("--threads", type=int, default=10)
    p.add_argument("--max-seq-tokens", type=int, default=512)
    p.add_argument("--cache-dir", default="")
    p.add_argument("--allow-download", action="store_true")
    p.add_argument("--fresh-queries", action="store_true", help="measure actual warm inference even when query vectors are cached")
    args = p.parse_args()
    if args.batch_size < 1 or args.max_seq_tokens > 512 or args.max_seq_tokens < 16:
        raise ValueError("invalid batch or E5 token budget")
    run = Path(args.run).resolve()
    manifest = verify(run)
    documents = read_jsonl(run / "documents.jsonl")
    queries = read_jsonl(run / "queries.jsonl")
    if not documents or not queries:
        raise ValueError("empty corpus or queries")
    os.environ["HF_HUB_OFFLINE"] = "0" if args.allow_download else "1"
    os.environ["TRANSFORMERS_OFFLINE"] = os.environ["HF_HUB_OFFLINE"]
    from huggingface_hub import snapshot_download
    import torch
    import sentence_transformers
    from sentence_transformers import SentenceTransformer
    if args.threads > 0:
        torch.set_num_threads(args.threads)
    started = time.perf_counter()
    # Load the returned snapshot path, not a floating model ref. Its directory identifies the weights actually loaded.
    snapshot = Path(snapshot_download(args.model, revision=args.revision, local_files_only=not args.allow_download))
    revision = snapshot.name
    if len(revision) != 40 or any(c not in "0123456789abcdef" for c in revision):
        raise ValueError("cannot establish immutable model revision")
    model = SentenceTransformer(str(snapshot), device=args.device, local_files_only=True)
    model.max_seq_length = args.max_seq_tokens
    load_ms = (time.perf_counter() - started)*1000
    dim = int(model.get_embedding_dimension())
    cache_dir = Path(args.cache_dir).resolve() if args.cache_dir else run
    cache_dir.mkdir(parents=True, exist_ok=True)
    cache_file = cache_dir / "vector-cache-v2.npz"
    cache = {}
    if cache_file.exists():
        with np.load(cache_file) as saved:
            cache = {key: saved[key] for key in saved.files}
    coverage = []
    def encode(rows: list[dict], kind: str, prefix: str, batch_size: int):
        vectors = np.zeros((len(rows), dim), dtype=np.float32)
        misses, keys, payloads = [], [], []
        times, hits = [], 0
        for i, row in enumerate(rows):
            text = row["embed_text"] if kind == "document" else row["query_embed_text"]
            if text.startswith(("passage: ", "query: ")):
                raise ValueError("embedding text already prefixed")
            payload, original, used = fit(prefix + text, model.tokenizer, args.max_seq_tokens)
            key = cache_key(args.model, revision, manifest["recipe_version"], args.max_seq_tokens, prefix, text)
            keys.append(key); payloads.append(payload)
            coverage.append(dict(id=row["doc_id"] if kind == "document" else row["query_id"], kind=kind,
                                 input_hash=digest(payload), original_tokens=original, used_tokens=used, clipped=original>used))
            if key in cache and not (kind == "query" and args.fresh_queries):
                if cache[key].shape != (dim,):
                    raise ValueError("cached dimension mismatch")
                vectors[i] = cache[key]; hits += 1
            else:
                misses.append(i)
        for start in range(0, len(misses), batch_size):
            batch = misses[start:start+batch_size]
            t = time.perf_counter()
            fresh = model.encode([payloads[i] for i in batch], batch_size=batch_size, normalize_embeddings=True,
                                 convert_to_numpy=True, show_progress_bar=False).astype(np.float32)
            times.append((time.perf_counter()-t)*1000)
            for j, i in enumerate(batch):
                vectors[i] = fresh[j]; cache[keys[i]] = fresh[j]
        if not np.all(np.isfinite(vectors)) or not np.allclose(np.linalg.norm(vectors, axis=1), 1, atol=1e-4):
            raise ValueError("non-normalized or non-finite vectors")
        return vectors, hits, times
    docs, doc_hits, doc_times = encode(documents, "document", "passage: ", args.batch_size)
    # Measure single-query warm inference, not a batched average mislabeled as query latency.
    qvecs, query_hits, query_times = encode(queries, "query", "query: ", 1)
    np.savez(cache_file, **cache)
    (run / "doc_vectors.f32").write_bytes(docs.astype("<f4").tobytes())
    (run / "query_vectors.f32").write_bytes(qvecs.astype("<f4").tobytes())
    (run / "embedding_inputs.jsonl").write_text("".join(json.dumps(row)+"\n" for row in coverage))
    meta = dict(model=args.model, revision=revision, tokenizer_revision=revision, recipe_version=manifest["recipe_version"],
                preprocessing_version=PREPROCESS_VERSION, artifacts=manifest["artifacts"], dim=dim, dtype="float32", normalized=True,
                doc_ids=[d["doc_id"] for d in documents], query_ids=[q["query_id"] for q in queries], documents=len(documents), queries=len(queries),
                model_load_ms=load_ms, document_batch_ms=quantiles(doc_times), single_query_inference_ms=quantiles(query_times),
                cache=dict(doc_hits=doc_hits, query_hits=query_hits),
                clipped=dict(documents=sum(x["clipped"] for x in coverage if x["kind"]=="document"), queries=sum(x["clipped"] for x in coverage if x["kind"]=="query")),
                vectors_bytes=docs.nbytes+qvecs.nbytes, peak_rss_mb=resource.getrusage(resource.RUSAGE_SELF).ru_maxrss/1024,
                device=args.device, batch_size=args.batch_size, threads=torch.get_num_threads(),
                torch_version=torch.__version__, sentence_transformers_version=sentence_transformers.__version__)
    (run / "embed_meta.json").write_text(json.dumps(meta, indent=2)+"\n")
    print(json.dumps({k:v for k,v in meta.items() if k not in ("doc_ids","query_ids")}), flush=True)

if __name__ == "__main__":
    main()
