import { DurableObject, RpcTarget } from "cloudflare:workers";
import { BaseDisk, createKernel, type KernelInstance, type Pty, type Subprocess } from "unkernel/web";
import kernelWasm from "unkernel/unkernel.wasm";
import emptySeed from "../.local/build/empty.seed";
import { DataDisk, ioStats } from "./data-disk";
import { GuestNetwork } from "./network";
import { CA_CERT_PEM } from "./leaf-cert";
import { ProgramVolume } from "./program-disk";
import { hostBridge, hostCommands, runHostJob, type HostBridge } from "./host";
import type { Env } from "./index";

if (!("location" in globalThis)) {
	Object.defineProperty(globalThis, "location", { value: new URL("https://unkernel.invalid/") });
}

export interface ShellOptions {
	kind: "exec" | "shell";
	command: string;
	pty: boolean;
	term: string;
	cols: number;
	rows: number;
}

const welcome = "Welcome to your Alpine VM. Reconnect with the same SSH username to open this same persistent disk.\r\n" +
	"Try: agent \"create hello.py that prints the date and run it\"  (agent -c continues)\r\n" +
	"The agent runs on Workers AI outside this VM. No API key needed.\r\n";

// unkernel supports one running kernel per thread. Cloudflare may place
// several VM objects in one JS isolate. Keep only capacity metadata here.
// Each waiter sleeps in its own request context, without sharing I/O or a
// cross-tenant Promise. Sessions for the same VM share its boot promise.
let kernelInUse = false;
const waiters = new Set<symbol>();

async function acquireKernel() {
	if (waiters.size >= 4) throw new Error("Demo kernel queue full");
	const ticket = Symbol();
	waiters.add(ticket);
	const deadline = Date.now() + 8_000;
	try {
		while (kernelInUse || waiters.values().next().value !== ticket) {
			if (Date.now() >= deadline) throw new Error("Demo kernel busy");
			await new Promise(resolve => setTimeout(resolve, 100));
		}
		kernelInUse = true;
	} finally {
		waiters.delete(ticket);
	}
}

async function startMachine(ctx: DurableObjectState, env: Env) {
	await acquireKernel();
	try {
		const vm = await boot(ctx, env);
		ctx.waitUntil(vm.exited.finally(() => { kernelInUse = false; }));
		return vm;
	} catch (error) {
		kernelInUse = false;
		throw error;
	}
}

// The program volume of each running kernel, for GuestSession.read().
const volumes = new WeakMap<KernelInstance, ProgramVolume>();
const networks = new WeakMap<KernelInstance, GuestNetwork>();
const bridges = new WeakMap<KernelInstance, HostBridge>();

// Boot phase marks. Workers' clock advances only across I/O, so CPU-bound
// phases read as zero here; wall-clock totals come from the SSH client.
function mark(t0: number, name: string) {
	console.log(`[boot] ${name} +${Date.now() - t0}ms ${JSON.stringify(ioStats)}`);
}

async function boot(ctx: DurableObjectState, env: Env) {
	const assets = env.ASSETS;
	const storage = ctx.storage;
	const t0 = Date.now();
	const response = await assets.fetch("https://assets.internal/alpine.bin");
	if (!response.ok) throw new Error("Missing Alpine base image");
	const base = new Uint8Array(await response.arrayBuffer());
	const disk = await DataDisk.open(storage, kernelWasm, emptySeed);
	mark(t0, "base and data disk ready");
	// A new tenant caches the Codex volume before Linux starts (program-disk.ts).
	const programs = new ProgramVolume(storage, assets);
	const fetched = await programs.prepare();
	mark(t0, `program volume ready (${fetched} chunks fetched)`);
	let net: GuestNetwork | undefined;
	const host = hostBridge(ctx, env);
	// Local workerd occasionally leaves a cold guest without a responsive
	// kwtty service. Retry only this idempotent setup, before accepting the
	// user's command. Stop the old writer before reopening its disk.
	for (let attempt = 1; ; attempt++) {
		const vm = await programs.drive(createKernel({
			kernel: kernelWasm, jit: false, memoryMiB: 64, memoryFallbackMiB: [],
			distro: new BaseDisk({ size: base.length, read: (at, n) => base.subarray(at, at + n) }),
			disks: [disk, programs.disk],
			net: (net = new GuestNetwork(env.MITM_CA_KEY)),
			commands: host.commands(hostCommands),
		}));
		mark(t0, "kernel created");
		const controller = new AbortController();
		const timeout = setTimeout(() => controller.abort(), 5000);
		try {
			await programs.drive(provision(vm, controller.signal));
			mark(t0, "guest provisioned");
			volumes.set(vm, programs);
			if (net) networks.set(vm, net);
			host.attach(vm);
			bridges.set(vm, host);
			return vm;
		} catch (error) {
			await vm.stop();
			if (!controller.signal.aborted || attempt >= 3) throw error;
		} finally {
			clearTimeout(timeout);
		}
	}
}

async function provision(vm: KernelInstance, signal: AbortSignal) {
	const result = await vm.exec("/bin/sh", ["-ec", `
		grep -qx 'upper=data' /run/kw-base
		mount -o remount,sync /data
		mkdir -p /opt/codex
		mount -t ext4 -o ro,nosuid,nodev /dev/wdc /opt/codex
		test -x /opt/codex/codex && test -x /opt/codex/codex-resources/bwrap
		# The volume ships the standalone musl binary, not a complete Codex
		# package (codex-package.json plus bin/, codex-resources/, codex-path/).
		# Plain 'codex' therefore cannot start the managed app-server daemon.
		# Even a complete package would not fit: the daemon copies hundreds of
		# MB into $CODEX_HOME, and the data disk is 128 MiB. Replace any
		# previous /usr/bin/codex symlink (do not write through it; /opt/codex
		# is read-only) with a wrapper equivalent to --no-daemon.
		rm -f /usr/bin/codex
		cat > /usr/bin/codex <<'WRAP'
#!/bin/sh
exec /opt/codex/codex --no-daemon "$@"
WRAP
		chmod 0755 /usr/bin/codex
		# File-backed credentials, and the same daemon default in config so
		# invoking /opt/codex/codex directly also works. Idempotent for
		# existing tenants; do not otherwise rewrite the user's config.
		su user -s /bin/sh -c "$(cat <<'CFG'
umask 077
mkdir -p "$HOME/.codex"
conf="$HOME/.codex/config.toml"
if [ ! -e "$conf" ]; then
	printf '%s\n' 'cli_auth_credentials_store = "file"' '' '[features]' 'daemon_auto_start = false' > "$conf"
	exit 0
fi
if ! grep -q '^[[:space:]]*cli_auth_credentials_store[[:space:]]*=' "$conf"; then
	tmp=$(mktemp)
	printf '%s\n\n' 'cli_auth_credentials_store = "file"' | cat - "$conf" > "$tmp" && mv "$tmp" "$conf"
fi
if grep -q '^[[:space:]]*daemon_auto_start[[:space:]]*=' "$conf"; then
	tmp=$(mktemp)
	sed 's/^[[:space:]]*daemon_auto_start[[:space:]]*=.*/daemon_auto_start = false/' "$conf" > "$tmp" && mv "$tmp" "$conf"
elif grep -q '^\[features\]' "$conf"; then
	tmp=$(mktemp)
	awk 'BEGIN{d=0} /^\[features\]/{print; if(!d){print "daemon_auto_start = false"; d=1}; next} {print}' "$conf" > "$tmp" && mv "$tmp" "$conf"
else
	printf '\n[features]\ndaemon_auto_start = false\n' >> "$conf"
fi
chmod 600 "$conf"
CFG
)"


		umask 022
		cat > /etc/ssl/computerplease-ca.pem <<'CA'
${CA_CERT_PEM.trimEnd()}
CA
		if ! grep -Fxq "$(sed -n '2p' /etc/ssl/computerplease-ca.pem)" /etc/ssl/certs/ca-certificates.crt 2>/dev/null; then
			cat /etc/ssl/computerplease-ca.pem >> /etc/ssl/certs/ca-certificates.crt
		fi
		chmod 644 /etc/ssl/computerplease-ca.pem
	`], { user: "root", signal, timeout: 5500 });
	if (result.exitCode !== 0) throw new Error("Persistent guest setup failed");
}

// Only the authenticated gateway holds this capability. Session input and
// output go directly to one process in this object and are never logged.
export class GuestSession extends RpcTarget {
	#input?: WritableStreamDefaultWriter<Uint8Array | string>;
	#out: ReadableStreamDefaultReader<Uint8Array>;
	#err?: ReadableStreamDefaultReader<Uint8Array>;
	#banner?: Uint8Array;
	#closed = false;
	#pending: (Promise<ReadableStreamReadResult<Uint8Array>> | undefined)[] = [];
	readonly started = Date.now();
	lastInput = this.started;
	constructor(private child: Pty | Subprocess, motd: boolean, private release: () => Promise<void>, private ctx: DurableObjectState, private programs?: ProgramVolume, private net?: GuestNetwork, private host?: HostBridge) {
		super();
		if ("stdin" in child) {
			this.#input = child.stdin.getWriter();
			this.#out = child.stdout.getReader();
			this.#err = child.stderr.getReader();
		} else {
			this.#out = child.output.getReader();
			if (motd) this.#banner = new TextEncoder().encode(welcome);
		}
	}
	async read(fd: number) {
		if (fd === 1 && this.#banner) {
			const first = this.#banner;
			this.#banner = undefined;
			return first;
		}
		const reader = fd === 1 ? this.#out : this.#err;
		if (!reader) return null;
		// While this request waits for output, it also fetches any program
		// chunk the guest is blocked on (program-disk.ts).
		const pending = this.#pending[fd] ??= reader.read();
		const pumps = [this.programs, this.net, this.host].filter((p): p is ProgramVolume | GuestNetwork | HostBridge => p != null);
		for (;;) {
			const result = pumps.length
				? await Promise.race([pending, ...pumps.map(p => p.needed().then(() => undefined))])
				: await pending;
			if (result) {
				this.#pending[fd] = undefined;
				return result.value ?? null;
			}
			for (const p of pumps) await p.pump();
		}
	}
	async write(bytes: Uint8Array) {
		this.lastInput = Date.now();
		if (this.#input) await this.#input.write(bytes);
		else await (this.child as Pty).write(bytes);
	}
	async eof() {
		if (this.#input) await this.#input.close();
		// A PTY has no independent stdin pipe. The terminal sends Ctrl-D.
	}
	resize(cols: number, rows: number) {
		if ("resize" in this.child) this.child.resize(cols, rows);
	}
	async status() {
		const end = await this.child.ended;
		return end.type === "exit" ? end.code : end.type === "signal" ? 128 + end.signal : 255;
	}
	async close() {
		if (this.#closed) return;
		this.#closed = true;
		// close() initiates the vsock hangup synchronously. Stopping the
		// final VM also releases a peer that disappeared mid-hangup.
		const hangup = this.child.close();
		try { await this.release(); } finally { await hangup; }
	}
	[Symbol.dispose]() {
		// The runtime disposes the capability even on abrupt client loss.
		this.ctx.waitUntil(this.close());
	}
}

const idleMs = 15 * 60_000;
const lifetimeMs = 60 * 60_000;
const sweepMs = 60_000;

export class VM extends DurableObject<Env> {
	#guest?: Promise<KernelInstance>;
	#sessions = new Set<GuestSession>();
	#opening = 0;
	#stopping?: Promise<void>;
	/**
	 * Fill a new tenant's program cache before its first boot. Returns the
	 * number of chunks fetched. Writing 133 MB through SQLite leaves this
	 * object's isolate close to its 128 MB limit and the following boot slow
	 * (measured ~17 s instead of ~2.5 s, and a memory reset on the next
	 * reconnect), so after a fill the gateway calls restart() to boot from a
	 * fresh object.
	 */
	async fillPrograms() {
		if (this.#guest || this.#opening || this.#sessions.size) return 0;
		return await new ProgramVolume(this.ctx.storage, this.env.ASSETS).prepare();
	}
	restart() {
		if (this.#guest || this.#opening || this.#sessions.size) return;
		this.ctx.abort("Program volume cached; restarting before first boot");
	}
	async open(options: ShellOptions) {
		if (this.#sessions.size + this.#opening >= 2) throw new Error("Machine session limit reached");
		this.#opening++;
		try {
			await this.#stopping;
			if (await this.ctx.storage.getAlarm() === null) await this.ctx.storage.setAlarm(Date.now() + sweepMs);
			const vm = await (this.#guest ??= startMachine(this.ctx, this.env).catch(error => {
				this.#guest = undefined;
				// After an isolate memory reset this instance's storage handle
				// fails every query, so each later boot would fail too. Drop the
				// instance; the gateway retries once on a fresh one.
				try { this.ctx.storage.sql.exec("SELECT 1"); } catch (reset) {
					if (/exceeded its memory limit/.test(String((reset as Error)?.message))) {
						this.ctx.abort("Durable Object's isolate exceeded its memory limit and was reset; restarting");
					}
				}
				throw error;
			}));
			const args = options.kind === "shell" ? ["-l"] : ["-c", options.command];
			const common = { user: "user", env: { SHELL: "/bin/bash", CODEX_HOME: "/home/user/.codex", CODEX_CA_CERTIFICATE: "/etc/ssl/computerplease-ca.pem", SSL_CERT_FILE: "/etc/ssl/certs/ca-certificates.crt" } };
			const child = options.pty
				? await vm.spawn("/bin/bash", args, { ...common, pty: true, term: options.term || "xterm", cols: options.cols, rows: options.rows })
				: await vm.spawn("/bin/bash", args, { ...common, pty: false });
			const session = new GuestSession(child, options.kind === "shell", () => {
				this.#sessions.delete(session);
				return this.#stopIfEmpty();
			}, this.ctx, volumes.get(vm), networks.get(vm), bridges.get(vm));
			this.#sessions.add(session);
			// OpenSSH may close the transport as soon as it receives exit-status.
			// Let the actor finish cleanup even if the gateway's final RPC is lost.
			this.ctx.waitUntil(child.ended.then(() => session.close(), () => session.close()));
			return session;
		} finally {
			this.#opening--;
			await this.#stopIfEmpty();
		}
	}
	async #stopIfEmpty() {
		if (this.#opening || this.#sessions.size || !this.#guest) return;
		const guest = this.#guest;
		this.#guest = undefined;
		// Hold new opens until this writer has finished and SQLite is durable.
		this.#stopping = (async () => {
			const vm = await guest;
			await vm.stop();
			await this.ctx.storage.sync();
		})().finally(() => { this.#stopping = undefined; });
		this.ctx.waitUntil(this.#stopping);
		await this.#stopping;
	}
	async wipe() {
		for (const session of [...this.#sessions]) await session.close();
		await this.#stopping;
		this.#guest = undefined;
		await this.ctx.storage.deleteAlarm();
		for (let attempt = 1; ; attempt++) {
			try {
				await this.ctx.storage.deleteAll();
				return;
			} catch (error) {
				if (attempt >= 8) throw error;
				await new Promise(resolve => setTimeout(resolve, 250 * attempt));
			}
		}
	}
	/** One guest invocation of a host command (host/bridge.ts). */
	runHostJob(token: string) { return runHostJob(token); }
	async alarm() {
		const now = Date.now();
		for (const session of this.#sessions) {
			if (now - session.lastInput >= idleMs || now - session.started >= lifetimeMs) await session.close();
		}
		if (this.#sessions.size || this.#opening) await this.ctx.storage.setAlarm(now + sweepMs);
		else await this.#stopIfEmpty();
	}
}
