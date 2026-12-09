import { Admission } from "./admission";
import { adminResponse } from "./admin";
import { serve, sourceIP, websocketWire } from "./gateway";
import { siteResponse } from "./site";
import { VM } from "./tenant";

export { Admission, VM };
export interface Env {
	VM: DurableObjectNamespace<VM>;
	ADMISSION: DurableObjectNamespace<Admission>;
	ASSETS: Fetcher;
	GATEWAY_HOST_KEY: string;
	AUTHORIZED_SSH_KEY: string;
	MITM_CA_KEY: string;
	ADMIN_TOKEN?: string;
	AI: Ai;
	AGENT_MODEL?: string;
	SWAP_MODE?: string;
	GUEST_MEMORY_MIB?: string;
	SWAP_MIB?: string;
	ZRAM_MIB?: string;
	ZSWAP_POOL_PERCENT?: string;
	SWAP_CHUNK_PAGES?: string;
	SWAP_ROW_CAP?: string;
}

export default {
	async connect(socket: Socket, env: Env) {
		const { remoteAddress } = await socket.opened;
		await serve(socket, env, sourceIP(remoteAddress));
	},
	async fetch(request: Request, env: Env, ctx: ExecutionContext) {
		const path = new URL(request.url).pathname;
		const admin = await adminResponse(request, env);
		if (admin) return admin;
		if (path === "/health") return new Response("ok\n");
		if (path !== "/ws") return siteResponse(path, request.method) ?? new Response("Not found", { status: 404 });
		if (request.headers.get("Upgrade")?.toLowerCase() !== "websocket") return new Response("Expected WebSocket", { status: 426 });
		const pair = new WebSocketPair();
		ctx.waitUntil(serve(websocketWire(pair[1]), env, sourceIP(request.headers.get("CF-Connecting-IP") ?? undefined)));
		return new Response(null, { status: 101, webSocket: pair[0] });
	},
} satisfies ExportedHandler<Env>;
