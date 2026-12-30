# Package and activate deployments

The installer runs with Node 24 and Docker Compose v2 on a host with access to the intended Docker daemon. It accepts the `kb`, `web`, `router` and `worker` profiles defined in [`../compose.yaml`](../compose.yaml). Select the roles that belong on each host. Use a distinct Compose project and installer state directory per independent deployment. Linux inference images still require a compatible host GPU driver and container runtime. On Windows, use a compatible Docker client and daemon for the manifest platform, and qualify GPU access and service startup separately.

Set `workerStartupSeconds` to cover weight staging and model warm-up. The default is 3,700 seconds. The installer applies it to the worker health grace period and gives Compose another 120 seconds to report readiness. Other roles retain a 120-second activation deadline when installed independently. The optional manifest field `reserveBytes` sets minimum free bytes on the project filesystem. Check the Docker image store and distinct data mounts separately. Before installation, provision the Compose project directory, the external mounts and credentials expected by the role configuration, and enough disk for the images and persistent data. Review the actual Compose mounts and service health checks. `PROJECT_DIR` is the base for relative mounts, environment files and application configuration. Keep its path and the Compose project name stable for upgrades. Store installer state in a durable service-owned directory. Installation snapshots the supplied Compose file, image overrides, inventory and the project license. It leaves persistent volumes and bind mounts in place.

The installer resolves Docker once from standard system installation paths.
For a nonstandard installation, set `DSH_DOCKER_CLI` to the absolute path of
a trusted Docker executable. The offline `verify` command needs only Node.
Keep the `releases/` directory, release snapshots, and `deployment.json` in
the service-owned state directory. The installer rejects symlinks there.

## Pin an approved release

Copy `release.example.json` and update its paths relative to the manifest. For each role, record the platform-specific registry reference with an immutable manifest digest and the image ID returned by `docker image inspect` for that exact image. These hashes identify different objects. A multi-platform registry index may be used as the reference only when the selected image ID and platform are recorded and verified. Complete the inventory for the actual images, including the approved license and notices for the resolved dependencies. Preserve the repository license and corresponding source obligations, and complete engine and model terms review independently. The bundled example inventory is a template. It does not approve third-party redistribution or commercial use.

## Registry install and upgrade

After authenticating the host to the approved registry where required, run:

```sh
node deploy/packaging/install.mjs install /path/release.json /path/installer-state kb,router my-dsh /path/project
node deploy/packaging/install.mjs probe /path/installer-state
node deploy/packaging/install.mjs install /path/next-release.json /path/installer-state kb,router my-dsh /path/project
```

The installer pulls only the selected digest-pinned role images and checks each image ID and platform before activation. Compose uses immutable image ID-derived local aliases and starts with `--pull never` and `--no-build`. Activation waits for the declared Compose health checks. `probe` exits unsuccessfully if a selected service is missing, stopped or unhealthy. A running container without a health check only proves container liveness. Run application-specific readiness and storage checks before accepting an upgrade.

The state file records the activation attempt before service changes. On startup failure, the installer attempts to reactivate the prior release with its saved configuration. If the installer exits abruptly or reports pending recovery, wait for its process and Docker operation to finish, remove a stale empty `lock` directory under the installer state, and run `rollback` to resolve the pending activation. Normally `rollback` reactivates the recorded previous release. Keep its underlying images available locally. The service installer does not roll back database migrations or application configuration edited outside its snapshots. Take and validate service-owned backups before version changes.

```sh
node deploy/packaging/install.mjs rollback /path/installer-state
node deploy/packaging/install.mjs uninstall /path/installer-state
```

Uninstall stops and removes the selected Compose project's containers and internal network. It preserves named volumes, bind-mounted data and configuration, local images and the installer record. On a first install failure, the same data-preserving Compose cleanup runs. Installer state contains release metadata and expects the same arguments on subsequent operations.

## Offline transfer

On a connected export host, pull the approved digest-pinned images for all four roles and confirm the exact IDs and platform declared in the manifest. Export inspects those local images and writes their Docker archive to a new bundle directory together with the Compose file, manifest, inventory, license installer, example configurations and checksum index. Verify the bundle with a trusted copy of the installer before using its bundled script. Transfer the directory unchanged and transfer the output `index` SHA-256 independently through the release approval channel. The digest should come from a trusted operator or release record. A checksum supplied alongside a modified bundle does not authenticate the publisher.

```sh
node deploy/packaging/install.mjs export /path/release.json /path/new-bundle-directory
node deploy/packaging/install.mjs verify /path/transferred-bundle sha256:REPLACE_WITH_TRUSTED_INDEX_DIGEST
node deploy/packaging/install.mjs import /path/transferred-bundle /path/installer-state kb,router my-dsh /path/project sha256:REPLACE_WITH_TRUSTED_INDEX_DIGEST
```

Import verifies every indexed file before loading images, checks the selected image IDs after load, then activates the profiles without registry pulls. Provide the operator-controlled project configuration and credentials separately. Provision the GPU drivers, private CA, Basalt or Strata binaries as configured, approved weights and any optional OCR assets before offline activation. The role images and operator-supplied files determine whether the service's own startup contacts an external destination.

## Verification performed

```sh
node --test deploy/packaging/test/*.test.mjs
```

The tests invoke a fake Docker executable through the same child process interface. They exercise a registry install, failed candidate recovery, role changes, rollback, data-preserving uninstall, offline export and import, and checksum failures before Docker activity. Docker daemon behavior, connected registry use, actual image redistribution, offline asset completeness, and activation in the lab remain D07–D09 qualification tasks.
