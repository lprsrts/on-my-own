declare module "proper-lockfile" {
	export interface LockOptions {
		stale?: number;
		retries?: number;
		realpath?: boolean;
		onCompromised?: (error: Error) => void;
	}
	export function lock(file: string, options?: LockOptions): Promise<() => Promise<void>>;
}
