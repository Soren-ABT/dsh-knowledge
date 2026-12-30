"""Rebuild the pair predictor from the two official TRAIN shards only.
Requires Node 24, numpy, LightGBM 4.6 and pyarrow. See findings.md for commands.
"""
import json, pathlib, hashlib, subprocess, sys, concurrent.futures

ROOT = pathlib.Path(__file__).resolve().parent
SHA = ['76d3bb3048a7cc73c1958107c0c5872a00d7e7d00c105b81e92f6769e7822e68',
       '713661628434fbb19fff7392e2e321e4ed107e3c7c7784d0690946e5f722763f']


def extract(index):
    import pyarrow.parquet as pq
    raw = pathlib.Path(f'public-train{index}.parquet')
    assert hashlib.sha256(raw.read_bytes()).hexdigest() == SHA[index]
    filename = f'features{index}.bin'
    with subprocess.Popen(['node', ROOT / 'examples.mjs', filename],
                          stdin=subprocess.PIPE, stdout=subprocess.PIPE) as node:
        for batch in pq.ParquetFile(raw).iter_batches(batch_size=128, columns=['question','context','supporting_facts.title']):
            for rec in batch.to_pylist():
                ctx = rec['context']
                docs = [dict(title=t, text=''.join(s)) for t,s in zip(ctx['title'], ctx['sentences'])]
                node.stdin.write((json.dumps([rec['question'],docs,rec['supporting_facts']['title']])+'\n').encode())
        node.stdin.close()
        stats = json.loads(node.stdout.read())
        assert node.wait() == 0
    pathlib.Path(filename+'.json').write_text(json.dumps(stats))


if __name__ == '__main__' and sys.argv[1] == 'extract':
    with concurrent.futures.ThreadPoolExecutor(max_workers=2) as pool:
        list(pool.map(extract,range(2)))


def matrix(index):
    import numpy as np
    name = f'features{index}.bin'
    stats = json.loads(pathlib.Path(name+'.json').read_text())
    arr = np.memmap(name,mode='r',dtype=np.float32,shape=(stats['rows'],stats['width']))
    assert arr.nbytes == pathlib.Path(name).stat().st_size
    groups = []
    offset = 0
    while offset < len(arr):
        n = int(arr[offset,1])
        assert n > 0 and arr[offset:offset+n,0].sum()==1
        groups.append(n)
        offset += n
    assert len(groups)==stats['count'] and offset==len(arr)
    return arr,groups


def compact(model):
    # Each internal node holds feature, threshold and right child offset.
    # Negative features denote leaves. Traverse in preorder, left child = next.
    trees = []
    for tree in model.dump_model()['tree_info']:
        out = []
        def visit(n):
            if 'leaf_value' in n:
                out.extend([-1,round(n['leaf_value'],7),0])
                return
            assert n['decision_type']=='<='
            out.extend([n['split_feature'],round(n['threshold'],8),0])
            offset = len(out)-1
            visit(n['left_child'])
            out[offset] = len(out)
            visit(n['right_child'])
        visit(tree['tree_structure'])
        trees.append(out)
    return trees


if __name__ == '__main__' and sys.argv[1] == 'fit':
    import lightgbm as lgb, numpy as np
    a,ga = matrix(0)
    b,gb = matrix(1)
    hold = 4096
    end = sum(gb[:-hold])
    tr = np.concatenate([a,b[:end]])
    va = np.ascontiguousarray(b[end:])
    print('groups',len(ga)+len(gb)-hold,hold,'rows',len(tr),len(va),flush=True)
    training = lgb.Dataset(np.ascontiguousarray(tr[:,2:]),label=tr[:,0].copy(),group=ga+gb[:-hold])
    validation = lgb.Dataset(va[:,2:],label=va[:,0],group=gb[-hold:],reference=training)
    del tr,a,b
    args = dict(objective='lambdarank',metric='ndcg',eval_at=[1,3],learning_rate=0.085,num_leaves=31,
                max_bin=63,force_col_wise=True,feature_fraction=0.85,min_data_in_leaf=120,seed=147,
                deterministic=True,num_threads=6,lambdarank_truncation_level=5)
    model = lgb.train(args,training,260,valid_sets=[validation],
                      callbacks=[lgb.log_evaluation(20),lgb.early_stopping(40,first_metric_only=True)])
    pathlib.Path('link-model.json').write_text(json.dumps(compact(model),separators=(',',':'))+'\n')
    y = model.predict(va[:,2:])
    start=0
    hits=0
    for n in gb[-hold:]:
        hits+=int(va[start+np.argmax(y[start:start+n]),0])
        start+=n
    print('validation pair EM',hits,hold,hits/hold,'trees',model.best_iteration)
