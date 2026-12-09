# Named Alpine sandboxes

`ssh acme@sandbox.changkyun.kim` opens the persistent Alpine VM named `acme`. Use the same key with another username to open a separate VM. Each SSH username selects a Durable Object with its own SQLite-backed disk. The guest shell runs as the image's existing user. The SSH username is a machine name.

Only the key registered in the `AUTHORIZED_SSH_KEY` Worker secret can open machines. Use a plain OpenSSH public key (one line, as in `~/.ssh/id_ed25519.pub`). Machine names are 1–32 lowercase ASCII letters, digits, hyphens or underscores, starting with a letter. Rotating the registered key preserves the named disks and grants the new key access to all of them.

## SSH client setup

The `sandbox.changkyun.kim` deployment carries SSH over the Worker's HTTPS WebSocket endpoint. Install Node 24+, clone this fork, run `npm ci` in the checkout, and add this host to `~/.ssh/config`. Adjust the path to the checkout and the identity if needed.

```sshconfig
Host sandbox.changkyun.kim
    IdentityFile ~/.ssh/id_ed25519
    IdentitiesOnly yes
    ProxyCommand node ~/Project/computerplease/scripts/ssh-proxy.mjs wss://sandbox.changkyun.kim/ws
```

The SSH host key fingerprint of this deployment is `SHA256:ukIVEJzD9E+xdvJSrAfIe5Jev7W6E0NUFpcJEQHDems` (Ed25519).

```sh
ssh acme@sandbox.changkyun.kim
ssh scratch@sandbox.changkyun.kim
```

## How the path works

The gateway authenticates the SSH signature, admits the requested username, and opens `VM.idFromName(username)`. Each VM runs [unkernel](https://github.com/pithings/unkernel), a Linux kernel compiled to WebAssembly, and emulates aarch64 with kwemu. The guest has 64 MiB of RAM, a 128 MiB persistent disk, and 128 MiB of SQLite-backed swap.

## The `agent` command

Most coding agents won’t fit in 64 MB of RAM. But the kernel is just running inside a Worker, so a guest command can be a shim that calls out to the JavaScript host. `agent` is the first of those: [Pi Durable](https://github.com/earendil-works/pi) running on [Workers AI](https://developers.cloudflare.com/workers-ai/) in the same Durable Object.

```sh
agent "create hello.py that prints the date and run it"
agent -c "now make it print UTC"
```

The model and its credentials never enter the VM. This flips the usual Workers model: the host is JavaScript, and the guest is native Linux running on a wasm CPU.

Codex is also on the program volume if you bring your own OpenAI API key. A signed-in ChatGPT session from a Worker hits a 403, so don’t expect that path to work as-is.

## Outbound TLS to Cloudflare IPs

Workers [`connect()`](https://developers.cloudflare.com/workers/runtime-apis/tcp-sockets/#troubleshooting) cannot open sockets to Cloudflare IP ranges. For those destinations only, the Worker terminates TLS 1.3 with a small demo CA, then uses `fetch()`. The CA cert is installed in the guest at `/etc/ssl/computerplease-ca.pem`. Everything else uses a normal outbound socket, and the guest does its own TLS.

If you deploy your own copy, generate a CA with `scripts/gen-mitm-ca.sh` and put the private key in the `MITM_CA_KEY` Worker secret. Don’t reuse the demo CA. Check the generated public certificate with `go run ./scripts/check-mitm-ca.go` before deploying.

## Limits

| Resource | Limit |
| --- | --- |
| Guest memory | 64 MiB |
| Guest swap | 128 MiB in this object’s SQLite (`SWAP_MODE=sqlite`). Set `SWAP_MODE=none` to turn it off. |
| Tenant disk | 128 MiB logical (about 101 MiB free at first boot) |
| CPU | 5 minutes per invocation (`limits.cpu_ms`) |
| Sessions | Two per VM |
| New machines | 4 new machine names per source IP per hour, 500 machines total |
| Session time | 15 s to authenticate, 30 s to request a session, 2 minutes for first boot, 15 minutes idle, 1 hour lifetime |
| `agent` | 30 prompts/hour and 150/day per machine, 16 tool turns per prompt, 12 KB of tool output, 60 s default / 300 s max command timeout |
| Egress | Public IPv4 TCP ports 80 and 443, capped concurrent guest sockets |

unkernel supports one live kernel per isolate thread. The running guest holds a short lease and renews it every 500 ms. If the owner goes silent for more than 3 s, a waiting boot waits one more second and then takes the slot. If the slot is still busy after 8 s, a cold start exits 75.

## Run it locally

You need Node 24+, npm, Go 1.27+, Python 3.11+, OpenSSH, curl, and `mke2fs` from e2fsprogs. On macOS with Homebrew e2fsprogs, set `MKE2FS="$(brew --prefix e2fsprogs)/sbin/mke2fs"`.

You also need the Alpine guest image at `image/alpine-ssh.erofs`. That file is not in this repo (it’s large). Build it with the steps in [Rebuild the Alpine image](#rebuild-the-alpine-image), or copy one you’ve already built into that path.

```sh
npm ci
npm run prepare:demo
umask 077
mkdir -p .local/production
test -f .local/production/host || ssh-keygen -q -t ed25519 -N '' -C local-demo-host -f .local/production/host
scripts/gen-mitm-ca.sh
cp .dev.vars.example .dev.vars
# Set AUTHORIZED_SSH_KEY, GATEWAY_HOST_KEY and MITM_CA_KEY in .dev.vars.
# See .dev.vars.example.
npm run dev -- --ip 127.0.0.1 --port 8799
```

Then, in another terminal:

```sh
ssh -p 2222 -i ~/.ssh/id_ed25519 -o IdentitiesOnly=yes \
  -o HostKeyAlias=box-local -o StrictHostKeyChecking=accept-new \
  user@127.0.0.1
```

For the local smoke test, set `AUTHORIZED_SSH_KEY` to your test key's public half. Set `TEST_SSH_IDENTITY` to its private-key path (defaults to `~/.ssh/id_ed25519`). Run `python3 scripts/verify-tenants.py before`, restart Wrangler with the same state, then run it with `after`. The test exercises two named disks, both transports, and rejection of an unregistered key.

## Deploy

1. Use a Workers Paid account with SQLite Durable Objects and a Workers custom domain. Set the hostname in `wrangler.jsonc` for your deployment.
2. Build the guest image, then `npm ci`, `npm run prepare:demo`, and `npm run dry-run`.
3. Generate an SSH host key and a MITM CA. Upload them as Worker secrets. Don’t put either private key in the repo.

   ```sh
   umask 077
   mkdir -p .local/production
   test -f .local/production/host || ssh-keygen -q -t ed25519 -N '' -C box-gateway -f .local/production/host
   ssh-keygen -lf .local/production/host.pub   # publish this fingerprint
   scripts/gen-mitm-ca.sh
   npx wrangler secret put AUTHORIZED_SSH_KEY < ~/.ssh/id_ed25519.pub
   base64 < .local/production/host | npx wrangler secret put GATEWAY_HOST_KEY
   npx wrangler secret put MITM_CA_KEY        # paste the contents of src/certs/ca.pkcs8.pem
   npx wrangler secret put ADMIN_TOKEN        # optional, for /admin/*
   npm run deploy
   ```

4. Configure your OpenSSH client as above. For public TCP port 22, [Spectrum with a Worker origin](https://developers.cloudflare.com/spectrum/how-to/route-tcp-traffic-to-a-worker/) requires an eligible zone plan. The local TCP listener uses port 2222.

`ADMIN_TOKEN`, if set, authorizes `GET`/`DELETE /admin/tenants`. For DELETE, supply a JSON body such as `{"username":"acme"}` to erase that machine.

## Rebuild the Alpine image

`image/alpine-ssh.erofs` is a build artifact you produce; it is not in this repo. To build it, you need Linux with Node 24, Zig 0.16, the zstd CLI, and the [unkernel distro build tools](https://github.com/pithings/unkernel/blob/df6d726/guest/README.md). The guest image includes dropbear, Bash, `kw-sshd`, and native curl with its shared libraries. The image build installs the signed packages offline so the first curl command needs no package download. The pinned npm package supplies the base kernel used to run Alpine’s package installer, and APK verifies the packages by SHA-256 and Alpine signature.

```sh
project=$(pwd)
npm ci
mkdir -p .local
git clone https://github.com/pithings/unkernel.git .local/unkernel-image
cd .local/unkernel-image
git checkout --detach df6d726178d9f37b141a8f3af5f355cc36590f67
git apply "$project/image/alpine-ssh-image.patch"
install -D -m 0755 "$project/image/kw-sshd" guest/distro/alpine/rootfs/usr/sbin/kw-sshd
KW_BASE_OUT="$project/node_modules/unkernel/dist" \
  KW_DISTRO_FORMATS=erofs guest/build.sh distro alpine
install -m 0644 vendor/build/distro/alpine.erofs "$project/image/alpine-ssh.erofs"
```

Then rerun `npm run prepare:demo`. That step also downloads the pinned Codex 0.172.0 and bubblewrap musl binaries from GitHub releases, verifies their SHA-256, and builds the empty 128 MiB disk seed plus the read-only program volume. Those outputs land in `.local/` and are not committed.

The Worker also pulls `unkernel.wasm` from the `unkernel` npm package at install time. That wasm is likewise not committed here. Since unkernel 0.3.0 the stock kernel is built with `CONFIG_SWAP`, ZSWAP, and ZRAM, so the SQLite-backed swap needs no custom kernel build.

## A note on `Atomics.waitAsync`

unkernel can wake a short `poll_oneoff` wait through `Atomics.waitAsync`. In workerd that promise sometimes settles outside a request, and the wait’s own `clearTimeout` then throws “Disallowed operation called within global scope”, which freezes the guest. `src/host/wait-async.ts` drops those out-of-request waitAsync results and lets the regular timer finish the wait. Worth reporting upstream.

## License

This project's own code is [MIT](LICENSE), Copyright 2026 Steve Faulkner.

These files keep their original licenses:

- `image/kw-sshd` is GPL-2.0-or-later, Copyright Pooya Parsa.
- `image/alpine-ssh-image.patch` is a patch against [unkernel](https://github.com/pithings/unkernel), which is dual-licensed MIT AND GPL-2.0-only.
- The fonts in `src/site/media` are SIL Open Font License (see the license files next to them).
