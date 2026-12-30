# DSH Knowledge server

This archive contains the compiled indexer, web panel, gateway, inference services and sample configurations. Use Node.js 24.9 or newer within 24.x and npm. You can install on a CPU-only machine. The first install requires access to the package registry.

## Start a temporary library

From the extracted folder, run these commands.

```sh
ONNXRUNTIME_NODE_INSTALL_CUDA=skip npm install --omit=dev --no-audit --no-fund
node deploy/demo.mjs
```

Open the printed address and search for **Aster** in **Recall Test**. The demo creates three sample PDFs on loopback. Press Ctrl+C to close the service and remove the temporary library. Keep this anonymous trial local.

## Keep your library

Copy `deploy/kb.example.json` outside the extracted folder. Set `home` to an absolute path in a separate data directory. Start the service from an interactive terminal for first-run setup.

```sh
node deploy/server.mjs /path/to/kb.json
```

Open http://127.0.0.1:8780/knowledge/ on the server. The sample uses local sign-in and keyword search. Keep the setup code private. Back up the data directory and operator configuration before upgrades. Set `sourceUrl` in `kb.json` if you host a modified build so the AGPL-3.0 §13 footer points to your Corresponding Source.

## Connect other services

See `deploy/README.md` for the private bridge, identity configuration and model workers. A chat host needs a separately installed Harness and the matching bridge plugin. OCR, embeddings and chat generation require separately provisioned models.

[Corresponding Source](https://github.com/Soren-ABT/dsh-knowledge)
