import type { Env } from "./index";

const MACHINE_NAME = /^[a-z][a-z0-9_-]{0,31}$/;

function authorized(request: Request, secret?: string) {
	if (!secret) return false;
	const header = request.headers.get("Authorization") ?? "";
	const expected = `Bearer ${secret}`;
	const encode = new TextEncoder();
	const a = encode.encode(header);
	const b = encode.encode(expected);
	if (a.byteLength !== b.byteLength) return false;
	return crypto.subtle.timingSafeEqual(a, b);
}

export async function adminResponse(request: Request, env: Env) {
	const path = new URL(request.url).pathname;
	if (!path.startsWith("/admin")) return;
	if (!authorized(request, env.ADMIN_TOKEN)) {
		return new Response("Unauthorized\n", { status: 401, headers: { "Cache-Control": "no-store" } });
	}
	if (path === "/admin/tenants" && request.method === "GET") {
		return Response.json(await env.ADMISSION.getByName("demo").status(), {
			headers: { "Cache-Control": "no-store" },
		});
	}
	if (path === "/admin/tenants" && request.method === "DELETE") {
		const body = await request.json<{ username?: unknown } | null>().catch(() => null);
		const username = typeof body?.username === "string" ? body.username : "";
		if (!MACHINE_NAME.test(username)) {
			return Response.json({ error: "A valid machine username is required" }, { status: 400 });
		}
		await env.VM.get(env.VM.idFromName(username)).wipe();
		const result = await env.ADMISSION.getByName("demo").remove(username);
		return Response.json({ username, wiped: true, ...result }, {
			headers: { "Cache-Control": "no-store" },
		});
	}
	return new Response("Not found\n", { status: 404 });
}
