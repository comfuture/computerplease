import { DurableObject } from "cloudflare:workers";

export const TOTAL_CAP = 500;
export const PER_IP_PER_HOUR = 4;

// A bounded, atomic registry. Only authenticated requests to open a machine
// reach this object. Reconnects consume no creation quota.
export class Admission extends DurableObject {
	#ensure() {
		this.ctx.storage.sql.exec("CREATE TABLE IF NOT EXISTS machines (key TEXT PRIMARY KEY, source TEXT NOT NULL, created INTEGER NOT NULL)");
	}
	admit(username: string, source: string) {
		const sql = this.ctx.storage.sql;
		this.#ensure();
		if (sql.exec("SELECT 1 FROM machines WHERE key=?", username).toArray().length) return true;
		if (sql.exec<{n: number}>("SELECT count(*) AS n FROM machines").one().n >= TOTAL_CAP) return false;
		const now = Date.now();
		if (sql.exec<{n: number}>("SELECT count(*) AS n FROM machines WHERE source=? AND created>?", source, now - 3600_000).one().n >= PER_IP_PER_HOUR) return false;
		sql.exec("INSERT INTO machines VALUES (?, ?, ?)", username, source, now);
		return true;
	}
	remove(username: string) {
		const sql = this.ctx.storage.sql;
		this.#ensure();
		const existed = sql.exec("SELECT 1 FROM machines WHERE key=?", username).toArray().length > 0;
		sql.exec("DELETE FROM machines WHERE key=?", username);
		return { existed, count: sql.exec<{n: number}>("SELECT count(*) AS n FROM machines").one().n };
	}
	status() {
		const sql = this.ctx.storage.sql;
		this.#ensure();
		const machines = sql.exec<{username: string, source: string, created: number}>("SELECT key AS username, source, created FROM machines ORDER BY created").toArray();
		return { count: machines.length, cap: TOTAL_CAP, perIpPerHour: PER_IP_PER_HOUR, machines };
	}
}
