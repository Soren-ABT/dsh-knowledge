"""Selective evidence model. Inputs are exclusively train-v2.0 and the
train.json member of the DuReader-checklist package. Run from a fresh folder."""
import hashlib, pathlib, subprocess, json, tarfile
import lightgbm as lgb
import numpy as np
from sklearn.metrics import roc_auc_score, balanced_accuracy_score
from fit import compact

ROOT = pathlib.Path(__file__).resolve().parent
def digest(s):
    return hashlib.sha256(s).hexdigest()


def samples(lang):
    if lang == 0:
        raw = pathlib.Path('squad.json').read_bytes()
        assert digest(raw)=='68dcfbb971bd3e96d5b46c7177b16c1a4e7d4bdef19fb204502738552dede002'
    else:
        assert digest(pathlib.Path('checklist.tar.gz').read_bytes())=='d51553cfe1e025f8706e40417da065cbd097240ab2bf99077744489ada0e0ede'
        with tarfile.open('checklist.tar.gz') as arc:
            raw = arc.extractfile('dataset/train.json').read()
        assert hashlib.md5(raw).hexdigest()=='c68c31a026c8cbbf77e324357d2d1c71'
    groups = [set(),set()]
    for article in json.loads(raw)['data']:
        for passage in article['paragraphs']:
            text = passage['context']
            key = digest((text if lang else article['title']).encode())
            hold = int(key[:8],16)%5 == 0
            groups[int(hold)].add(key)
            for qa in passage['qas']:
                yield [lang,int(hold),int(not qa['is_impossible']),qa['question'],text]
    print('groups',lang,len(groups[0]),len(groups[1]))


with subprocess.Popen(['node',ROOT/'answerability.mjs'],stdin=subprocess.PIPE,stdout=subprocess.PIPE) as proc:
    for lang in [0,1]:
        for row in samples(lang):
            proc.stdin.write((json.dumps(row)+'\n').encode())
    proc.stdin.close()
    width = int(proc.stdout.read())
    assert proc.wait()==0
a = np.fromfile('examples.bin',np.float32).reshape(-1,width)
out={}
for lang in [0,1]:
    tr,va = [a[(a[:,0]==lang)&(a[:,1]==part)] for part in [0,1]]
    params = dict(objective='binary',learning_rate=0.07,num_leaves=15,num_threads=4,
                  min_data_in_leaf=45 if lang==0 else 18,max_bin=63,deterministic=True,
                  force_col_wise=True,feature_fraction=.8,seed=105,is_unbalance=True,verbosity=-1)
    model = lgb.train(params,lgb.Dataset(tr[:,3:],label=tr[:,2]),num_boost_round=150 if lang==0 else 70)
    score = model.predict(va[:,3:])
    out['zh' if lang else 'en'] = compact(model)
    print('train, holdout, positives, AUC',lang,len(tr),len(va),int(va[:,2].sum()),roc_auc_score(va[:,2],score))
    for cutoff in [.15,.2,.25,.3,.35,.4,.45,.5,.55]:
        pred = score>=cutoff
        print(cutoff, 'tnr', (1-pred[va[:,2]==0]).mean(), 'tpr',pred[va[:,2]==1].mean(),'balanced',balanced_accuracy_score(va[:,2],pred))
pathlib.Path('support-model.json').write_text(json.dumps(out,separators=(',',':'))+'\n')
