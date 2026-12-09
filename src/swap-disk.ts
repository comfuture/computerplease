import { F_DISCARD, F_WRITE_ZEROES, isZeroBlock, type BlockDevice } from "unkernel/web";

const pageSize = 4096;

/** Counters for one boot, logged by tenant.ts. rowsWritten/rowsRead are what DO SQLite bills. */
export const swapStats = { writes: 0, reads: 0, discards: 0, bytesOut: 0, bytesIn: 0, rowsWritten: 0, rowsRead: 0, maxChunks: 0 };

/**
 * Guest swap space in this object's SQLite database (/dev/wdd).
 *
 * Swap is scratch: nothing in it means anything after the kernel stops, so
 * the table is dropped and recreated on every boot and dropped again when
 * the VM stops. The device is not `persistent` (no flushes, never part of a
 * sync), and pages that are all zero are never stored.
 *
 * Rows hold `chunkPages` pages each (64 KiB by default). DO SQLite bills per
 * row written, and Linux swaps out in contiguous clusters, so a chunked row
 * cuts billed writes by up to `chunkPages`x. A write that covers only part of
 * a chunk reads the chunk back first (reads are 1000x cheaper than writes).
 *
 * Reads and writes are synchronous: the kernel must never wait on a Promise
 * that a request owns (program-disk.ts, REPORT.md "Boot time").
 */
export class SwapDisk implements BlockDevice {
	readonly flags = F_DISCARD | F_WRITE_ZEROES;
	readonly blockSize = pageSize;
	readonly persistent = false;
	readonly #chunk: number;

	readonly #sql: SqlStorage;

	#capped = false;
	#hardCapped = false;

	/**
	 * `limits` bounds the billed rows one boot may write. Past `cap` it calls
	 * onCap once (tenant.ts turns swap off); past `hardCap` it calls
	 * onHardCap once (tenant.ts resets the object, which stops the VM).
	 */
	constructor(private storage: DurableObjectStorage, readonly size: number, chunkPages = 16,
		private limits?: { cap: number; hardCap: number; onCap(): void; onHardCap(): void }) {
		const sql = this.#sql = storage.sql;
		this.#chunk = chunkPages * pageSize;
		if (size % this.#chunk) throw new RangeError("Swap size must be a whole number of chunks");
		SwapDisk.drop(sql);
		sql.exec("CREATE TABLE swap_chunks (chunk INTEGER PRIMARY KEY, data BLOB NOT NULL)");
		for (const k of Object.keys(swapStats) as (keyof typeof swapStats)[]) swapStats[k] = 0;
	}

	/** Free the space (and the billed storage) of the last boot's swap. */
	static drop(sql: SqlStorage) {
		sql.exec("DROP TABLE IF EXISTS swap_chunks");
	}

	#exec(query: string, ...args: unknown[]) {
		const cursor = this.#sql.exec(query, ...args);
		const rows = cursor.toArray();
		swapStats.rowsWritten += cursor.rowsWritten;
		swapStats.rowsRead += cursor.rowsRead;
		const limits = this.limits;
		if (limits && cursor.rowsWritten) {
			if (!this.#capped && swapStats.rowsWritten >= limits.cap) { this.#capped = true; limits.onCap(); }
			if (!this.#hardCapped && swapStats.rowsWritten >= limits.hardCap) { this.#hardCapped = true; limits.onHardCap(); }
		}
		return rows;
	}

	#get(chunk: number): Uint8Array | undefined {
		const [row] = this.#exec("SELECT data FROM swap_chunks WHERE chunk = ?", chunk) as { data: ArrayBuffer }[];
		return row ? new Uint8Array(row.data) : undefined;
	}

	#put(chunk: number, data: Uint8Array) {
		if (isZeroBlock(data)) this.#exec("DELETE FROM swap_chunks WHERE chunk = ?", chunk);
		else this.#exec("INSERT OR REPLACE INTO swap_chunks (chunk, data) VALUES (?, ?)", chunk, data);
	}

	/** Visit [offset, offset+length) one chunk at a time: (chunk, start within chunk, length, position in the I/O). */
	#spans(offset: number, length: number, visit: (chunk: number, start: number, n: number, pos: number) => void) {
		for (let pos = 0; pos < length;) {
			const at = offset + pos, start = at % this.#chunk, n = Math.min(this.#chunk - start, length - pos);
			visit(Math.floor(at / this.#chunk), start, n, pos);
			pos += n;
		}
	}

	read(offset: number, views: Uint8Array[]) {
		swapStats.reads++;
		for (const view of views) {
			this.#spans(offset, view.length, (chunk, start, n, pos) => {
				const data = this.#get(chunk);
				const dst = view.subarray(pos, pos + n);
				if (data) dst.set(data.subarray(start, start + n));
				else dst.fill(0);
			});
			offset += view.length;
			swapStats.bytesIn += view.length;
		}
	}

	write(offset: number, views: Uint8Array[]) {
		swapStats.writes++;
		if (this.#hardCapped) return; // the VM is being stopped; store nothing more
		const length = views.reduce((n, v) => n + v.length, 0);
		if (offset < 0 || offset + length > this.size) throw new RangeError("Write exceeds swap capacity");
		// Gather the scattered views once, then cut it into chunk rows.
		const flat = views.length === 1 ? views[0] : new Uint8Array(length);
		if (views.length > 1) { let p = 0; for (const v of views) { flat.set(v, p); p += v.length; } }
		this.storage.transactionSync(() => this.#spans(offset, length, (chunk, start, n, pos) => {
			let data: Uint8Array;
			if (n === this.#chunk) data = flat.subarray(pos, pos + n);
			else {
				data = this.#get(chunk) ?? new Uint8Array(this.#chunk);
				data.set(flat.subarray(pos, pos + n), start);
			}
			this.#put(chunk, data);
		}));
		swapStats.bytesOut += length;
	}

	writeZeroes(offset: number, length: number) {
		swapStats.discards++;
		if (this.#hardCapped) return;
		this.#spans(offset, length, (chunk, start, n) => {
			if (n === this.#chunk) this.#exec("DELETE FROM swap_chunks WHERE chunk = ?", chunk);
			else {
				const data = this.#get(chunk);
				if (!data) return;
				data.fill(0, start, start + n);
				this.#put(chunk, data);
			}
		});
	}

	discard(offset: number, length: number) { this.writeZeroes(offset, length); }

	/** Rows and bytes the table holds now (billed as stored data while it exists). */
	usage() {
		const [row] = this.#sql.exec<{ n: number; bytes: number }>("SELECT count(*) AS n, coalesce(sum(length(data)), 0) AS bytes FROM swap_chunks").toArray();
		swapStats.maxChunks = Math.max(swapStats.maxChunks, row.n);
		return row;
	}
}
