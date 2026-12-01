import "../.local/build/wasm_exec.js";
import sshModule from "../.local/build/ssh.wasm";
import { isIP } from "node:net";
import type { Env } from "./index";
import type { GuestSession, ShellOptions } from "./tenant";

const publicErrors = new Map([
	["Admission denied", "New-machine quota reached. Existing machines can still reconnect."],
	["Demo kernel busy", "The demo is running another machine. Try again after its last session closes."],
	["Demo kernel queue full", "The demo startup queue is full. Try again shortly."],
	["Machine session limit reached", "This machine already has two sessions. Close one and reconnect."],
]);

const empty = new Uint8Array();
const transports = new Map();
Object.defineProperty(globalThis, "sshTransports", { value: transports });

// Keep any tail when Go supplies a smaller buffer than the stream chunk.
function boundedRead(next: () => Promise<Uint8Array | null>) {
	let tail: Uint8Array = empty;
	return async (limit: number) => {
		if (!tail.length) tail = (await next()) ?? empty;
		const bytes = tail.subarray(0, limit);
		tail = tail.subarray(bytes.length);
		return bytes;
	};
}

export function sourceIP(address?: string) {
	if (!address) return "unknown";
	if (isIP(address)) return address;
	const host = /^\[([^\]]+)\]:\d+$/.exec(address)?.[1] ?? /^(\d+\.\d+\.\d+\.\d+):\d+$/.exec(address)?.[1];
	return host && isIP(host) ? host : "unknown";
}

interface Wire {
	readable: ReadableStream<Uint8Array>;
	writable: WritableStream<Uint8Array>;
	close(): Promise<void>;
}

export async function serve(wire: Wire, env: Env, source: string) {
	if (transports.size >= 4 || !env.GATEWAY_HOST_KEY || !env.AUTHORIZED_SSH_KEY) { await wire.close(); return; }
	const id = crypto.randomUUID();
	const raw = wire.readable.getReader();
	const output = wire.writable.getWriter();
	const go = new (globalThis as any).Go();
	go.argv = ["ssh", id];
	let session: Rpc.Stub<GuestSession> | undefined;
	let stopped = false;
	let deadline = setTimeout(stop, 15_000);
	const lifetime = setTimeout(stop, 3600_000);
	function refreshIdleTimeout() {
		clearTimeout(deadline);
		deadline = setTimeout(stop, 15 * 60_000);
	}
	function stop() {
		if (stopped) return;
		stopped = true;
		void raw.cancel().catch(() => {});
		void wire.close().catch(() => {});
	}
	const methods: Record<string, (...args: any[]) => any> = {
		read: boundedRead(async () => (await raw.read()).value ?? null),
		write: (bytes: Uint8Array) => output.write(bytes),
		authenticated() {
			clearTimeout(deadline);
			deadline = setTimeout(stop, 30_000); // Signed in, but no session requested.
		},
		async start(username: string, kind: ShellOptions["kind"], command: string, pty: boolean, term: string, cols: number, rows: number) {
			const admitted = await env.ADMISSION.getByName("demo").admit(username, source);
			if (!admitted || stopped) throw new Error("Admission denied");
			clearTimeout(deadline);
			deadline = setTimeout(stop, 120_000); // Bounded first-boot release preparation.
			let vm = env.VM.get(env.VM.idFromName(username));
			if (await vm.fillPrograms()) {
				// Boot from a fresh object after the 133 MB cache fill (tenant.ts).
				await vm.restart().catch(() => {});
				vm = env.VM.get(env.VM.idFromName(username));
			}
			const options = { kind, command, pty, term, cols, rows };
			let opened;
			try {
				opened = await vm.open(options);
			} catch (error) {
				// Stopped kernels leave memory behind in the DO isolate; in
				// production the fourth boot in one isolate hit the 128 MB limit
				// and failed. The isolate resets and nothing stays open, so one
				// retry boots in a fresh isolate instead of asking the user to
				// reconnect. Errors with a public meaning are not retried.
				if (stopped || publicErrors.has(String((error as Error)?.message))) throw error;
				console.log(`[boot] retrying open: ${(error as Error)?.message}`);
				vm = env.VM.get(env.VM.idFromName(username));
				opened = await vm.open(options);
			}
			if (stopped) {
				try { await opened.close(); } finally { opened[Symbol.dispose](); }
				throw new Error("Disconnected");
			}
			session = opened;
			refreshIdleTimeout();
		},
		stdout: boundedRead(() => session!.read(1)),
		stderr: boundedRead(() => session!.read(2)),
		stdin(data: Uint8Array) { refreshIdleTimeout(); return session!.write(data); },
		eof: () => session!.eof(),
		resize: (cols: number, rows: number) => session!.resize(cols, rows),
		status: () => session!.status(),
	};
	transports.set(id, {
		authorizedKey: env.AUTHORIZED_SSH_KEY,
		hostKey: atob(env.GATEWAY_HOST_KEY),
		invoke(op: string, args: any[] | null, reply: Function) {
			Promise.resolve().then(() => methods[op](...(args ?? []))).then(
				value => { if (!go.exited) reply(true, value ?? null); },
				error => {
					const message = op === "start"
						? publicErrors.get(error.message) ?? "Unable to start the machine. Reconnect to retry."
						: null;
					if (!go.exited) reply(false, message);
				},
			);
		},
	});
	try {
		const instance = await WebAssembly.instantiate(sshModule, go.importObject);
		await go.run(instance);
	} finally {
		transports.delete(id);
		clearTimeout(deadline);
		clearTimeout(lifetime);
		stopped = true;
		try {
			if (session) {
				try { await session.close(); } finally { session[Symbol.dispose](); }
			}
		} finally {
			await Promise.allSettled([raw.cancel(), output.close()]);
			await wire.close().catch(() => {});
		}
	}
}

export function websocketWire(server: WebSocket): Wire {
	server.binaryType = "arraybuffer";
	server.accept();
	const limit = 1024 * 1024;
	const close = async () => {
		if (server.readyState < WebSocket.CLOSING) server.close(1000, "SSH closed");
	};
	let done = false;
	const readable = new ReadableStream<Uint8Array>({
		start(controller) {
			function end() { if (!done) { done = true; controller.close(); } }
			server.addEventListener("message", event => {
				if (done) return;
				if (!(event.data instanceof ArrayBuffer) || event.data.byteLength > (controller.desiredSize ?? 0)) {
					end(); server.close(1009, "SSH input limit"); return;
				}
				controller.enqueue(new Uint8Array(event.data));
			});
			server.addEventListener("close", end);
			server.addEventListener("error", end);
		},
		cancel() { done = true; return close(); },
	}, { highWaterMark: limit, size: chunk => chunk.length });
	const writable = new WritableStream<Uint8Array>({
		async write(bytes) {
			while (server.readyState === WebSocket.OPEN && server.bufferedAmount > limit) {
				await new Promise(resolve => setTimeout(resolve, 10));
			}
			server.send(bytes);
		},
		close,
	});
	return { readable, writable, close };
}
