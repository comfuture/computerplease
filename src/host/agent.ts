// `agent`: a Pi Durable coding agent that lives in the tenant's Durable
// Object, next to its Linux VM. The guest's `agent` command is a host
// command (bridge.ts): the guest process's argv, cwd, uid, stdin and stdout
// come up to this object; the agent's tools go back down as processes in
// the same VM. Model calls use the Worker's AI binding,
// so they never touch the guest network.
//
// Pi's transcripts, inbox and tasks live in this object's SQLite (pi_*
// tables) through the Agents SDK's session store. We open pi-durable's
// Harness directly rather than through PiHarness + Lifecycle, because
// Lifecycle takes over the object's alarm, which VM already uses to sweep
// sessions. An interrupted run resumes the next time `agent` runs.
import { BACKGROUND_CONTEXT as BG } from "@earendil-works/chord/context";
import { createModels } from "@earendil-works/pi-ai/models";
import { createRegistry, defineExtension, defineTool, Harness, section, type Conversation } from "@earendil-works/pi-durable";
import { arr, int, obj, opt, str } from "@earendil-works/pi-schema";
import { openPiSessionStore } from "agents/harness/pi";
import { createAI } from "agents/models/pi-ai";
import type { HostCommandContext, Subprocess } from "unkernel/web";
import type { HostCommandFactory, HostTools } from "./bridge";

export const DEFAULT_MODEL = "@cf/deepseek-ai/deepseek-v4.1-flash-1017";
const PROMPTS_PER_HOUR = 30;   // per named machine
const PROMPTS_PER_DAY = 150;
const MAX_TURNS = 16;          // tool rounds per prompt, so <= 17 model calls each
const TOOL_OUTPUT_BYTES = 12_000;  // what the model sees from one tool call
const SHOWN_LINES = 12;        // tool output echoed to the terminal per call
const DEFAULT_TIMEOUT_S = 60;
const MAX_TIMEOUT_S = 300;

const enc = new TextEncoder();
const dec = new TextDecoder();
const dim = (s: string) => `\x1b[2m${s}\x1b[22m`;
const cyan = (s: string) => `\x1b[36m${s}\x1b[39m`;

function clip(text: string, limit = TOOL_OUTPUT_BYTES) {
	if (text.length <= limit) return text;
	const head = text.slice(0, limit * 0.4), tail = text.slice(-limit * 0.6);
	return `${head}\n… [${text.length - head.length - tail.length} characters omitted] …\n${tail}`;
}

const shq = (s: string) => `'${s.replaceAll("'", `'\\''`)}'`;

interface Turn {
	out: (s: string) => Promise<void>;
	uid: number;
	cwd: string;
	signal: AbortSignal;
}

class GuestAgent {
	#turn?: Turn;
	#busy = false;
	#pi?: Promise<Harness>;
	#ai: ReturnType<typeof createAI>;
	#model: string;

	private storage: DurableObjectStorage;
	constructor(private host: HostTools) {
		this.storage = host.storage;
		this.#ai = createAI({ binding: host.env.AI });
		this.#model = host.env.AGENT_MODEL || DEFAULT_MODEL;
		this.storage.sql.exec("CREATE TABLE IF NOT EXISTS agent_prompts (at INTEGER NOT NULL)");
	}

	command = async (c: HostCommandContext): Promise<number> => {
		try { return await this.#run(c); }
		catch (error) {
			const w = c.stderr.getWriter();
			await w.write(`agent: ${error instanceof Error ? error.message : String(error)}\n`).catch(() => {});
			w.releaseLock();
			return 1;
		}
	};

	async #run(c: HostCommandContext): Promise<number> {
		const out = c.stdout.getWriter();
		const say = (s: string) => out.write(s).catch(() => {});
		try {
			let args = [...c.args];
			let cont = false;
			if (args[0] === "-h" || args[0] === "--help") { await say(help); return 0; }
			if (args[0] === "--reset") { await (await this.#root()).reset(undefined, BG); await say("agent: started a new conversation\n"); return 0; }
			if (args[0] === "-c" || args[0] === "--continue") { cont = true; args = args.slice(1); }
			let prompt = args.join(" ").trim();
			if (!prompt && !c.isTTY.stdin) prompt = (await readAll(c.stdin)).trim();
			if (!prompt) { await say(help); return 2; }
			if (this.#busy) { await say("agent: already running in another terminal on this machine\n"); return 1; }
			const limited = this.#rateLimit();
			if (limited) { await say(`agent: ${limited}\n`); return 1; }
			this.#busy = true;
			this.#turn = { out: say, uid: c.uid, cwd: c.cwd || "/home/user", signal: c.signal };
			try { return await this.#prompt(prompt, cont, say, c.signal); }
			finally { this.#turn = undefined; this.#busy = false; }
		} finally {
			out.releaseLock();
		}
	}

	#rateLimit() {
		const now = Date.now();
		this.storage.sql.exec("DELETE FROM agent_prompts WHERE at < ?", now - 86_400_000);
		const count = (since: number) => this.storage.sql.exec<{ n: number }>("SELECT count(*) AS n FROM agent_prompts WHERE at >= ?", since).one().n;
		if (count(now - 3_600_000) >= PROMPTS_PER_HOUR) return `rate limit: ${PROMPTS_PER_HOUR} prompts per hour per machine. Try again later.`;
		if (count(now - 86_400_000) >= PROMPTS_PER_DAY) return `rate limit: ${PROMPTS_PER_DAY} prompts per day per machine.`;
		this.storage.sql.exec("INSERT INTO agent_prompts VALUES (?)", now);
		return undefined;
	}

	async #prompt(prompt: string, cont: boolean, say: (s: string) => Promise<void>, signal: AbortSignal) {
		const t0 = Date.now();
		const root = await this.#root();
		if (!cont) await root.reset(undefined, BG);
		await root.configure({ cwd: this.#turn!.cwd }, BG);
		// Stream the answer as Pi generates it, from its live view.
		let shown = "";
		const watch = await root.watch(BG);
		const show = (live: any) => {
			const message = live?.generation?.message;
			if (!message) return;
			const text: string = (message.content ?? []).map((p: any) => p.type === "text" ? p.text : "").join("");
			if (!text.startsWith(shown)) shown = "";  // a new model turn
			if (text.length > shown.length) { void say(text.slice(shown.length)); shown = text; }
		};
		watch.start(async call => {
			if (call.kind !== "value") return;
			show((call.value as any).docs?.["pi.live"]);
		});
		const submission = await root.submit({ type: "input", content: prompt }, BG);
		const onAbort = () => { void root.abort(BG).catch(() => {}); };
		signal.addEventListener("abort", onAbort, { once: true });
		let settled;
		try { settled = await submission.wait(BG); }
		finally { signal.removeEventListener("abort", onAbort); await watch.stop().catch(() => {}); }
		if (settled.status === "done" && settled.type === "input") {
			const page = await root.entries({ minEntryId: settled.answer, maxEntryId: settled.answer }, 1, undefined, BG);
			const message: any = (page.items[0] as any)?.model?.[0];
			const text: string = message?.role === "assistant" ? message.content.map((p: any) => p.type === "text" ? p.text : "").join("") : "";
			if (text.startsWith(shown)) await say(text.slice(shown.length));
			else if (text) await say(`\n${text}`);
			console.log(`[agent] turn ${Date.now() - t0}ms`);
			await say(`\n${dim(`[${this.#model.replace(/^@cf\//, "")} · ${((Date.now() - t0) / 1000).toFixed(1)}s · agent -c to follow up]`)}\n`);
			return 0;
		}
		await say(`\nagent: no answer (${(settled as any).reason ?? settled.status})\n`);
		return 1;
	}

	async #root(): Promise<Conversation> {
		const pi = await (this.#pi ??= this.#open().catch(error => { this.#pi = undefined; throw error; }));
		return pi.root(BG, { agent: { model: { provider: this.#ai.provider.id ?? "cloudflare", modelId: this.#model }, maxTurns: MAX_TURNS } } as any);
	}

	async #open() {
		const storage = await openPiSessionStore(this.storage);
		const models = createModels();
		models.setProvider(this.#ai.provider);
		this.#ai(this.#model); // registers the model with the provider's catalog
		const registry = createRegistry();
		registry.install(this.#extension());
		const pi = await Harness.open(storage, { models, registry, settings: { retry: { maxRetries: 2, baseDelayMs: 500 }, afterFailedRun: "withdraw", toolExecution: "sequential" } } as any, BG);
		pi.resume();
		return pi;
	}

	// ---- tools: processes in the guest, as the user who ran `agent` ----

	/** Write a file via argv (stdin EOF over kwtty pipes is unreliable here); chunks keep each arg small. */
	async #writeFile(path: string, content: string) {
		const chunk = 64_000;
		for (let at = 0, first = true; first || at < content.length; at += chunk, first = false) {
			const part = content.slice(at, at + chunk);
			const script = first ? `mkdir -p -- "$(dirname -- "$1")" && printf '%s' "$2" > "$1"` : `printf '%s' "$2" >> "$1"`;
			const r = await this.#exec(["/bin/sh", "-c", script, "sh", path, part]);
			if (r.code !== 0) return r;
		}
		return { code: 0, text: "", timedOut: false, total: 0 };
	}

	async #exec(argv: string[], options: { timeoutS?: number; echo?: boolean; cwd?: string } = {}) {
		const vm = this.host.vm(), turn = this.#turn;
		if (!vm || !turn) throw new Error("the machine is not running (reconnect and run agent again)");
		// One retry with a shorter connect timeout than kwtty's default 30 s,
		// nudging the guest first, in case a wake went missing.
		let child: Subprocess | undefined;
		for (let attempt = 1; !child; attempt++) {
			try {
				child = await vm.spawn(argv[0], argv.slice(1), { pty: false, user: turn.uid, cwd: options.cwd ?? turn.cwd, env: { TERM: "dumb" }, timeout: 10_000 }) as Subprocess;
			} catch (error) {
				console.warn(`[agent] spawn attempt ${attempt} failed: ${String(error).slice(0, 120)}`);
				if (attempt >= 2 || turn.signal.aborted) throw error;
				(vm as unknown as { kernel?: { wake?(): void } }).kernel?.wake?.();
			}
		}
		const timeoutS = Math.min(Math.max(options.timeoutS ?? DEFAULT_TIMEOUT_S, 1), MAX_TIMEOUT_S);
		let timedOut = false;
		const timer = setTimeout(() => { timedOut = true; child.kill("KILL"); }, timeoutS * 1000);
		const stop = () => child.kill("INT");
		turn.signal.addEventListener("abort", stop, { once: true });
		void child.stdin.close().catch(() => {});
		let text = "", shownLines = 0, total = 0, lineStart = true;
		const collect = async (stream: ReadableStream<Uint8Array>) => {
			const reader = stream.getReader();
			for (;;) {
				const { value, done } = await reader.read();
				if (done) return;
				total += value.length;
				const chunk = dec.decode(value, { stream: true });
				if (text.length < 4 * TOOL_OUTPUT_BYTES) text += chunk;
				else text = text.slice(0, 2 * TOOL_OUTPUT_BYTES) + text.slice(-2 * TOOL_OUTPUT_BYTES) + chunk;
				if (options.echo && shownLines < SHOWN_LINES) {
					const lines = chunk.split("\n");
					for (let i = 0; i < lines.length && shownLines < SHOWN_LINES; i++) {
						if (i === lines.length - 1 && !lines[i]) break;
						const last = i === lines.length - 1;
						await turn.out(dim(`${lineStart ? "  │ " : ""}${lines[i]}`) + (last ? "" : "\n"));
						lineStart = !last;
						if (!last) shownLines++;
					}
					if (shownLines >= SHOWN_LINES) { await turn.out(dim("  │ …\n")); shownLines++; }
				}
			}
		};
		try {
			await Promise.all([collect(child.stdout), collect(child.stderr)]);
			const end = await child.ended;

			const code = end.type === "exit" ? end.code : end.type === "signal" ? 128 + end.signal : -1;
			if (options.echo && text && !text.endsWith("\n") && shownLines <= SHOWN_LINES) await turn.out("\n");
			return { code, text, timedOut, total };
		} finally {
			clearTimeout(timer);
			turn.signal.removeEventListener("abort", stop);
			await child.close().catch(() => {});  // free the kwtty session
		}
	}

	#note(s: string) {
		return this.#turn?.out(`${cyan("●")} ${s}\n`);
	}

	#extension() {
		const result = (text: string, isError = false) => ({ output: [{ type: "text" as const, text: clip(text) || "(no output)" }], ...(isError ? { isError: true } : {}) });

		const bash = defineTool({
			name: "bash",
			description: "Run a bash command in the user's Linux VM (Alpine, aarch64, BusyBox). Returns stdout+stderr and the exit code. Runs in the user's current directory. Default timeout 60s, max 300s.",
			parameters: obj({ command: str({ description: "The bash command line" }), timeout: opt(int({ description: "Timeout in seconds", minimum: 1, maximum: MAX_TIMEOUT_S })) }),
			async execute({ command, timeout }: any) {
				await self.#note(`${dim("$")} ${command.length > 200 ? command.slice(0, 200) + "…" : command}`);
				const r = await self.#exec(["/bin/bash", "-lc", command], { timeoutS: timeout, echo: true });
				const status = r.timedOut ? `\n[timed out after ${timeout ?? DEFAULT_TIMEOUT_S}s]` : `\n[exit code ${r.code}]`;
				return result(r.text + status, r.code !== 0);
			},
		});

		const read = defineTool({
			name: "read",
			description: "Read a text file from the VM. Optional 1-based line offset and line limit (default 400 lines).",
			parameters: obj({ path: str(), offset: opt(int({ minimum: 1 })), limit: opt(int({ minimum: 1 })) }),
			replay: "safe",
			async execute({ path, offset, limit }: any) {
				await self.#note(`read ${path}`);
				const start = offset ?? 1, n = limit ?? 400;
				const r = await self.#exec(["/bin/sh", "-c", `test -f "$1" || { echo "not a file: $1" >&2; exit 2; }; awk -v s="$2" -v e="$3" 'NR>=s && NR<s+e { printf "%6d\\t%s\\n", NR, $0 } END { if (NR >= s+e) printf "… (%d lines total)\\n", NR }' "$1"`, "sh", path, String(start), String(n)]);
				return result(r.text, r.code !== 0);
			},
		});

		const write = defineTool({
			name: "write",
			description: "Create or overwrite a file in the VM with the given content. Creates parent directories.",
			parameters: obj({ path: str(), content: str() }),
			replay: "safe",
			async execute({ path, content }: any) {
				await self.#note(`write ${path} ${dim(`(${enc.encode(content).length} bytes)`)}`);
				if (content.length > 1_000_000) return result("content too large (over 1 MB)", true);
				const r = await self.#writeFile(path, content);
				return result(r.code === 0 ? `wrote ${path}` : r.text, r.code !== 0);
			},
		});

		const edit = defineTool({
			name: "edit",
			description: "Edit a file in the VM by exact text replacement. Each oldText must occur exactly once in the file.",
			parameters: obj({ path: str(), edits: arr(obj({ oldText: str(), newText: str() }), { minItems: 1 }) }),
			async execute({ path, edits }: any) {
				await self.#note(`edit ${path}`);
				const r = await self.#exec(["/bin/cat", "--", path]);
				if (r.code !== 0) return result(r.text, true);
				if (r.total > 1_000_000) return result("file too large to edit (over 1 MB)", true);
				let text = r.text;
				for (const { oldText, newText } of edits) {
					const at = text.indexOf(oldText);
					if (at < 0) return result(`oldText not found: ${oldText.slice(0, 200)}`, true);
					if (text.indexOf(oldText, at + 1) >= 0) return result(`oldText occurs more than once: ${oldText.slice(0, 200)}`, true);
					text = text.slice(0, at) + newText + text.slice(at + oldText.length);
				}
				const w = await self.#writeFile(path, text);
				return result(w.code === 0 ? `edited ${path} (${edits.length} change${edits.length > 1 ? "s" : ""})` : w.text, w.code !== 0);
			},
		});

		const ls = defineTool({
			name: "ls",
			description: "List a directory in the VM (default: the current directory).",
			parameters: obj({ path: opt(str()) }),
			replay: "safe",
			async execute({ path }: any) {
				await self.#note(`ls ${path ?? "."}`);
				const r = await self.#exec(["/bin/ls", "-la", "--", path ?? "."]);
				return result(r.text, r.code !== 0);
			},
		});

		const grep = defineTool({
			name: "grep",
			description: "Search file contents in the VM recursively with a regular expression (grep -rnE). Optional path (default .).",
			parameters: obj({ pattern: str(), path: opt(str()) }),
			replay: "safe",
			async execute({ pattern, path }: any) {
				await self.#note(`grep ${shq(pattern)} ${path ?? "."}`);
				const r = await self.#exec(["/bin/sh", "-c", `grep -rnE -I --exclude-dir=.git --exclude-dir=node_modules -e "$1" -- "$2" | head -200`, "sh", pattern, path ?? "."]);
				return result(r.text || "no matches", false);
			},
		});

		const self = this;
		return defineExtension({
			name: "computerplease",
			sections: [section("preamble", (input: any) => [
				"You are `agent`, a concise coding agent running inside the user's own small Linux computer.",
				"The computer is an Alpine Linux (aarch64, musl, BusyBox + bash) VM running in a Cloudflare Durable Object via unkernel. It has 64 MiB of RAM and an emulated CPU, so commands are slower than usual: keep them small, avoid huge builds.",
				"Use the tools to act on the machine: bash, read, write, edit, ls, grep. They run as the user who launched you, in their current directory. Files persist across reconnects.",
				"The user is not root. Outbound HTTP(S) works for most sites. If a tool (like python3) is missing, say so and suggest an alternative such as sh/awk, rather than looping.",
				"Do the task, verify it by running it, then reply in a few short plain-text lines (no Markdown headings). Your reply is printed in a terminal.",
				input?.agent?.cwd ? `Current directory: ${input.agent.cwd}` : "",
			].filter(Boolean).join("\n"), { tag: false })],
			tools: [bash, read, write, edit, ls, grep],
		});
	}
}

async function readAll(stream: ReadableStream<Uint8Array>, limit = 64_000) {
	const reader = stream.getReader();
	let text = "";
	for (;;) {
		const { value, done } = await reader.read();
		if (done || text.length > limit) return text.slice(0, limit);
		text += dec.decode(value, { stream: true });
	}
}

const help = `usage: agent "what to do"     start a new task
       agent -c "follow-up"    continue the last conversation
       agent --reset           forget the conversation
A coding agent (Pi Durable) that lives in this machine's Durable Object and
works on this VM with bash/read/write/edit. Model: Workers AI.
`;

/** The `agent` host command: one Pi Durable agent per tenant object. */
export const agent: HostCommandFactory = host => new GuestAgent(host).command;
