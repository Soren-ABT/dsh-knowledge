# Standalone Knowledge deployment

This guide covers the 3.0.0-rc.2 standalone service and split deployment. [Qualification status](../docs/proxmox/IMPLEMENTATION.md) separates local results from the remaining field tests. Run the desktop demo first. The shared installation requires a private network, service identities, an approved directory and configured inference.

## Prebuilt server

Download the server tarball from the [release](https://github.com/averyjohnkucan-arch/dsh-knowledge/releases/tag/v3.0.0-rc.2) and follow the [server quick start](SERVER.md). To build the archive from a checkout after `pnpm run build:server`, run `node deploy/pack-server.mjs` with `tar` available on the path.

## Native trial

Install the locked dependencies from the [source setup](../CONTRIBUTING.md#development-setup) using Node 24 and pnpm 11.7.0. Run these from the repository root. The commands apply to Windows PowerShell and Linux shells.

```sh
npm run build:server
npm run test:server
node deploy/demo.mjs
```

Open the printed loopback URL. The default demo generates three small native Aster PDFs. Try **Recall Test**, open the matching title and switch between **Source** and **Original**. Ctrl+C removes the temporary library. The default trial runs without a GPU or an employee chat service.

To try real documents, use a dedicated directory of demo PDFs. The following command replaces the examples with the PDFs directly inside that directory. For scans, point `--ocr-dir` to a **managed OvisOCR3 installation** compatible with this plugin. The demo does not download a model. Use a dedicated test installation and public or synthetic documents because this local preview has no sign-in. Never expose it through a proxy.

```sh
node deploy/demo.mjs --pdf-dir /path/to/trial/pdfs --ocr-dir /path/to/test/ocr3
```

For native PDFs omit `--ocr-dir`. For a repeatable test of skew, noise and highlighting, see the [scan preparation guide](../benchmarks/grounding/README.md#pdf-scan-trial). Keep originals and manifests outside the import directory.

For persistent use, copy [kb.example.json](kb.example.json), change the home to a dedicated absolute path and run `node deploy/server.mjs /path/to/kb.json`. On Windows use a JSON path such as `C:/Knowledge/data`. Keep the profile outside source control. Open the local panel on port 8780 and complete first-run setup directly at the server. Start the server interactively for this step. The KB prints its one-time setup value only when the operator terminal is attached. Keep it out of logs shared with others. See [OneDrive](../docs/proxmox/ONEDRIVE-DEMO.md) for registration and the first folder demo. The temporary anonymous trial cannot connect OneDrive.

The KB owns catalog, permission decisions, pipeline state, OCR, search, evidence and original bytes. The Harness receives permitted evidence and writes the final answer. A normal chat attachment follows Harness rules. Use **Knowledge → Add data source** for files that must go directly to indexing. A research credit authorizes one indexer investigation on the same private router used by chat. Research requires a tool-capable model. No model service is bundled.

## Three guests or equivalent native processes

| Location | Services | State |
| --- | --- | --- |
| 101 | HTTPS gateway, isolated employee Harness instances, per-profile foreground adapter and router | Distinct chat homes and workspaces |
| 102 | Standalone KB with its own web panel and private TLS bridge | One writer, durable KB volume, optional source mounts |
| 103 and later rigs | Worker manager and operator-provided Basalt or Strata engine | Approved weights, per-device locks and engine state |

Use a private virtual bridge and stable private DNS for the service network. Only the employee gateway needs the public-facing bridge. Keep management separate. Reserve the physical GPU for the inference guest. Use the [lab plan](../docs/proxmox/README.md) to measure passthrough and container performance before choosing between native and container workers. The pool operates on your own servers and requires no public model router.

1. Provision [router](inference/router.example.json) and [manager](inference/manager.example.json) using the [pool guide](inference/README.md). Set host addresses deliberately. The container examples bind all guest interfaces behind explicit host port mappings. For native launch bind only the intended interface. Supply compatible engine executables and weights separately. Enable tools and research only after confirming actual capabilities.
2. Create a private copy of [infrastructure.example.json](infrastructure.example.json). Supply a private HTTPS CA and a distinct bridge CA, issuing matching client and server certificates with the service DNS names or IPs. Profiles refer to file paths. Only provision the credentials required by that role. The KB and gateway do not need the chat private key. Provision separate router credentials for planning, chat and read-only status. Keep directory tickets on the KB.
3. Copy [kb.shared.example.json](kb.shared.example.json), [roles.example.json](roles.example.json) and [directory.example.json](directory.example.json). Configure a real realm, group policy, DNS, Kerberos and source permissions. Start the KB before the gateway. One server process owns one home. Never start a combined plugin on that same home. The Linux Samba adapter uses kinit and Python Samba. Windows deployments can use the native KB with local login or connect to a Linux directory-backed KB over TLS. A native Windows directory provider remains unqualified.
4. Build the chat-only artifact with `node deploy/pack-chat.mjs`. For each employee, install the printed tarball into an isolated pre-provisioned web profile with `dsh plugin --profile web add /path/to/bridge.tgz` after setting that profile's DSH_HOME. The bridge artifact uses the existing package ID and replaces the combined plugin within that profile. Verify the effective patch matches [chat.patch.yml](chat.patch.yml). Configure its [foreground provider](inference/FOREGROUND.md). Start the dedicated Harness with `node deploy/chat.mjs /path/to/chat.json` using [chat.example.json](chat.example.json). Use independent OS accounts or isolated containers, credentials, private storage and workspace roots. The launcher expects an installed DSH CLI and a prepared profile. Keep the Harness's own sign-in flow enabled. The gateway does not issue DSH bootstrap tokens.
5. In [web.example.json](web.example.json), map the exact KB account IDs to distinct private Harness origins. Directory IDs normally equal `ad-` plus SHA-256 of the uppercase user SID. Read the account ID from the signed-in KB identity. Use one endpoint per isolated profile, never aliases to a shared process. A same-host native listener can use literal loopback HTTP. A separate host requires a trusted HTTPS front end at the configured endpoint. Start `node deploy/web.mjs /path/to/web.json`. Employees use `/` for chat and `/knowledge/` for the standalone KB. Existing employee sign-in remains necessary. A KB login does not grant operating-system or Harness administration.
6. The KB returns a short chat delegation and a separate workspace session. The gateway checks the workspace with the KB and forwards prompt requests only when both belong to the same session. The Harness bridge uses mutual TLS with protocol `knowledge/1`. Each reader's visibility is evaluated on the indexer. On the standalone KB, close the Knowledge panel to see **Infrastructure** as a settings administrator. The status credential only needs the read-only pool operation.

Use `node deploy/infrastructure.mjs probe /path/to/infrastructure.json office` on the operator host to check TLS, KB service version and worker availability. `select FILE PROFILE` validates and writes the selection. `rollback FILE` revalidates the previous target. Distribute the same approved version to the service hosts, restart them together and recheck the original employee URL. The active settings take effect at startup. The fallback policy for actual chat choices is supplied in the foreground adapter and router allowlists. Keep both consistent with the selected profile. Research stays pinned. Do not remove a stale selection lock until no operator is changing the file.

### Login limits behind a proxy

With an empty `trustedProxies` list in `web.example.json`, the gateway
uses the TCP peer for its limit of 30 login attempts per minute. For an
HTTP load balancer, list each trusted proxy's exact IP in the **web**
configuration. Require every listed proxy to append its observed client
address or replace incoming `X-Forwarded-For` with that address. The
gateway walks the [forwarded chain](https://developer.mozilla.org/en-US/docs/Web/HTTP/Reference/Headers/X-Forwarded-For)
from the right and forwards a single client address. A missing or malformed
chain falls back to the peer.

Set `trustedProxies` in the **indexer** configuration to its immediate
gateway IPs and `publicOrigin` to the external HTTPS origin. These lists
describe different network hops. A NAT or layer-4 proxy that supplies no
client address still shares a single bucket. Use source IP preservation
or a trusted HTTP proxy to separate those clients.

## Chat and source viewer contract

Set `DSH_KNOWLEDGE_PUBLIC_ORIGIN` to the same origin on the indexer and bridge, including the port when it is nonstandard. Use an HTTPS origin or `http://127.0.0.1:PORT` for local testing. Omit the trailing slash. Keep the plugin and bridge on matching releases. The browser reads `GET /api/knowledge/research-mode` before mounting role-specific controls. Only a separate bridge returns a `bridge` object with `publicOrigin` and `chatReaders`.

| Deployment | Browser behavior |
| --- | --- |
| Combined Harness | Library management, setup, chat activity and both source viewers use the local Knowledge service. |
| Signed-in bridge | Open the shared gateway URL. `/knowledge/*` requests go to the indexer, including reader renewal, document access checks and viewer requests. A different browser origin cannot use the gateway's reader delegation. |
| Private loopback bridge without reader delegation | Knowledge opens the configured KB page. The chat profile skips library management, setup and presence polling. Its loopback-only relay serves `GET` requests for `text-window`, `citation-view` and `page-image` from the configured KB. It sends no credentials, follows no redirects and cannot open a protected library. |

Source and Original links target the configured public origin. An ordinary click opens a sidebar tab and retains the revision, page and quoted span. The explicit Open file action goes directly to that origin. Escape closes the active citation tab after any open menu or dialog has been dismissed.

The combined reader and split reader use the same index handler. Explicit search checks visibility before ranking and again before returning evidence. A compatible local reranker may score authorized passages. Reader searches skip remote rerankers. Search and passage reads share the native renderer's 8,192-token estimate per response, shared across admitted hits with a 4,000-token ceiling per anchor. Each excerpt carries exact UTF-16 offsets into its chunk. Private storage metadata and neighboring chunks stay on the indexer. The full operator plugin also offers wider document context and configurable remote reranking. Automatic background retrieval and Deep Research use separate evidence budgets.

## Distribution

```sh
node deploy/stage.mjs
docker compose -f deploy/compose.yaml --profile '*' config --quiet
```

The staging command prints a new directory with built runtime files and the isolated dependency lock. For native KB service hosts copy that directory to the target, then run `npm ci --omit=dev --ignore-scripts` and start the server from that directory. Install optional OCR assets separately. Use the matching platform's native dependencies. Use a dedicated service account and a supervisor such as systemd on Linux or a service wrapper on Windows. Stop the service before taking an [offline backup](BACKUP.md).

For containers use the staged directory as Docker build context and its `deploy/Dockerfile` as the build file. Build target `service` for the gateway, router and worker manager, and target `kb` for the KB. Pin NODE_IMAGE to a reviewed Node 24 Debian image digest. Supply a matching inference runtime image or a complete compatible engine mount. Do not bake in model weights. Use [the installer](packaging/README.md) with the approved digests and [Compose](compose.yaml). The web role is the gateway. The installer expects employee Harness instances and foreground adapters already provisioned separately.

Under the installer project directory provision each role's config and secrets folders, plus the persistent data and engine paths named in Compose. The filenames are kb.json, web.json, router.json and worker.json. Set PRIVATE_BIND and PUBLIC_BIND in the project environment. Keep private keys read-only, ensure UID 1000 can write the designated data and lock directories, and mount only approved sources. Supply the CA at /etc/dsh/tls/ca.pem and set healthName to the certificate DNS name for KB, router and worker. Check the KB volume free space separately from the image store. Protect runtime files, logs and backups as internal data.

Verify configuration against the [acceptance matrix](../docs/proxmox/ACCEPTANCE.md). A passing standalone test, a parsed Compose file and a simulated worker do not qualify a real employee deployment.
