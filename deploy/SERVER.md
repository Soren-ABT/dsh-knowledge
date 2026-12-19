# DSH Knowledge server

This archive contains the compiled indexer, web panel, gateway, inference services and sample configurations. Use Node.js 24.9 or newer within 24.x and npm. You can install on a CPU-only machine. The first install requires access to the package registry.

## Start a temporary library

From the extracted folder, run these commands.

```sh
npm ci --omit=dev --ignore-scripts --no-audit --no-fund
node deploy/demo.mjs
```

Open the printed address and search for **Aster** in **Recall Test**. The demo creates three sample PDFs on loopback. Press Ctrl+C to close the service and remove the temporary library. Keep this anonymous trial local.

## Keep your library

Copy `deploy/kb.example.json` outside the extracted folder. Set `home` to an absolute path in a separate data directory. Start the service from an interactive terminal for first-run setup.

```sh
node deploy/server.mjs /path/to/kb.json
```

Open http://127.0.0.1:8780/knowledge/ on the server. The sample uses local sign-in and keyword search. Keep the setup code private. Back up the data directory and operator configuration before upgrades.

## Connect other services

See the [deployment guide](https://github.com/averyjohnkucan-arch/dsh-knowledge/blob/v3.0.0-rc.1/deploy/README.md) for the private bridge, identity configuration and model workers. A chat host needs a separately installed Harness and the matching bridge plugin. OCR, embeddings and chat generation require separately provisioned models.

[Full source and tests](https://github.com/averyjohnkucan-arch/dsh-knowledge/tree/v3.0.0-rc.1) · [Review guide](https://github.com/averyjohnkucan-arch/dsh-knowledge/blob/v3.0.0-rc.1/docs/REVIEW-GUIDE.md)
