"""Small independent regressions; no model download/inference needed. Run with the probe Python environment."""
import importlib.util
import unittest
from pathlib import Path
from unittest.mock import patch
import numpy as np
import embed

spec = importlib.util.spec_from_file_location("semantic", Path(__file__).with_name("retrieve-semantic.py"))
semantic = importlib.util.module_from_spec(spec)
spec.loader.exec_module(semantic)

class CharacterTokenizer:
    def encode(self, text, add_special_tokens=False, **kwargs):
        return list(text) + (["BOS", "EOS"] if add_special_tokens else [])
    def decode(self, ids, **kwargs):
        return "".join(ids)
    def num_special_tokens_to_add(self, pair=False):
        return 2

class Regressions(unittest.TestCase):
    def test_token_budget_includes_special_tokens_and_keeps_tail(self):
        text="HEAD" + "x"*600 + "TAIL"
        fitted, original, used=embed.fit(text,CharacterTokenizer(),512)
        self.assertEqual(original,610)
        self.assertEqual(used,512)
        self.assertTrue(fitted.startswith("HEAD") and fitted.endswith("TAIL"))
        boundary="x"*510
        self.assertEqual(embed.fit(boundary,CharacterTokenizer(),512),(boundary,512,512))

    def test_cache_invalidates_recipe_revision_preprocessing_and_input(self):
        args=["model","revision","recipe",512,"passage: ","body"]
        baseline=embed.cache_key(*args)
        for pos in [1,2,5]:
            changed=list(args);changed[pos]+="-changed"
            self.assertNotEqual(embed.cache_key(*changed),baseline)
        with patch.object(embed,"PREPROCESS_VERSION","changed"):
            self.assertNotEqual(embed.cache_key(*args),baseline)

    def test_distinct_entry_topk_scans_all_chunks_without_foreign_future_hits(self):
        def doc(did,entry,session="local",seq=0):
            return dict(doc_id=did,entry_id=entry,session_hash=session,seq=seq,body=did,block_index=0,char_start=0)
        docs=[doc(f"chunk-{i}","long") for i in range(180)]
        vectors=[[1.,0.]]*180
        for i in range(35):
            docs.append(doc(f"doc-{i:02}",f"entry-{i:02}"));vectors.append([.9,.1])
        docs.extend([doc("foreign","entry-00","foreign"),doc("future","later",seq=99)])
        vectors.extend([[2.,0.],[3.,0.]])
        query=dict(session_hash="local",asof_seq=10,eligible=dict(conclusions=[],evidence=["long","later"]+[f"entry-{i:02}" for i in range(35)]),exact_entry_ids=[])
        pool=semantic.rank_entries(docs,np.array(vectors),query,np.array([1.,0.]),30)
        self.assertEqual(len(pool),30)
        self.assertEqual(pool[0]["entry_id"],"long")
        self.assertTrue(all(p["session_hash"]=="local" for p in pool))
        self.assertFalse(any(p["doc_id"] in ["foreign","future"] for p in pool))
        self.assertEqual(len({p["entry_id"] for p in pool}),30)
        query["exact_entry_ids"]=["entry-34","entry-33"]
        pool=semantic.rank_entries(docs,np.array(vectors),query,np.array([1.,0.]),30)
        self.assertEqual([p["entry_id"] for p in pool[:2]],["entry-34","entry-33"])
        self.assertEqual([p["vector_rank"] for p in pool[:2]],[None,None])

if __name__=="__main__":unittest.main()
