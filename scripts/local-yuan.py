"""Optional loopback-only /v1/embeddings service for the pinned Yuan checkpoint.
No downloads, remote code, pickle, telemetry, query logging, or network binding
outside 127.0.0.1. Run in a separate Python environment, see the benchmark note.
"""
import argparse
import hashlib
import json
import os
import pathlib
from http.server import BaseHTTPRequestHandler, HTTPServer

os.environ["HF_HUB_OFFLINE"] = "1"
os.environ["TOKENIZERS_PARALLELISM"] = "false"
os.environ["HF_HUB_DISABLE_TELEMETRY"] = "1"
import torch
from safetensors.torch import load_file
from transformers import BertModel, BertTokenizerFast

MODEL = "IEITYuan/Yuan-embedding-2.0-zh"
REVISION = "fb4ab1ed9d3447b64c79e305c8913340327668b5"
WEIGHTS = {
    'config.json':'e08ae48147cbb63e988516e980b45e3e7b22565644cf034bd69c7ada228a38d0',
    'tokenizer.json':'1c4fe7bd360d7b758ab46c2ea7dd6aaa707e719bea05280293aea4a737b50438',
    'tokenizer_config.json':'479a5afc56069a77cc24c74a1943501275664e8d493e215f5716a81ebc0e86db',
    'special_tokens_map.json':'5d5b662e421ea9fac075174bb0688ee0d9431699900b90662acd44b2a350503a',
    'vocab.txt':'45bbac6b341c319adc98a532532882e91a9cefc0329aa57bac9ae761c27b291c',
    'model.safetensors':'740b6bc960b37b80eb192c858e8e16efe599ef909a2d9864b4b7e0469984050f',
    '2_Dense/model.safetensors':'1bc36494c57e541f1bf2459387e2f8c64c4c91421b09efba6325db2654b6207b',
}


class Encoder:
    def __init__(self, folder, device):
        root = pathlib.Path(folder).resolve(strict=True)
        for name, sha in WEIGHTS.items():
            with (root / name).open('rb') as source:
                digest = hashlib.sha256()
                for piece in iter(lambda:source.read(1048576), b''):
                    digest.update(piece)
                if digest.hexdigest() != sha:
                    raise ValueError("Checkpoint mismatch for " + name + " at " + REVISION)
        self.device = torch.device(device)
        self.tokenizer = BertTokenizerFast.from_pretrained(str(root), local_files_only=True)
        self.network = BertModel.from_pretrained(str(root), use_safetensors=True, local_files_only=True,
                                                 add_pooling_layer=False).eval()
        self.network.to(device=self.device, dtype=torch.float16 if self.device.type=='cuda' else torch.float32)
        weights = load_file(str(root / '2_Dense/model.safetensors'))
        self.projection = torch.nn.Linear(1024, 1792)
        self.projection.load_state_dict({k.removeprefix('linear.'):v for k,v in weights.items()})
        self.projection.eval().to(self.device)

    @torch.inference_mode()
    def encode(self, texts):
        if not texts:
            raise ValueError("Empty input")
        entries = self.tokenizer(texts, truncation=True, max_length=512, padding=False)
        lengths = [len(x) for x in entries.input_ids]
        order = sorted(range(len(texts)), key=lengths.__getitem__)
        start = 0
        out = torch.empty((len(texts),1792),dtype=torch.float32)
        while start < len(texts):
            end = start+1
            while end < min(start+96,len(texts)) and (end-start+1)*lengths[order[end]]<=8192:
                end += 1
            ids = order[start:end]
            batch = self.tokenizer.pad([{k:v[i] for k,v in entries.items()} for i in ids],
                                       padding=True, return_tensors="pt", verbose=False).to(self.device)
            hidden = self.network(**batch).last_hidden_state
            mask = batch['attention_mask'].unsqueeze(-1).float()
            pooled = (hidden.float()*mask).sum(dim=1)/mask.sum(dim=1).clamp_min(1)
            values = torch.nn.functional.normalize(self.projection(pooled),dim=1)
            out[ids] = values.cpu()
            start = end
        if not torch.isfinite(out).all() or torch.any(out.norm(dim=1)<0.999):
            raise ValueError("Bad encoder output")
        return out.numpy(),sum(lengths)


def serve(encoder, port):
    class Handler(BaseHTTPRequestHandler):
        def log_message(self,*args):
            pass

        def setup(self):
            super().setup()
            self.connection.settimeout(15)

        def do_POST(self):
            if self.path != '/v1/embeddings':
                return self.send_error(404)
            if self.headers.get('Origin') or self.headers.get_content_type() != 'application/json':
                return self.send_error(403)
            try:
                size = int(self.headers.get('Content-Length',0))
                if not 0<size<=4194304:
                    return self.send_error(413)
                payload = json.loads(self.rfile.read(size))
                if not isinstance(payload,dict) or payload.get('model') != MODEL:
                    return self.send_error(400)
                texts = payload['input']
                if isinstance(texts,str):
                    texts=[texts]
                if isinstance(texts,list) and len(texts)>256:
                    return self.send_error(400,"batch size is invalid, maximum 256")
                if not isinstance(texts,list) or not texts or not all(isinstance(t,str) for t in texts):
                    return self.send_error(400)
                vec, tokens = encoder.encode(texts)
            except (KeyError,TypeError,ValueError,OverflowError):
                return self.send_error(400)
            except RuntimeError:
                return self.send_error(503)
            data = [dict(object='embedding',index=i,embedding=v.tolist()) for i,v in enumerate(vec)]
            body = json.dumps(dict(object='list',model=MODEL,data=data,revision=REVISION,truncation_limit=512,
                usage=dict(prompt_tokens=tokens,total_tokens=tokens)),separators=(',',':')).encode()
            self.send_response(200)
            self.send_header('Content-Type','application/json')
            self.send_header('Content-Length',str(len(body)))
            self.end_headers()
            self.wfile.write(body)

    with HTTPServer(('127.0.0.1',port),Handler) as server:
        print("Listening on http://127.0.0.1:" + str(server.server_port) + "/v1",flush=True)
        server.serve_forever()


if __name__=='__main__':
    args=argparse.ArgumentParser()
    args.add_argument('model_dir')
    args.add_argument('--device',choices=['cuda','cpu'],default='cuda' if torch.cuda.is_available() else 'cpu')
    args.add_argument('--port',type=int,default=8109)
    args.add_argument('--check',action='store_true')
    options=args.parse_args()
    model=Encoder(options.model_dir,options.device)
    if options.check:
        vec,_=model.encode(['本地检索','local retrieval'])
        print('Encoder ready',vec.shape)
    else:
        serve(model,options.port)
